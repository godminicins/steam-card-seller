/*
 * Steam Card Seller — market listings cleaner (content script for steamcommunity.com/market*).
 * Adds a floating button + panel to view active sell listings and cancel them in bulk
 * with filters. Uses the page bridge (page.js, MAIN world) for same-origin API calls.
 */
(function () {
  'use strict';

  if (window.top !== window) return;
  if (window.__sclContentLoaded) return;
  window.__sclContentLoaded = true;

  const SCS = globalThis.SCS;
  if (!SCS) return;

  const STORAGE_SETTINGS = 'scs_settings_v1';
  const PAGE_SIZE = 100; // Steam rejects count >= 200 for QueryMyListings
  const MAX_CONSECUTIVE_ERRORS = 3;
  const RATE_LIMIT_COOLDOWN_MS = 20000;
  const REMOVE_DELAY_FAST = [300, 600];
  const REMOVE_DELAY_SAFE = [800, 1500];
  const LISTINGS_TTL_MS = 2 * 60 * 1000;
  const PRICE_PRESETS_CENTS = [3, 5, 10, 100];

  const CONTENT_SOURCE = 'scs-content';
  const PAGE_SOURCE = 'scs-page';

  // ---------------------------------------------------------------------------
  // Bridge to the page (MAIN world page.js)
  // ---------------------------------------------------------------------------

  let requestSeq = 0;
  const pendingRequests = new Map();

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const d = event.data;
    if (!d || typeof d !== 'object' || d.source !== PAGE_SOURCE || d.type !== 'response') return;
    const p = pendingRequests.get(d.id);
    if (!p) return;
    pendingRequests.delete(d.id);
    clearTimeout(p.timer);
    if (d.ok) p.resolve(d.result);
    else p.reject(new Error(d.error || 'Ошибка запроса к Steam'));
  });

  function callPage(type, payload, timeoutMs) {
    const limit = timeoutMs || 30000;
    return new Promise((resolve, reject) => {
      const id = ++requestSeq;
      const timer = setTimeout(() => {
        pendingRequests.delete(id);
        reject(new Error('Таймаут запроса к Steam'));
      }, limit);
      pendingRequests.set(id, { resolve, reject, timer });
      window.postMessage({ source: CONTENT_SOURCE, type, id, payload: payload || {} }, '*');
    });
  }

  // ---------------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------------

  const state = {
    modalOpen: false,
    initPromise: null,
    loaded: false,
    loading: false,
    loadingProgress: null,
    loadedAt: 0,
    fatal: null,

    listings: [],
    listingsById: new Map(),
    nameCounts: new Map(),
    types: [],
    removed: new Set(),
    selected: new Set(),
    status: new Map(), // listing id -> { active, kind, message }
    currencyCode: null,
    activeCount: 0,

    settings: { removeDelayMode: 'fast', backgroundSelling: true },
    settingsOpen: false,
    logOpen: false,

    filter: { query: '', type: 'all', minPrice: '', maxPrice: '', dupesOnly: false },
    bounds: { minC: null, maxC: null, invalidMin: false, invalidMax: false },

    removing: false,
    paused: false,
    stopRequested: false,
    confirm: null, // { mode: 'selected'|'all', ids: [] }
    stats: null,
    lastRun: null,
    consecutiveErrors: 0,
    log: [],
    rowEls: new Map()
  };

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));
  }

  function errorMessage(err) {
    if (!err) return 'неизвестная ошибка';
    return err.message ? err.message : String(err);
  }

  function shortText(text, max) {
    const s = String(text == null ? '' : text);
    return s.length > max ? s.slice(0, max - 1) + '…' : s;
  }

  function fmt(cents) {
    return SCS.formatMarketPrice(cents, state.currencyCode);
  }

  function fmtFor(listing, cents) {
    return SCS.formatMarketPrice(cents, listing && listing.currencyCode != null ? listing.currencyCode : state.currencyCode);
  }

  function timeHHMMSS(ts) {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  // ---------------------------------------------------------------------------
  // Settings (shared storage key with the card seller panel)
  // ---------------------------------------------------------------------------

  async function readStoredSettings() {
    try {
      const res = await chrome.storage.local.get(STORAGE_SETTINGS);
      return (res && res[STORAGE_SETTINGS]) || {};
    } catch (e) {
      return {};
    }
  }

  async function loadSettings() {
    const s = await readStoredSettings();
    state.settings.removeDelayMode = s.removeDelayMode === 'safe' ? 'safe' : 'fast';
    state.settings.backgroundSelling = s.backgroundSelling !== false;
  }

  async function saveSettings() {
    try {
      const prev = await readStoredSettings();
      await chrome.storage.local.set({
        [STORAGE_SETTINGS]: Object.assign({}, prev, {
          removeDelayMode: state.settings.removeDelayMode,
          backgroundSelling: state.settings.backgroundSelling
        })
      });
    } catch (e) { /* ignore */ }
  }

  function getRemoveDelayBounds() {
    return state.settings.removeDelayMode === 'safe' ? REMOVE_DELAY_SAFE : REMOVE_DELAY_FAST;
  }

  // ---------------------------------------------------------------------------
  // Background support: worker ticker + quiet audio keep-alive + autoDiscardable
  // ---------------------------------------------------------------------------

  let tickWorker = null;
  let tickBlobUrl = null;
  const tickListeners = new Set();
  let keepAliveAudio = null;

  function ensureTickWorker() {
    if (tickWorker) return true;
    try {
      const code =
        "let t=null;self.onmessage=function(e){var d=e.data||{};if(d.type==='start'){if(t)clearInterval(t);t=setInterval(function(){postMessage(Date.now());},50);}else if(d.type==='stop'){if(t)clearInterval(t);t=null;}};";
      tickBlobUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      tickWorker = new Worker(tickBlobUrl);
      tickWorker.onmessage = () => {
        for (const fn of Array.from(tickListeners)) {
          try { fn(); } catch (e) { /* ignore */ }
        }
      };
      tickWorker.onerror = () => {};
      tickWorker.postMessage({ type: 'start' });
      return true;
    } catch (e) {
      tickWorker = null;
      return false;
    }
  }

  function stopTickWorker() {
    if (tickWorker) {
      try { tickWorker.postMessage({ type: 'stop' }); tickWorker.terminate(); } catch (e) { /* ignore */ }
      tickWorker = null;
    }
    if (tickBlobUrl) {
      try { URL.revokeObjectURL(tickBlobUrl); } catch (e) { /* ignore */ }
      tickBlobUrl = null;
    }
    tickListeners.clear();
  }

  function waitTickOrTimeout(timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = () => {
        if (done) return;
        done = true;
        tickListeners.delete(onTick);
        if (timer) clearTimeout(timer);
        resolve();
      };
      const onTick = () => finish();
      tickListeners.add(onTick);
      timer = setTimeout(finish, timeoutMs);
    });
  }

  function startKeepAliveAudio() {
    if (!state.settings.backgroundSelling) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!keepAliveAudio) {
        const ctx = new AC();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 25;
        gain.gain.value = 0.0015;
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start();
        keepAliveAudio = { ctx, osc, gain };
      }
      if (keepAliveAudio.ctx.state === 'suspended') {
        const p = keepAliveAudio.ctx.resume();
        if (p && p.catch) p.catch(() => {});
      }
    } catch (e) { /* ignore */ }
  }

  function stopKeepAliveAudio() {
    if (!keepAliveAudio) return;
    const k = keepAliveAudio;
    keepAliveAudio = null;
    try { k.osc.stop(); } catch (e) { /* ignore */ }
    try { k.osc.disconnect(); k.gain.disconnect(); } catch (e) { /* ignore */ }
    try { k.ctx.close(); } catch (e) { /* ignore */ }
  }

  function setTabAutoDiscardable(value) {
    try {
      if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.sendMessage) return;
      const p = chrome.runtime.sendMessage({ type: 'scs-set-auto-discardable', value: !!value });
      if (p && p.catch) p.catch(() => {});
    } catch (e) { /* ignore */ }
  }

  function beginBackgroundSupport() {
    if (!state.settings.backgroundSelling) return;
    startKeepAliveAudio();
    ensureTickWorker();
    setTabAutoDiscardable(false);
  }

  function endBackgroundSupport() {
    stopKeepAliveAudio();
    stopTickWorker();
    setTabAutoDiscardable(true);
  }

  async function interruptibleDelay(ms) {
    let remaining = ms;
    let last = Date.now();
    const useTicker = !!tickWorker;
    while (remaining > 0 || state.paused) {
      if (state.stopRequested) return false;
      if (state.paused) {
        await sleep(150);
        last = Date.now();
        continue;
      }
      if (useTicker) await waitTickOrTimeout(250);
      else await sleep(Math.min(120, remaining));
      const now = Date.now();
      const delta = now - last;
      last = now;
      remaining -= delta;
    }
    return !state.stopRequested;
  }

  async function waitWhilePaused() {
    while (state.paused && !state.stopRequested) {
      await sleep(200);
    }
    return !state.stopRequested;
  }

  // ---------------------------------------------------------------------------
  // Log
  // ---------------------------------------------------------------------------

  function appendLogLine(entry) {
    if (!els || !els.log) return;
    const div = document.createElement('div');
    div.className = 'log-line ' + entry.kind;
    div.textContent = '[' + timeHHMMSS(entry.ts) + '] ' + entry.text;
    els.log.appendChild(div);
    els.log.scrollTop = els.log.scrollHeight;
  }

  function log(kind, text) {
    const entry = { ts: Date.now(), kind: kind || 'info', text: String(text) };
    state.log.push(entry);
    if (state.log.length > 800) state.log.splice(0, state.log.length - 800);
    appendLogLine(entry);
    if (els && els.toggleLog) els.toggleLog.textContent = 'Журнал (' + state.log.length + ')';
    try {
      console.log('[Steam Card Seller / market]', entry.text);
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------

  function activeListings() {
    return state.listings.filter((l) => !state.removed.has(l.id));
  }

  function computeBounds() {
    const f = state.filter;
    const minRaw = f.minPrice.trim();
    const maxRaw = f.maxPrice.trim();
    const minC = minRaw ? SCS.parseUserPriceToCents(minRaw) : null;
    const maxC = maxRaw ? SCS.parseUserPriceToCents(maxRaw) : null;
    state.bounds = {
      minC,
      maxC,
      invalidMin: !!minRaw && minC == null,
      invalidMax: !!maxRaw && maxC == null
    };
  }

  function visibleListings() {
    const f = state.filter;
    const q = f.query.trim().toLowerCase();
    const { minC, maxC } = state.bounds;
    const arr = state.listings.filter((l) => {
      if (f.type !== 'all' && l.type !== f.type) return false;
      if (f.dupesOnly && (state.nameCounts.get(l.name) || 0) < 2) return false;
      if (q) {
        const hay = (l.name + ' ' + l.type + ' ' + l.marketHashName).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      if (minC != null && l.buyerCents < minC) return false;
      if (maxC != null && l.buyerCents > maxC) return false;
      return true;
    });
    arr.sort((a, b) => (a.buyerCents - b.buyerCents) || a.name.localeCompare(b.name, 'ru') || (a.timeCreated - b.timeCreated));
    return arr;
  }

  function sumListings(list) {
    let buyer = 0;
    let seller = 0;
    for (const l of list) {
      buyer += l.buyerCents;
      seller += l.sellerCents;
    }
    return { buyer, seller };
  }

  async function loadListings() {
    if (state.loading || state.removing) return;
    state.loading = true;
    state.fatal = null;
    state.confirm = null;
    state.selected = new Set();
    state.loadingProgress = { done: 0, total: 0 };
    renderAll();

    const all = [];
    let start = 0;
    let total = null;
    try {
      while (total === null || start < total) {
        const res = await callPage('marketListings', { start, count: PAGE_SIZE, category: 'active' }, 30000);
        if (res && res.login) throw new Error('Ты не вошёл в Steam — войди и обнови страницу.');
        if (!res || !res.ok) throw new Error('Steam вернул ошибку ' + (res ? res.status : '?'));
        const data = res.data;
        if (!data || data.eResult !== 1) {
          const code = data && data.eResult != null ? data.eResult : '?';
          throw new Error('Не удалось получить лоты (код ' + code + ')');
        }
        total = Number(data.cTotal) || 0;
        const items = Array.isArray(data.rgItems) ? data.rgItems : [];
        if (total === 0 || items.length === 0) break;
        for (const it of items) {
          const n = SCS.normalizeMarketListing(it);
          if (n) all.push(n);
        }
        start += items.length;
        state.loadingProgress = { done: all.length, total };
        renderStatus();
        if (start >= total) break;
        if (start > 20000) break;
        await sleep(120);
      }

      const seen = new Set();
      state.listings = all.filter((l) => {
        if (seen.has(l.id)) return false;
        seen.add(l.id);
        return true;
      });
      state.listingsById = new Map(state.listings.map((l) => [l.id, l]));
      state.nameCounts = new Map();
      for (const l of state.listings) {
        state.nameCounts.set(l.name, (state.nameCounts.get(l.name) || 0) + 1);
      }
      state.removed = new Set();
      state.selected = new Set();
      state.status = new Map();
      state.currencyCode = state.listings.length ? state.listings[0].currencyCode : null;
      state.loaded = true;
      state.loadedAt = Date.now();
      state.activeCount = state.listings.length;
      log('info', 'Загружено активных лотов: ' + state.listings.length + (state.listings.length ? ' (' + state.nameCounts.size + ' видов)' : ''));
    } catch (e) {
      state.fatal = errorMessage(e);
      state.loaded = false;
      state.listings = [];
      state.listingsById = new Map();
      log('err', state.fatal);
    } finally {
      state.loading = false;
      state.loadingProgress = null;
    }
    renderAll();
    updateFab();
  }

  async function refreshFab() {
    try {
      // Steam rejects small counts (< 15) for QueryMyListings with eResult 8, so ask for 50.
      const res = await callPage('marketListings', { start: 0, count: 50, category: 'active' }, 15000);
      if (!res || res.login) {
        state.activeCount = 0;
        updateFab();
        return;
      }
      const data = res.data;
      if (res.ok && data && data.eResult === 1) {
        state.activeCount = Number(data.cTotal) || 0;
        updateFab();
      }
    } catch (e) { /* keep previous */ }
  }

  async function initialize() {
    if (state.initPromise) return state.initPromise;
    state.initPromise = (async () => {
      await loadSettings();
      populateSettingsUi();
      renderAll();
      if (!state.loaded || Date.now() - state.loadedAt > LISTINGS_TTL_MS) {
        await loadListings();
      }
    })();
    return state.initPromise;
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function applyFilterChange() {
    state.selected = new Set();
    state.confirm = null;
    computeBounds();
    renderTable();
    renderToolbarState();
    renderStatus();
    renderFooter();
  }

  function rowStatusHtml(l) {
    const removed = state.removed.has(l.id);
    const st = state.status.get(l.id);
    if (st && st.active && state.removing) return '<span class="pill run">⏳ снимается…</span>';
    if (removed) return '<span class="pill ok">✔ снят</span>';
    if (st && st.kind === 'error') {
      return '<span class="pill err" title="' + esc(st.message || 'Ошибка') + '">✖ ' + esc(shortText(st.message || 'ошибка', 26)) + '</span>';
    }
    return '<span class="muted">—</span>';
  }

  function rowHtml(l) {
    const id = l.id;
    const removed = state.removed.has(id);
    const st = state.status.get(id);
    const active = !!(st && st.active && state.removing);
    const selected = state.selected.has(id) && !removed;
    const disabled = removed || state.removing || state.loading;
    const trCls = [selected ? 'sel' : '', removed ? 'off removed' : '', active ? 'active' : ''].filter(Boolean).join(' ');
    const qty = l.quantity > 1 ? ' <span class="muted">×' + l.quantity + '</span>' : '';
    return (
      '<tr data-id="' + esc(id) + '" class="' + trCls + '">' +
        '<td class="c-check"><input type="checkbox" data-role="sel"' + (selected ? ' checked' : '') + (disabled ? ' disabled' : '') + '></td>' +
        '<td class="c-item"><div class="item-cell">' +
          (l.icon ? '<img class="item-icon" src="' + esc(l.icon) + '" alt="" loading="lazy">' : '<div class="item-icon"></div>') +
          '<div class="item-meta"><div class="nm" title="' + esc(l.marketHashName || l.name) + '">' + esc(l.name) + qty + '</div>' +
          '<div class="sub">' + esc(l.type || l.game || 'Steam') + '</div></div>' +
        '</div></td>' +
        '<td class="c-buyer">' + esc(fmtFor(l, l.buyerCents)) + '</td>' +
        '<td class="c-seller">' + esc(fmtFor(l, l.sellerCents)) + '</td>' +
        '<td class="c-status">' + rowStatusHtml(l) + '</td>' +
      '</tr>'
    );
  }

  function renderTable() {
    if (!els) return;
    computeBounds();
    const rows = visibleListings();
    state.rowEls = new Map();

    if (state.fatal) {
      els.tbody.innerHTML = '';
      els.empty.textContent = state.fatal;
      els.empty.classList.remove('hidden');
    } else if (state.loading && !state.listings.length) {
      els.tbody.innerHTML = '';
      els.empty.textContent = 'Загружаю лоты с рынка…';
      els.empty.classList.remove('hidden');
    } else if (!state.loaded && !state.listings.length) {
      els.tbody.innerHTML = '';
      els.empty.textContent = 'Открываю…';
      els.empty.classList.remove('hidden');
    } else if (!state.listings.length) {
      els.tbody.innerHTML = '';
      els.empty.textContent = 'Активных лотов на продаже нет.';
      els.empty.classList.remove('hidden');
    } else if (!rows.length) {
      els.tbody.innerHTML = '';
      els.empty.textContent = 'Ничего не найдено по фильтру';
      els.empty.classList.remove('hidden');
    } else {
      els.empty.classList.add('hidden');
      els.tbody.innerHTML = rows.map(rowHtml).join('');
      for (const tr of els.tbody.querySelectorAll('tr[data-id]')) {
        state.rowEls.set(tr.getAttribute('data-id'), tr);
      }
    }
    updateHeaderCheck();
  }

  function updateRow(id) {
    if (!els) return;
    const l = state.listingsById.get(id);
    const tr = state.rowEls.get(id);
    if (!l || !tr || !tr.isConnected) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = rowHtml(l).trim();
    const newTr = tpl.content.firstElementChild;
    if (!newTr) return;
    tr.replaceWith(newTr);
    state.rowEls.set(id, newTr);
    updateHeaderCheck();
  }

  function visibleSelectableIds() {
    return visibleListings().filter((l) => !state.removed.has(l.id)).map((l) => l.id);
  }

  function updateHeaderCheck() {
    if (!els || !els.checkAll) return;
    const ids = visibleSelectableIds();
    const selectedCount = ids.filter((id) => state.selected.has(id)).length;
    const all = ids.length > 0 && selectedCount === ids.length;
    els.checkAll.checked = all;
    els.checkAll.indeterminate = !all && selectedCount > 0;
    els.checkAll.disabled = state.removing || state.loading || ids.length === 0 || !!state.fatal;
  }

  function renderTypeOptions() {
    if (!els) return;
    const counts = new Map();
    for (const l of state.listings) counts.set(l.type || 'Другое', (counts.get(l.type || 'Другое') || 0) + 1);
    const types = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'ru'));
    state.types = types;
    if (state.filter.type !== 'all' && !counts.has(state.filter.type)) state.filter.type = 'all';
    els.type.innerHTML =
      '<option value="all">Все типы (' + state.listings.length + ')</option>' +
      types.map(([t, n]) => '<option value="' + esc(t) + '">' + esc(t) + ' (' + n + ')</option>').join('');
    els.type.value = state.filter.type;
  }

  function renderChips() {
    if (!els) return;
    const { maxC, minC } = state.bounds;
    const disabled = state.removing || state.loading;
    els.chips.innerHTML = PRICE_PRESETS_CENTS.map((c) => {
      const active = maxC === c && minC == null && state.filter.maxPrice.trim() !== '';
      return '<button type="button" class="scl-chip-btn' + (active ? ' active' : '') + '" data-chip="' + c + '"' + (disabled ? ' disabled' : '') + '>≤ ' + esc(fmt(c)) + '</button>';
    }).join('');
  }

  function populateSettingsUi() {
    if (!els) return;
    els.removeDelayMode.value = state.settings.removeDelayMode;
    els.backgroundSelling.checked = !!state.settings.backgroundSelling;
  }

  function renderToolbarState() {
    if (!els) return;
    const busy = state.removing || state.loading;
    els.search.disabled = busy;
    els.type.disabled = busy;
    els.minPrice.disabled = busy;
    els.maxPrice.disabled = busy;
    els.dupesOnly.disabled = busy;
    els.resetFilters.disabled = busy;
    els.refresh.disabled = busy;
    els.removeDelayMode.disabled = busy;
    els.backgroundSelling.disabled = busy;
    els.close.disabled = state.removing;
    els.toggleLog.textContent = 'Журнал' + (state.log.length ? ' (' + state.log.length + ')' : '');
    els.logWrap.classList.toggle('hidden', !state.logOpen);
    els.settingsPanel.classList.toggle('hidden', !state.settingsOpen);
    els.toggleSettings.classList.toggle('active', !!state.settingsOpen);
    els.minPrice.classList.toggle('invalid', !!state.bounds.invalidMin);
    els.maxPrice.classList.toggle('invalid', !!state.bounds.invalidMax);
    if (els.removeDelayMode.value !== state.settings.removeDelayMode) els.removeDelayMode.value = state.settings.removeDelayMode;
    if (els.backgroundSelling.checked !== !!state.settings.backgroundSelling) els.backgroundSelling.checked = !!state.settings.backgroundSelling;
    renderChips();
  }

  function renderStatus() {
    if (!els) return;
    let html = '';
    let cls = 'scl-status';

    if (state.fatal) {
      html = '⚠ ' + esc(state.fatal);
      cls += ' err';
    } else if (state.loading) {
      const pr = state.loadingProgress;
      const pct = pr && pr.total ? Math.round((pr.done / pr.total) * 100) : 0;
      html = '⏳ Загружаю лоты с рынка: <b>' + (pr ? pr.done : 0) + ' / ' + (pr && pr.total ? pr.total : '…') + '</b>' +
        (pr && pr.total ? '<span class="progress"><span style="width:' + pct + '%"></span></span>' : '');
    } else if (state.removing && state.stats) {
      const st = state.stats;
      html = '⏳ Идёт снятие лотов: обработано <b>' + st.done + ' / ' + st.total + '</b> · снято ' + st.removed +
        ' · ошибок ' + st.errors + (state.paused ? ' · <span class="warn-text">ПАУЗА</span>' : '');
    } else if (!state.loaded) {
      html = 'Подключение к Steam…';
    } else {
      const active = activeListings();
      const visible = visibleListings();
      const sums = sumListings(active);
      let runInfo = '';
      if (state.lastRun) {
        const r = state.lastRun;
        runInfo = ' · <span class="' + (r.errors ? 'warn-text' : 'ok-text') + '">' + (r.stopped ? 'остановлено' : 'готово') +
          ': снято ' + r.removed + ', ошибок ' + r.errors + '</span>';
      }
      html = 'Активных лотов: <b>' + active.length + '</b>' +
        (state.listings.length ? ' · видно: <b>' + visible.length + '</b>' : '') +
        (active.length ? ' · получишь за все: <b>' + esc(fmt(sums.seller)) + '</b>' : '') +
        runInfo;
    }

    els.status.className = cls;
    els.status.innerHTML = html;
  }

  function renderFooter() {
    if (!els) return;

    if (state.removing && state.stats) {
      const st = state.stats;
      const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
      els.footerInfo.innerHTML =
        '<div class="sell-progress">' +
          '<div class="line"><b>Снятие:</b> обработано ' + st.done + ' из ' + st.total +
          ' · снято ' + st.removed + ' · ошибок ' + st.errors +
          (state.paused ? ' · <span class="warn-text">ПАУЗА</span>' : '') +
          (state.settings.backgroundSelling ? ' · <span class="muted">вкладку можно свернуть</span>' : '') + '</div>' +
          '<div class="progress"><span style="width:' + pct + '%"></span></div>' +
        '</div>';
      els.footerButtons.innerHTML =
        '<button type="button" class="scl-btn" data-action="pause">' + (state.paused ? '▶ Продолжить' : '⏸ Пауза') + '</button>' +
        '<button type="button" class="scl-btn danger" data-action="stop">⏹ Стоп</button>';
      return;
    }

    if (state.confirm && state.confirm.ids.length) {
      const ids = state.confirm.ids;
      const list = ids.map((id) => state.listingsById.get(id)).filter(Boolean);
      const sums = sumListings(list);
      const allPrefix = state.confirm.mode === 'all' ? '<b>ВСЕ активные лоты</b> — ' : '';
      els.footerInfo.innerHTML =
        '<div class="confirm">' +
          '<div class="line"><b>Подтверди снятие:</b> ' + allPrefix + ids.length + ' лот(ов) с продажи. Предметы вернутся в инвентарь Steam.</div>' +
          '<div class="sub">Покупатели заплатили бы ≈ <b>' + esc(fmt(sums.buyer)) + '</b>, ты получил бы ≈ <b>' + esc(fmt(sums.seller)) + '</b>. Массово отменить снятие нельзя.</div>' +
        '</div>';
      els.footerButtons.innerHTML =
        '<button type="button" class="scl-btn danger" data-action="confirm-remove">Да, снять ' + ids.length + '</button>' +
        '<button type="button" class="scl-btn" data-action="cancel-confirm">Отмена</button>';
      return;
    }

    const active = activeListings();
    const visible = visibleListings();
    const selected = active.filter((l) => state.selected.has(l.id));
    const sums = sumListings(selected);
    const busy = state.loading || state.removing || !!state.fatal;
    let summary;
    if (state.fatal) summary = 'Нет данных';
    else if (state.loading) summary = 'Загружаю лоты с рынка…';
    else if (!state.loaded) summary = 'Открываю…';
    else {
      summary = 'Видно: <b>' + visible.length + '</b>' +
        ' · выбрано: <b>' + selected.length + '</b>' +
        (selected.length ? ' · сумма: <b>' + esc(fmt(sums.seller)) + '</b> (покупатель: ' + esc(fmt(sums.buyer)) + ')' : '');
    }
    els.footerInfo.innerHTML = '<div class="summary">' + summary + '</div>';
    els.footerButtons.innerHTML =
      '<button type="button" class="scl-btn danger-outline" data-action="remove-all"' + (busy || !active.length ? ' disabled' : '') + '>Снять все (' + active.length + ')</button>' +
      '<button type="button" class="scl-btn danger" data-action="remove-selected"' + (busy || !selected.length ? ' disabled' : '') + '>Снять выбранные (' + selected.length + ')</button>';
  }

  function renderChipHeader() {
    if (!els) return;
    els.chip.textContent = state.loaded ? 'Активных: ' + activeListings().length : 'Активных: —';
  }

  function updateFab() {
    if (!els || !els.fab) return;
    const show = state.activeCount > 0 && !state.modalOpen;
    els.fab.classList.toggle('hidden', !show);
    els.fabLabel.textContent = 'Снять с продажи' + (state.activeCount > 0 ? ' (' + state.activeCount + ')' : '');
  }

  function renderAll() {
    if (!els) return;
    computeBounds();
    renderChipHeader();
    renderTypeOptions();
    renderToolbarState();
    renderTable();
    renderStatus();
    renderFooter();
    updateFab();
  }

  // ---------------------------------------------------------------------------
  // Removing
  // ---------------------------------------------------------------------------

  function togglePause() {
    if (!state.removing) return;
    state.paused = !state.paused;
    if (!state.paused) {
      state.consecutiveErrors = 0;
      log('info', '▶ Продолжаю снятие');
    } else {
      log('warn', '⏸ Пауза — текущий запрос завершится, следующие лоты ждут «Продолжить»');
    }
    renderStatus();
    renderFooter();
  }

  function requestStop() {
    if (!state.removing || state.stopRequested) return;
    state.stopRequested = true;
    state.paused = false;
    log('warn', '⏹ Останавливаюсь после текущего запроса…');
    renderStatus();
    renderFooter();
  }

  async function startRemoving(ids) {
    if (state.removing || state.loading || !ids.length) return;

    state.removing = true;
    state.paused = false;
    state.stopRequested = false;
    state.confirm = null;
    state.consecutiveErrors = 0;
    state.lastRun = null;
    state.stats = { total: ids.length, done: 0, removed: 0, errors: 0 };
    state.logOpen = true;
    beginBackgroundSupport();

    const [delayMin, delayMax] = getRemoveDelayBounds();
    renderAll();
    log(
      'info',
      'Старт снятия: ' + ids.length + ' лот(ов), задержка ' + (delayMin / 1000) + '–' + (delayMax / 1000) + ' с' +
      (state.settings.backgroundSelling ? ', фоновая продажа: вкл (вкладку можно свернуть)' : '')
    );

    const delayBetween = () => delayMin + Math.floor(Math.random() * (delayMax - delayMin + 1));

    try {
      let firstRequest = true;
      for (const id of ids) {
        if (state.stopRequested) break;
        if (!(await waitWhilePaused())) break;

        const l = state.listingsById.get(id);
        if (!l || state.removed.has(id)) {
          state.stats.done++;
          continue;
        }

        if (!firstRequest) {
          const okDelay = await interruptibleDelay(delayBetween());
          if (!okDelay) break;
        }
        firstRequest = false;

        state.status.set(id, { active: true });
        updateRow(id);
        renderFooter();
        renderStatus();

        let res = null;
        let callErr = null;
        try {
          res = await callPage('cancelMarketListing', { listingid: id }, 30000);
        } catch (e) {
          callErr = e;
        }

        const st = state.stats;
        st.done++;

        if (!callErr && res && res.ok && !res.login && res.data === 1) {
          state.removed.add(id);
          state.selected.delete(id);
          state.status.set(id, { active: false, kind: 'removed' });
          st.removed++;
          state.consecutiveErrors = 0;
          state.activeCount = activeListings().length;
          log('ok', '✔ «' + l.name + '» — снят с продажи (' + fmtFor(l, l.buyerCents) + ')');
        } else {
          let msg;
          if (callErr) msg = errorMessage(callErr);
          else if (res && res.login) msg = 'сессия Steam истекла — войди заново';
          else if (res && res.message) msg = res.message;
          else if (res && res.data != null) msg = 'Steam вернул код ' + res.data;
          else if (res && res.text) msg = res.text.slice(0, 120);
          else msg = 'HTTP ' + (res ? res.status : '?');
          const rateLimited = !callErr && res && (res.status === 429 || /too many|too quickly|rate limit|slow down/i.test(msg));
          st.errors++;
          state.consecutiveErrors++;
          state.status.set(id, { active: false, kind: 'error', message: msg });
          log('err', '✖ «' + l.name + '»: ' + msg + (res && res.status && !res.message ? ' (HTTP ' + res.status + ')' : ''));
          if (rateLimited) {
            log('warn', 'Steam ограничил частоту запросов — пауза ' + Math.round(RATE_LIMIT_COOLDOWN_MS / 1000) + ' с…');
            const okCooldown = await interruptibleDelay(RATE_LIMIT_COOLDOWN_MS);
            if (!okCooldown) break;
          }
          if (state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS && !state.stopRequested) {
            state.paused = true;
            log('warn', MAX_CONSECUTIVE_ERRORS + ' ошибки подряд — снятие на паузе. Проверь журнал и нажми «Продолжить» или «Стоп».');
          }
        }

        updateRow(id);
        renderChipHeader();
        renderFooter();
        renderStatus();
        if (state.stopRequested) break;
      }
    } catch (e) {
      log('err', 'Непредвиденная ошибка снятия: ' + errorMessage(e));
    } finally {
      endBackgroundSupport();
      for (const s of state.status.values()) s.active = false;
      const st = state.stats;
      const stopped = state.stopRequested;
      state.removing = false;
      state.paused = false;
      state.stopRequested = false;
      state.activeCount = activeListings().length;
      state.loadedAt = Date.now();
      state.lastRun = { total: st.total, done: st.done, removed: st.removed, errors: st.errors, stopped };
      log(stopped ? 'warn' : 'info', (stopped ? '⏹ Остановлено' : '✅ Готово') + ': снято ' + st.removed + ', ошибок ' + st.errors + ' из ' + st.total + '.');
      renderAll();
    }
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  let searchTimer = null;
  let priceTimer = null;

  function bindEvents() {
    els.fab.addEventListener('click', () => openModal());
    els.close.addEventListener('click', () => closeModal());
    els.overlay.addEventListener('mousedown', (e) => {
      if (e.target === els.overlay) closeModal();
    });
    document.addEventListener(
      'keydown',
      (e) => {
        if (e.key === 'Escape' && state.modalOpen) closeModal();
      },
      true
    );

    els.search.addEventListener('input', () => {
      state.filter.query = els.search.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(applyFilterChange, 120);
    });

    els.type.addEventListener('change', () => {
      state.filter.type = els.type.value || 'all';
      applyFilterChange();
    });

    const onPriceInput = () => {
      state.filter.minPrice = els.minPrice.value;
      state.filter.maxPrice = els.maxPrice.value;
      clearTimeout(priceTimer);
      priceTimer = setTimeout(applyFilterChange, 180);
    };
    els.minPrice.addEventListener('input', onPriceInput);
    els.maxPrice.addEventListener('input', onPriceInput);

    els.chips.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-chip]') : null;
      if (!btn || btn.disabled) return;
      const cents = parseInt(btn.getAttribute('data-chip'), 10);
      if (!Number.isFinite(cents)) return;
      const txt = String(cents / 100).replace('.', ',');
      els.maxPrice.value = txt;
      state.filter.maxPrice = txt;
      applyFilterChange();
    });

    els.dupesOnly.addEventListener('change', () => {
      state.filter.dupesOnly = !!els.dupesOnly.checked;
      applyFilterChange();
    });

    els.resetFilters.addEventListener('click', () => {
      state.filter = { query: '', type: 'all', minPrice: '', maxPrice: '', dupesOnly: false };
      els.search.value = '';
      els.type.value = 'all';
      els.minPrice.value = '';
      els.maxPrice.value = '';
      els.dupesOnly.checked = false;
      applyFilterChange();
    });

    els.refresh.addEventListener('click', async () => {
      if (state.removing || state.loading) return;
      state.lastRun = null;
      state.filter = { query: '', type: 'all', minPrice: '', maxPrice: '', dupesOnly: false };
      els.search.value = '';
      els.minPrice.value = '';
      els.maxPrice.value = '';
      els.dupesOnly.checked = false;
      await loadListings();
    });

    els.toggleLog.addEventListener('click', () => {
      state.logOpen = !state.logOpen;
      renderToolbarState();
    });

    els.toggleSettings.addEventListener('click', () => {
      state.settingsOpen = !state.settingsOpen;
      renderToolbarState();
    });

    els.removeDelayMode.addEventListener('change', () => {
      if (state.removing || state.loading) return;
      state.settings.removeDelayMode = els.removeDelayMode.value === 'safe' ? 'safe' : 'fast';
      saveSettings();
    });

    els.backgroundSelling.addEventListener('change', () => {
      if (state.removing || state.loading) return;
      state.settings.backgroundSelling = !!els.backgroundSelling.checked;
      saveSettings();
      renderFooter();
    });

    els.checkAll.addEventListener('change', () => {
      if (state.removing || state.loading) return;
      const ids = visibleSelectableIds();
      if (els.checkAll.checked) {
        for (const id of ids) state.selected.add(id);
      } else {
        for (const id of ids) state.selected.delete(id);
      }
      state.confirm = null;
      renderTable();
      renderFooter();
    });

    els.tbody.addEventListener('change', (e) => {
      const target = e.target;
      if (!target || !target.getAttribute) return;
      if (target.getAttribute('data-role') !== 'sel') return;
      const tr = target.closest ? target.closest('tr[data-id]') : null;
      if (!tr) return;
      const id = tr.getAttribute('data-id');
      if (target.checked) state.selected.add(id);
      else state.selected.delete(id);
      state.confirm = null;
      updateRow(id);
      renderFooter();
    });

    els.footerButtons.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      if (action === 'remove-selected') {
        if (btn.disabled) return;
        const ids = visibleListings().filter((l) => state.selected.has(l.id) && !state.removed.has(l.id)).map((l) => l.id);
        if (!ids.length) return;
        state.confirm = { mode: 'selected', ids };
        renderFooter();
      } else if (action === 'remove-all') {
        if (btn.disabled) return;
        const ids = activeListings().slice().sort((a, b) => (a.buyerCents - b.buyerCents) || a.name.localeCompare(b.name, 'ru')).map((l) => l.id);
        if (!ids.length) return;
        state.confirm = { mode: 'all', ids };
        renderFooter();
      } else if (action === 'cancel-confirm') {
        state.confirm = null;
        renderFooter();
      } else if (action === 'confirm-remove') {
        const c = state.confirm;
        state.confirm = null;
        if (c && c.ids.length) startRemoving(c.ids);
      } else if (action === 'pause') {
        togglePause();
      } else if (action === 'stop') {
        requestStop();
      }
    });

    window.addEventListener('focus', () => {
      if (!state.modalOpen && !state.removing && !state.loading) refreshFab();
    });
  }

  function openModal() {
    if (state.modalOpen) return;
    state.modalOpen = true;
    els.overlay.classList.remove('hidden');
    updateFab();
    renderAll();
    initialize();
  }

  function closeModal() {
    if (!state.modalOpen) return;
    if (state.removing) return;
    state.modalOpen = false;
    state.confirm = null;
    els.overlay.classList.add('hidden');
    updateFab();
    refreshFab();
  }

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------

  const CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    .hidden { display: none !important; }

    .scl-fab {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
      display: flex; align-items: center; gap: 8px;
      padding: 11px 16px; border-radius: 6px; cursor: pointer; user-select: none;
      background: linear-gradient(to bottom, #c2572c 5%, #7a2d12 95%);
      border: 1px solid #5c200c; color: #fff;
      font: 700 14px/1 "Motiva Sans", "Segoe UI", Arial, sans-serif;
      text-shadow: 1px 1px 0 rgba(0,0,0,.3);
      box-shadow: 0 4px 18px rgba(0,0,0,.55);
    }
    .scl-fab:hover { filter: brightness(1.1); }
    .scl-fab .fab-ico { font-size: 15px; line-height: 1; }

    .scl-overlay {
      position: fixed; inset: 0; z-index: 2147483001;
      background: rgba(0, 0, 0, .72);
      display: flex; align-items: center; justify-content: center; padding: 16px;
      font: 13px/1.35 "Motiva Sans", "Segoe UI", Arial, sans-serif; color: #c6d4df;
    }

    .scl-modal {
      width: min(1080px, 100%); height: min(88vh, 920px);
      display: flex; flex-direction: column; overflow: hidden;
      background: #1b2838; border: 1px solid #2a475e; border-radius: 8px;
      box-shadow: 0 16px 56px rgba(0, 0, 0, .75);
      color: #c6d4df; font: 13px/1.35 "Motiva Sans", "Segoe UI", Arial, sans-serif;
      text-align: left;
    }
    .scl-modal button, .scl-modal input, .scl-modal select { font-family: inherit; }

    .scl-header {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 12px 16px; background: linear-gradient(90deg, #171a21, #22344a);
      border-bottom: 1px solid #2a475e; flex: none;
    }
    .scl-title { font-size: 17px; font-weight: 700; color: #fff; letter-spacing: .01em; display: flex; align-items: center; gap: 8px; }
    .scl-title .logo { color: #e07a4f; font-size: 20px; }
    .scl-title .ver { font-size: 11px; font-weight: 400; color: #7d95a9; border: 1px solid #2a475e; border-radius: 8px; padding: 1px 6px; }
    .scl-header-right { display: flex; align-items: center; gap: 10px; }
    .scl-chip { padding: 3px 10px; border-radius: 10px; background: #2a475e; color: #b8d4e8; font-size: 12px; white-space: nowrap; }
    .scl-x { width: 30px; height: 30px; border: none; border-radius: 4px; background: transparent; color: #8f98a0; font-size: 24px; line-height: 1; cursor: pointer; padding: 0; }
    .scl-x:hover:not(:disabled) { color: #fff; background: rgba(255,255,255,.08); }
    .scl-x:disabled { opacity: .3; cursor: not-allowed; }

    .scl-toolbar {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      padding: 10px 14px; background: #16202d; border-bottom: 1px solid #223a52; flex: none;
    }
    .scl-search, .scl-select, .scl-num {
      background: #0e1621; border: 1px solid #2a475e; color: #dfeaf3; border-radius: 4px;
      padding: 6px 8px; font-size: 13px; outline: none;
    }
    .scl-search { flex: 1 1 190px; min-width: 140px; }
    .scl-search:focus, .scl-select:focus, .scl-num:focus { border-color: #66c0f4; }
    .scl-search:disabled, .scl-select:disabled, .scl-num:disabled { opacity: .55; }
    .scl-select option { background: #16202d; color: #dfeaf3; }
    .scl-price-range { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; color: #9fb4c7; font-size: 12.5px; }
    .scl-num { width: 62px; padding: 5px 6px; text-align: center; }
    .scl-num.invalid { border-color: #c2572c; box-shadow: 0 0 0 1px rgba(194, 87, 44, .35) inset; }

    .scl-btn {
      padding: 6px 11px; border-radius: 4px; border: 1px solid #1a2f42;
      background: linear-gradient(to bottom, #3d5e7c, #2a465f); color: #e6eef5;
      font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;
    }
    .scl-btn:hover:not(:disabled) { filter: brightness(1.12); }
    .scl-btn:disabled { opacity: .42; cursor: not-allowed; }
    .scl-btn.active { border-color: #66c0f4; color: #fff; box-shadow: 0 0 0 1px rgba(102, 192, 244, .35) inset; }
    .scl-btn.danger { background: linear-gradient(to bottom, #c2572c, #7a2d12); border-color: #5c200c; color: #fff; }
    .scl-btn.danger-outline { background: linear-gradient(to bottom, #3a2a2a, #2a1f1f); border-color: #5c2c1c; color: #f0c9b8; }
    .scl-btn-mini { padding: 3px 8px; font-size: 12px; }

    .scl-quick {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap; flex: none;
      padding: 7px 14px; background: #132130; border-bottom: 1px solid #223a52;
      color: #9fb4c7; font-size: 12.5px;
    }
    .scl-quick-label { white-space: nowrap; }
    .scl-chip-btn {
      padding: 3px 9px; margin-right: 4px; border-radius: 10px; cursor: pointer;
      background: #1d3550; border: 1px solid #2a475e; color: #cfe1ef; font-size: 12px; font-weight: 600;
    }
    .scl-chip-btn:hover:not(:disabled) { border-color: #66c0f4; }
    .scl-chip-btn.active { background: #7a2d12; border-color: #c2572c; color: #fff; }
    .scl-chip-btn:disabled { opacity: .45; cursor: not-allowed; }
    .scl-quick .scl-check { margin-left: 6px; }

    .scl-settings {
      display: flex; align-items: center; gap: 14px; flex-wrap: wrap; flex: none;
      padding: 9px 14px; background: #132130; border-bottom: 1px solid #2a475e;
      font-size: 12.5px; color: #9fb4c7;
    }
    .scl-field { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
    .scl-field .scl-select { padding: 4px 6px; font-size: 12.5px; }
    .scl-check { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; color: #c6d4df; cursor: pointer; }
    .scl-check input { width: 14px; height: 14px; accent-color: #e07a4f; cursor: pointer; }
    .scl-check input:disabled, .scl-field .scl-select:disabled { opacity: .5; cursor: not-allowed; }
    .scl-settings-hint { margin-left: auto; color: #5f7a90; font-size: 11.5px; white-space: nowrap; }

    .scl-status {
      padding: 8px 14px; min-height: 32px; flex: none;
      background: #14202c; border-bottom: 1px solid #223a52;
      color: #9fb4c7; font-size: 12.5px; line-height: 1.5;
    }
    .scl-status b { color: #dfeaf3; }
    .scl-status.err { color: #ff9c9c; }
    .progress { display: inline-block; vertical-align: middle; overflow: hidden; width: 180px; height: 8px; margin-left: 8px; border-radius: 4px; background: #0d1721; border: 1px solid #2a475e; }
    .progress > span { display: block; height: 100%; width: 0; background: linear-gradient(90deg, #66c0f4, #a4d007); transition: width .2s linear; }

    .scl-table-wrap { position: relative; flex: 1 1 auto; overflow: auto; background: #1b2838; }
    .scl-table-wrap::-webkit-scrollbar, .scl-log::-webkit-scrollbar { width: 10px; height: 10px; }
    .scl-table-wrap::-webkit-scrollbar-track, .scl-log::-webkit-scrollbar-track { background: #101a25; }
    .scl-table-wrap::-webkit-scrollbar-thumb, .scl-log::-webkit-scrollbar-thumb { background: #2a475e; border-radius: 5px; }

    .scl-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .scl-table thead th {
      position: sticky; top: 0; z-index: 2; background: #22344a; color: #8facc2;
      font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase;
      padding: 8px 8px; text-align: left; white-space: nowrap; border-bottom: 1px solid #2a475e;
    }
    .scl-table td { padding: 7px 8px; border-bottom: 1px solid #23384d; vertical-align: middle; }
    .scl-table tbody tr:hover { background: rgba(102, 192, 244, .06); }
    .scl-table tbody tr.sel { background: rgba(224, 122, 79, .07); }
    .scl-table tbody tr.sel td:first-child { box-shadow: inset 3px 0 0 #e07a4f; }
    .scl-table tbody tr.off { opacity: .55; }
    .scl-table tbody tr.active { background: rgba(102, 192, 244, .11); }

    .c-check { width: 28px; text-align: center; }
    .c-check input { width: 15px; height: 15px; accent-color: #e07a4f; cursor: pointer; }
    .c-check input:disabled { cursor: not-allowed; opacity: .5; }
    .c-item { min-width: 240px; }
    .item-cell { display: flex; align-items: center; gap: 10px; }
    .item-icon { width: 48px; height: 24px; object-fit: contain; border-radius: 2px; background: #0e1621; flex: none; }
    .nm { color: #e9f0f6; font-weight: 600; font-size: 13px; line-height: 1.25; }
    .sub { color: #7d95a9; font-size: 11.5px; margin-top: 1px; line-height: 1.25; }
    .c-buyer { color: #66c0f4; font-weight: 600; white-space: nowrap; }
    .c-seller { color: #a4d007; font-weight: 600; white-space: nowrap; }
    .c-status { min-width: 120px; }

    .muted { color: #6f879a; }
    .warn-text { color: #e6b04a; }
    .err-text { color: #ff8e8e; }
    .ok-text { color: #a4d007; }
    .pill { display: inline-block; padding: 1px 6px; margin: 1px 2px 1px 0; border-radius: 8px; font-size: 11px; white-space: nowrap; }
    .pill.ok { background: rgba(164, 208, 7, .16); color: #b8e321; }
    .pill.err { background: rgba(255, 110, 110, .14); color: #ff9b9b; }
    .pill.run { background: rgba(102, 192, 244, .15); color: #8ed0f5; }

    .scl-empty {
      position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
      padding: 24px; color: #7d95a9; font-size: 14px; text-align: center; pointer-events: none;
    }

    .scl-logwrap { flex: none; max-height: 130px; overflow: auto; background: #0b121b; border-top: 1px solid #2a475e; }
    .scl-log { padding: 6px 12px; font: 12px/1.45 Consolas, "Courier New", monospace; color: #9fb4c7; }
    .log-line.ok { color: #b3dd45; }
    .log-line.err { color: #ff9c9c; }
    .log-line.warn { color: #ffcf7d; }
    .log-line.info { color: #9fb4c7; }

    .scl-footer {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 10px 14px; background: #16202d; border-top: 1px solid #2a475e; flex: none;
    }
    .scl-footer-info { flex: 1 1 320px; min-width: 0; color: #c6d4df; font-size: 13px; }
    .scl-footer-info b { color: #fff; }
    .scl-footer-info .summary { line-height: 1.35; }
    .scl-footer-info .confirm .sub { margin-top: 3px; color: #9fb4c7; }
    .scl-footer-buttons { display: flex; align-items: center; gap: 8px; margin-left: auto; }
    .scl-footer-buttons .scl-btn { padding: 9px 14px; font-size: 13px; }
    .sell-progress .line { line-height: 1.35; }
    .sell-progress .progress { display: block; width: 100%; max-width: 420px; margin: 5px 0 0; height: 6px; }

    .scl-note {
      flex: none; padding: 6px 14px 8px; background: #16202d; color: #6f879a;
      font-size: 11.5px; border-top: 1px solid #1c2f42; line-height: 1.35;
    }
  `;

  const TEMPLATE = `
    <div class="scl-fab hidden" data-role="fab" title="Снять лоты с продажи">
      <span class="fab-ico">🏷</span><span data-role="fabLabel">Снять с продажи</span>
    </div>
    <div class="scl-overlay hidden" data-role="overlay">
      <div class="scl-modal" role="dialog" aria-modal="true" aria-label="Снять лоты с продажи">
        <header class="scl-header">
          <div class="scl-title"><span class="logo">♠</span> Снять лоты с продажи <span class="ver">v1.3.1</span></div>
          <div class="scl-header-right">
            <span class="scl-chip" data-role="chip">Активных: —</span>
            <button type="button" class="scl-x" data-role="close" title="Закрыть">×</button>
          </div>
        </header>
        <div class="scl-toolbar">
          <input type="search" class="scl-search" data-role="search" placeholder="Поиск по названию или типу…" autocomplete="off">
          <select class="scl-select" data-role="type" title="Тип предмета"><option value="all">Все типы</option></select>
          <span class="scl-price-range">
            <span>Цена покупателя:</span>
            <input class="scl-num" data-role="minPrice" type="text" inputmode="decimal" placeholder="от" autocomplete="off">
            <span>—</span>
            <input class="scl-num" data-role="maxPrice" type="text" inputmode="decimal" placeholder="до" autocomplete="off">
          </span>
          <button type="button" class="scl-btn" data-role="refresh" title="Перечитать лоты с рынка">↻ Обновить</button>
          <button type="button" class="scl-btn" data-role="toggleLog" title="Журнал действий">Журнал</button>
          <button type="button" class="scl-btn" data-role="toggleSettings" title="Настройки снятия">⚙ Настройки</button>
        </div>
        <div class="scl-quick">
          <span class="scl-quick-label">Быстрый фильтр по цене:</span>
          <span data-role="chips"></span>
          <label class="scl-check"><input type="checkbox" data-role="dupesOnly"> только дубликаты (2+)</label>
          <button type="button" class="scl-btn scl-btn-mini" data-role="resetFilters">Сбросить фильтры</button>
        </div>
        <div class="scl-settings hidden" data-role="settingsPanel">
          <label class="scl-field"><span>Задержка между снятиями</span>
            <select class="scl-select" data-role="removeDelayMode">
              <option value="fast">0.3–0.6 с (быстро)</option>
              <option value="safe">0.8–1.5 с (медленнее, безопаснее)</option>
            </select>
          </label>
          <label class="scl-check" title="Не даёт Chrome усыплять таймеры и замораживать вкладку, пока идёт снятие (тихий звук)."><input type="checkbox" data-role="backgroundSelling"> Фоновая продажа (вкладку можно свернуть)</label>
          <span class="scl-settings-hint">Настройки сохраняются автоматически</span>
        </div>
        <div class="scl-status" data-role="status">Подключение к Steam…</div>
        <div class="scl-table-wrap">
          <table class="scl-table">
            <thead>
              <tr>
                <th class="c-check"><input type="checkbox" data-role="checkAll" title="Выбрать все видимые"></th>
                <th class="c-item">Лот</th>
                <th class="c-buyer">Цена покупателя</th>
                <th class="c-seller">Вы получите</th>
                <th class="c-status">Статус</th>
              </tr>
            </thead>
            <tbody data-role="tbody"></tbody>
          </table>
          <div class="scl-empty" data-role="empty">Открываю…</div>
        </div>
        <div class="scl-logwrap hidden" data-role="logwrap"><div class="scl-log" data-role="log"></div></div>
        <footer class="scl-footer">
          <div class="scl-footer-info" data-role="footerInfo"></div>
          <div class="scl-footer-buttons" data-role="footerButtons"></div>
        </footer>
        <div class="scl-note">
          Снятие возвращает предметы в инвентарь Steam: лоты исчезают с рынка, повторно выставить их можно вручную.
          Массово отменить снятие нельзя. «Цена покупателя» — сколько платит покупатель, «Вы получите» — после комиссий Steam.
        </div>
      </div>
    </div>
  `;

  let els = null;

  function buildUi() {
    const host = document.createElement('div');
    host.id = 'steam-listing-cleaner-host';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>' + CSS + '</style>' + TEMPLATE;

    const q = (role) => shadow.querySelector('[data-role="' + role + '"]');
    els = {
      shadow,
      fab: q('fab'),
      fabLabel: q('fabLabel'),
      overlay: q('overlay'),
      close: q('close'),
      chip: q('chip'),
      search: q('search'),
      type: q('type'),
      minPrice: q('minPrice'),
      maxPrice: q('maxPrice'),
      refresh: q('refresh'),
      toggleLog: q('toggleLog'),
      toggleSettings: q('toggleSettings'),
      chips: q('chips'),
      dupesOnly: q('dupesOnly'),
      resetFilters: q('resetFilters'),
      settingsPanel: q('settingsPanel'),
      removeDelayMode: q('removeDelayMode'),
      backgroundSelling: q('backgroundSelling'),
      status: q('status'),
      tbody: q('tbody'),
      empty: q('empty'),
      logWrap: q('logwrap'),
      log: q('log'),
      footerInfo: q('footerInfo'),
      footerButtons: q('footerButtons'),
      checkAll: q('checkAll')
    };

    (document.body || document.documentElement).appendChild(host);
    bindEvents();
    renderAll();
    refreshFab();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildUi, { once: true });
  } else {
    buildUi();
  }
})();
