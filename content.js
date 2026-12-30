/*
 * Steam Card Seller — content script.
 * Injects a floating button + modal panel into the Steam inventory page.
 * All Steam requests go through page.js (MAIN world bridge) using the page's own session.
 */
(function () {
  'use strict';

  if (window.top !== window) return;
  if (window.__scsContentLoaded) return;
  window.__scsContentLoaded = true;

  const SCS = globalThis.SCS;
  if (!SCS) return;

  const APP_ID = 753;
  const CONTEXT_ID = '6';
  const PRICE_TTL_MS = 15 * 60 * 1000;
  const PRICE_DELAY_MS = 300;
  const SELL_DELAY_SAFE = [1500, 3000];
  const SELL_DELAY_FAST = [800, 1500];
  const MAX_CONSECUTIVE_ERRORS = 3;
  const RATE_LIMIT_COOLDOWN_MS = 20000;
  const STORAGE_PRICES = 'scs_prices_v1';
  const STORAGE_SETTINGS = 'scs_settings_v1';
  const STORAGE_LAST_STEAMID = 'scs_last_steamid_v1';

  const CONTENT_SOURCE = 'scs-content';
  const PAGE_SOURCE = 'scs-page';

  // ---------------------------------------------------------------------------
  // Bridge to the page (MAIN world)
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
    initialized: false,
    initPromise: null,
    fatal: null,

    walletRaw: null,
    wallet: null,
    currency: null,
    steamId: null,

    groups: [],
    groupsByKey: new Map(),
    totalAssets: 0,
    skipped: 0,
    loadedAt: 0,

    prices: new Map(), // market_hash_name -> { lowestCents, volume, fetchedAt, noMarket, error }
    feesByApp: new Map(), // appid -> { fees, fetchedAt, fallback }
    selection: new Set(),
    copies: new Map(), // key -> number of copies to sell
    groupStatus: new Map(), // key -> { listed, pending, errors, lastError, active }

    strategy: 'below',
    delayMode: 'safe',
    confirmBeforeSell: true,
    backgroundSelling: true,
    settingsOpen: false,
    isCardsPage: false,
    filters: { query: '', filter: 'all' },
    logOpen: false,

    modalOpen: false,
    loading: false,
    loadingPrices: false,
    priceProgress: null,
    lastPriceAt: 0,

    selling: false,
    paused: false,
    stopRequested: false,
    confirmPending: false,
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

  function fmt(cents) {
    return SCS.formatMoney(cents, state.currency);
  }

  function timeHHMM(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function timeHHMMSS(ts) {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0') + ':' + String(d.getSeconds()).padStart(2, '0');
  }

  // ---------------------------------------------------------------------------
  // Storage
  // ---------------------------------------------------------------------------

  async function loadSettings() {
    try {
      const res = await chrome.storage.local.get(STORAGE_SETTINGS);
      const s = (res && res[STORAGE_SETTINGS]) || {};
      state.strategy = s.strategy === 'match' ? 'match' : 'below';
      state.delayMode = s.delayMode === 'fast' ? 'fast' : 'safe';
      state.confirmBeforeSell = s.confirmBeforeSell !== false;
      state.backgroundSelling = s.backgroundSelling !== false;
    } catch (e) {
      state.strategy = 'below';
      state.delayMode = 'safe';
      state.confirmBeforeSell = true;
      state.backgroundSelling = true;
    }
  }

  async function saveSettings() {
    try {
      let prev = {};
      try {
        const res = await chrome.storage.local.get(STORAGE_SETTINGS);
        prev = (res && res[STORAGE_SETTINGS]) || {};
      } catch (e) { /* ignore */ }
      await chrome.storage.local.set({
        [STORAGE_SETTINGS]: Object.assign({}, prev, {
          strategy: state.strategy,
          delayMode: state.delayMode,
          confirmBeforeSell: state.confirmBeforeSell,
          backgroundSelling: state.backgroundSelling
        })
      });
    } catch (e) { /* ignore */ }
  }

  function getSellDelayBounds() {
    return state.delayMode === 'fast' ? SELL_DELAY_FAST : SELL_DELAY_SAFE;
  }

  // ---------------------------------------------------------------------------
  // Active inventory context: show the button only on Steam trading cards (753/6)
  // ---------------------------------------------------------------------------

  let lastSavedSteamId = null;

  function rememberSteamId(steamId) {
    const sid = String(steamId || '');
    if (!/^\d{17}$/.test(sid) || sid === lastSavedSteamId) return;
    lastSavedSteamId = sid;
    try {
      chrome.storage.local.set({ [STORAGE_LAST_STEAMID]: sid });
    } catch (e) { /* ignore */ }
  }

  async function checkActiveContext() {
    try {
      const ctx = await callPage('activeContext', {}, 5000);
      if (ctx && ctx.steamId) rememberSteamId(ctx.steamId);
      const isCards = !!(ctx && Number(ctx.appid) === 753 && String(ctx.contextid) === '6');
      applyActiveContext(isCards);
    } catch (e) { /* bridge not ready yet — try again on the next tick */ }
  }

  function applyActiveContext(isCards) {
    if (state.isCardsPage === isCards) return;
    state.isCardsPage = isCards;
    if (!isCards && state.modalOpen && !state.selling) closeModal();
    updateFabVisibility();
  }

  function updateFabVisibility() {
    if (!els || !els.fab) return;
    els.fab.classList.toggle('hidden', !(state.isCardsPage && !state.modalOpen));
  }

  // ---------------------------------------------------------------------------
  // Background selling support: keep working when the tab is hidden/minimized.
  //   - a Web Worker ticker gives sub-second wakeups in hidden tabs;
  //   - a very low, sub-audible Web Audio signal keeps the tab "playing audio",
  //     so Chrome does not apply intensive timer throttling and does not freeze it;
  //   - the service worker marks the tab non-discardable (Memory Saver).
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
    if (!state.backgroundSelling) return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      if (!keepAliveAudio) {
        const ctx = new AC();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.value = 25; // ниже слышимого диапазона
        gain.gain.value = 0.0015; // хватает детектору звука Chrome, на слух не слышно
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
    if (!state.backgroundSelling) return;
    startKeepAliveAudio();
    ensureTickWorker();
    setTabAutoDiscardable(false);
  }

  function endBackgroundSupport() {
    stopKeepAliveAudio();
    stopTickWorker();
    setTabAutoDiscardable(true);
  }

  async function loadPriceCache() {
    try {
      const res = await chrome.storage.local.get(STORAGE_PRICES);
      const cache = res && res[STORAGE_PRICES];
      if (!cache || cache.currency !== state.wallet.currency || !cache.items) return;
      for (const key of Object.keys(cache.items)) {
        const v = cache.items[key];
        if (v && Number.isFinite(v.fetchedAt) && v.fetchedAt > 0) {
          state.prices.set(key, {
            lowestCents: v.lowestCents == null ? null : Number(v.lowestCents),
            volume: v.volume || '',
            fetchedAt: Number(v.fetchedAt),
            noMarket: !!v.noMarket,
            error: null
          });
        }
      }
    } catch (e) { /* ignore */ }
  }

  async function savePriceCache() {
    if (!state.wallet) return;
    try {
      const items = {};
      for (const g of state.groups) {
        const v = state.prices.get(g.key);
        if (v && Number.isFinite(v.fetchedAt) && v.fetchedAt > 0 && !v.error) {
          items[g.key] = {
            lowestCents: v.lowestCents == null ? null : v.lowestCents,
            volume: v.volume || '',
            fetchedAt: v.fetchedAt,
            noMarket: !!v.noMarket
          };
        }
      }
      await chrome.storage.local.set({ [STORAGE_PRICES]: { currency: state.wallet.currency, items } });
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Data logic
  // ---------------------------------------------------------------------------

  function clampCopies(g) {
    const remaining = g.assetIds.length;
    if (remaining <= 0) return 0;
    let c = state.copies.has(g.key) ? state.copies.get(g.key) : remaining;
    c = parseInt(c, 10);
    if (!Number.isFinite(c) || c < 0) c = remaining;
    return Math.max(0, Math.min(c, remaining));
  }

  function feesForDisplay(appid) {
    const cached = state.feesByApp.get(appid);
    if (cached) return cached.fees;
    return SCS.defaultFees(state.wallet);
  }

  async function ensureFees(appid) {
    const id = Number(appid) || 753;
    const cached = state.feesByApp.get(id);
    if (cached) return cached.fees;
    let fees = SCS.defaultFees(state.wallet);
    let fallback = true;
    try {
      const res = await callPage('fees', { appid: id }, 15000);
      if (res && res.ok && res.data && (res.data.steam_fee || res.data.publisher_fee)) {
        fees = SCS.normalizeFees(res.data, state.wallet);
        fallback = false;
      }
    } catch (e) { /* use defaults */ }
    state.feesByApp.set(id, { fees, fetchedAt: Date.now(), fallback });
    return fees;
  }

  function pricingFor(g) {
    if (!state.wallet) return { status: 'loading' };
    const p = state.prices.get(g.key);
    if (!p || (!p.fetchedAt && !p.error)) return { status: 'loading' };
    if (p.error) return { status: 'error', message: p.error };
    if (p.noMarket || p.lowestCents == null) return { status: 'nomarket' };
    const fees = feesForDisplay(g.feeApp);
    const pricing = SCS.calcPricing({
      lowestCents: p.lowestCents,
      wallet: state.wallet,
      fees,
      strategy: state.strategy
    });
    if (!pricing) return { status: 'nomarket' };
    if (!pricing.valid) {
      return {
        status: 'invalid',
        pricing,
        message: pricing.reason === 'min_price' ? 'Нельзя выставить ниже минимальной цены' : 'Не удалось подобрать цену'
      };
    }
    return { status: 'ready', pricing };
  }

  function visibleGroups() {
    const q = state.filters.query.trim().toLowerCase();
    return state.groups.filter((g) => {
      if (state.filters.filter === 'dupes' && g.count < 2) return false;
      if (state.filters.filter === 'foil' && !g.foil) return false;
      if (q) {
        const hay = (g.name + ' ' + g.game + ' ' + g.type + ' ' + g.marketHashName).toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function computeSummary() {
    let lots = 0;
    let unique = 0;
    let total = 0;
    let blocks = 0;
    for (const g of state.groups) {
      if (!state.selection.has(g.key)) continue;
      const remaining = g.assetIds.length;
      if (remaining <= 0) continue;
      const ps = pricingFor(g);
      if (ps.status !== 'ready') {
        blocks++;
        continue;
      }
      const c = clampCopies(g);
      if (c <= 0) continue;
      unique++;
      lots += c;
      total += c * ps.pricing.youReceive;
    }
    return { lots, unique, total, blocks };
  }

  function priceCounts() {
    let ready = 0;
    let issues = 0;
    for (const g of state.groups) {
      const st = pricingFor(g).status;
      if (st === 'ready') ready++;
      else if (st !== 'loading') issues++;
    }
    return { ready, issues };
  }

  function getGroupStatus(key) {
    let gs = state.groupStatus.get(key);
    if (!gs) {
      gs = { listed: 0, pending: 0, errors: 0, lastError: '', active: false };
      state.groupStatus.set(key, gs);
    }
    return gs;
  }

  // ---------------------------------------------------------------------------
  // Logging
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
    if (state.log.length > 600) state.log.splice(0, state.log.length - 600);
    appendLogLine(entry);
    if (els && els.toggleLog) els.toggleLog.textContent = 'Журнал (' + state.log.length + ')';
    try {
      console.log('[Steam Card Seller]', entry.text);
    } catch (e) { /* ignore */ }
  }

  // ---------------------------------------------------------------------------
  // Price fetching
  // ---------------------------------------------------------------------------

  async function requestPriceEntry(g) {
    let lastErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let res;
      try {
        res = await callPage(
          'priceOverview',
          { market_hash_name: g.marketHashName, currency: state.wallet.currency },
          25000
        );
      } catch (e) {
        lastErr = e;
        if (attempt < 1) {
          await sleep(800);
          continue;
        }
        break;
      }

      if (res && res.ok && res.data && res.data.success) {
        if (res.data.lowest_price) {
          const cents = SCS.parsePrice(res.data.lowest_price, state.currency);
          if (cents == null) {
            lastErr = new Error('Не удалось разобрать цену «' + res.data.lowest_price + '»');
            break;
          }
          return { lowestCents: cents, volume: res.data.volume || '', fetchedAt: Date.now(), noMarket: false, error: null };
        }
        return { lowestCents: null, volume: res.data.volume || '', fetchedAt: Date.now(), noMarket: true, error: null };
      }

      const status = res ? res.status : 0;
      const msg = (res && res.data && (res.data.message || res.data.error)) || 'HTTP ' + (status || '?');
      const err = new Error(msg);
      err.rateLimited = status === 429 || /too many|rate limit|rate-limit/i.test(msg);
      lastErr = err;
      if (err.rateLimited && attempt < 2) {
        await sleep(3000 * (attempt + 1));
        continue;
      }
      break;
    }
    throw lastErr || new Error('Не удалось получить цену');
  }

  async function loadPrices(force) {
    if (state.loadingPrices || !state.wallet || !state.groups.length) return;
    const now = Date.now();
    const toFetch = [];
    for (const g of state.groups) {
      const p = state.prices.get(g.key);
      const fresh = p && !p.error && Number.isFinite(p.fetchedAt) && p.fetchedAt > 0 && now - p.fetchedAt < PRICE_TTL_MS;
      if (force || !fresh) toFetch.push(g);
    }

    if (!toFetch.length) {
      state.lastPriceAt = Date.now();
      renderAll();
      return;
    }

    state.loadingPrices = true;
    state.priceProgress = { done: 0, total: toFetch.length };
    renderToolbarState();
    renderStatus();
    renderFooter();

    let done = 0;
    let errorStreak = 0;
    for (let i = 0; i < toFetch.length; i++) {
      const g = toFetch[i];
      let entry;
      try {
        entry = await requestPriceEntry(g);
        errorStreak = 0;
      } catch (e) {
        entry = { lowestCents: null, fetchedAt: 0, error: errorMessage(e) };
        errorStreak++;
      }
      state.prices.set(g.key, entry);
      done++;
      state.priceProgress = { done, total: toFetch.length };
      updateRow(g.key);
      renderStatus();
      renderFooter();
      if (done % 20 === 0) savePriceCache();
      if (i < toFetch.length - 1) {
        await sleep(PRICE_DELAY_MS + (errorStreak >= 3 ? 1500 : 0));
      }
    }

    state.loadingPrices = false;
    state.priceProgress = null;
    state.lastPriceAt = Date.now();
    await savePriceCache();
    renderAll();
    const counts = priceCounts();
    if (counts.issues > 0) log('warn', 'Цены загружены с проблемами: ' + counts.ready + ' из ' + state.groups.length + ' видов, проблемных: ' + counts.issues);
    else log('info', 'Цены загружены: ' + counts.ready + ' видов карточек');
  }

  // ---------------------------------------------------------------------------
  // Inventory loading / initialization
  // ---------------------------------------------------------------------------

  function populateSettingsUi() {
    if (!els || !state.wallet) return;
    const step = fmt(state.wallet.increment);
    els.strategy.innerHTML =
      '<option value="below">Ниже минимальной (−' + esc(step) + ')</option>' +
      '<option value="match">По минимальной цене</option>';
    els.strategy.value = state.strategy;
    els.delayMode.value = state.delayMode;
    els.confirmBeforeSell.checked = !!state.confirmBeforeSell;
    els.backgroundSelling.checked = !!state.backgroundSelling;
  }

  async function reloadInventory() {
    if (state.loading) return;
    state.loading = true;
    state.confirmPending = false;
    state.lastRun = null;
    state.fatal = null;
    renderAll();
    renderStatus();
    try {
      const inv = await callPage('inventory', { steamId: state.steamId }, 90000);
      const grouped = SCS.groupInventory(inv.assets, inv.descriptions);
      state.groups = grouped.groups.sort((a, b) => (b.count - a.count) || a.name.localeCompare(b.name, 'ru'));
      state.groupsByKey = new Map(state.groups.map((g) => [g.key, g]));
      state.skipped = grouped.skipped;
      state.totalAssets = Number(inv.total) || inv.assets.length;
      state.selection = new Set(state.groups.map((g) => g.key));
      state.copies = new Map(state.groups.map((g) => [g.key, g.count]));
      state.groupStatus = new Map();
      state.loadedAt = Date.now();
      log('info', 'Инвентарь: ' + state.totalAssets + ' предмет(ов), карточек: ' + state.groups.length + ' видов' + (state.skipped ? ', пропущено не-карточек: ' + state.skipped : ''));
    } catch (e) {
      state.fatal = 'Не удалось загрузить инвентарь: ' + errorMessage(e);
      state.groups = [];
      state.groupsByKey = new Map();
      state.selection = new Set();
      state.copies = new Map();
      log('err', state.fatal);
    } finally {
      state.loading = false;
    }
    renderAll();
    if (!state.fatal) await loadPrices(false);
  }

  async function initialize() {
    if (state.initPromise) return state.initPromise;
    state.initPromise = (async () => {
      try {
        const init = await callPage('init', {}, 15000);
        if (!init || !init.ready) {
          state.fatal = 'Похоже, ты не вошёл в Steam. Войди в аккаунт и обнови страницу инвентаря.';
          renderAll();
          return;
        }
        state.steamId = init.steamId;
        state.walletRaw = init.wallet;
        state.wallet = SCS.normalizeWallet(init.wallet);
        state.currency = init.currency || {
          strSymbol: '',
          strDecimalSymbol: '.',
          strThousandsSeparator: ',',
          bSymbolIsPrefix: false,
          bWholeUnitsOnly: false,
          strSymbolAndNumberSeparator: '',
          strCode: String(state.wallet.currency)
        };
        await loadSettings();
        await loadPriceCache();
        populateSettingsUi();
        state.initialized = true;
        renderAll();
        log('info', 'Подключено: SteamID ' + state.steamId + ', валюта ' + (state.currency.strCode || state.wallet.currency));
        if (!state.groups.length) await reloadInventory();
      } catch (e) {
        state.fatal = 'Ошибка подключения к Steam: ' + errorMessage(e);
        log('err', state.fatal);
        renderAll();
      }
    })();
    return state.initPromise;
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function rowHtml(g) {
    const key = g.key;
    const remaining = g.assetIds.length;
    const initial = g.count;
    const copies = clampCopies(g);
    const ps = pricingFor(g);
    const selected = state.selection.has(key);
    const ready = ps.status === 'ready';
    const canPick = ready && remaining > 0 && !state.selling;
    const checked = selected && ready && remaining > 0;
    const gs = state.groupStatus.get(key);
    const active = !!(gs && gs.active) && state.selling;

    let lowTxt = '…';
    let ourTxt = '…';
    let getTxt = '…';
    let totalTxt = '…';
    let ourCls = '';

    if (ready) {
      lowTxt = fmt(ps.pricing.lowestCents);
      ourTxt = fmt(ps.pricing.buyerPays);
      getTxt = fmt(ps.pricing.youReceive);
      totalTxt = copies > 0 ? fmt(ps.pricing.youReceive * copies) : '—';
    } else if (ps.status === 'loading') {
      lowTxt = '…';
      ourTxt = '…';
      getTxt = '…';
      totalTxt = '…';
    } else if (ps.status === 'nomarket') {
      lowTxt = '—';
      ourTxt = '<span class="muted">нет на рынке</span>';
      getTxt = '—';
      totalTxt = '—';
      ourCls = 'wide';
    } else if (ps.status === 'error') {
      lowTxt = '—';
      ourTxt = '<span class="err-text" title="' + esc(ps.message || '') + '">ошибка цены</span>';
      getTxt = '—';
      totalTxt = '—';
      ourCls = 'wide';
    } else if (ps.status === 'invalid') {
      lowTxt = fmt(ps.pricing.lowestCents);
      ourTxt = '<span class="warn-text" title="' + esc(ps.message || '') + '">нельзя ниже мин.</span>';
      getTxt = '—';
      totalTxt = '—';
      ourCls = 'wide';
    }

    let statusHtml = '<span class="muted">—</span>';
    if (active) {
      statusHtml = '<span class="pill run">⏳ продаётся…</span>';
    } else if (gs && (gs.listed || gs.pending || gs.errors)) {
      const parts = [];
      if (gs.listed) parts.push('<span class="pill ok" title="Выставлено (подтверждение не требуется)">✔ ' + gs.listed + '</span>');
      if (gs.pending) parts.push('<span class="pill wait" title="Ждёт подтверждения в приложении Steam">⏳ ' + gs.pending + '</span>');
      if (gs.errors) parts.push('<span class="pill err" title="' + esc(gs.lastError || 'Ошибка') + '">✖ ' + gs.errors + '</span>');
      statusHtml = parts.join(' ');
    } else if (remaining === 0) {
      statusHtml = '<span class="pill ok">готово</span>';
    }

    let qtyHtml;
    if (remaining === 0) {
      qtyHtml = '<span class="muted">0 шт.</span>';
    } else {
      qtyHtml =
        '<div class="avail">' + remaining + (remaining !== initial ? ' из ' + initial : '') + ' шт.</div>' +
        '<label class="copies-wrap">продать <input type="number" class="copies" data-role="copies" min="1" max="' + remaining +
        '" step="1" value="' + (copies > 0 ? copies : remaining) + '"' + (state.selling || !ready ? ' disabled' : '') + '></label>';
    }

    const trCls = [
      selected && ready && remaining > 0 ? 'sel' : '',
      !ready || remaining === 0 ? 'off' : '',
      active ? 'active' : ''
    ].filter(Boolean).join(' ');

    return (
      '<tr data-key="' + esc(key) + '" class="' + trCls + '">' +
        '<td class="c-check"><input type="checkbox" data-role="sel"' + (checked ? ' checked' : '') + (canPick ? '' : ' disabled') + '></td>' +
        '<td class="c-card"><div class="card-cell">' +
          (g.icon ? '<img class="card-icon" src="' + esc(g.icon) + '" alt="" loading="lazy">' : '<div class="card-icon"></div>') +
          '<div class="card-meta"><div class="nm" title="' + esc(g.marketHashName) + '">' + esc(g.name) +
          (g.foil ? ' <span class="badge foil">Foil</span>' : '') + '</div>' +
          '<div class="sub">' + esc(g.game || g.type || 'Steam') + '</div></div>' +
        '</div></td>' +
        '<td class="c-qty">' + qtyHtml + '</td>' +
        '<td class="c-low">' + lowTxt + '</td>' +
        '<td class="c-our ' + ourCls + '">' + ourTxt + '</td>' +
        '<td class="c-get">' + getTxt + '</td>' +
        '<td class="c-total">' + totalTxt + '</td>' +
        '<td class="c-status">' + statusHtml + '</td>' +
      '</tr>'
    );
  }

  function renderTable() {
    if (!els) return;
    const rows = visibleGroups();
    state.rowEls = new Map();

    if (state.fatal) {
      els.tbody.innerHTML = '';
      els.empty.textContent = state.fatal;
      els.empty.classList.remove('hidden');
    } else if (!state.groups.length) {
      els.tbody.innerHTML = '';
      els.empty.textContent = state.loading || !state.initialized ? 'Загружаю инвентарь…' : 'В инвентаре нет карточек Steam для продажи.';
      els.empty.classList.remove('hidden');
    } else if (!rows.length) {
      els.tbody.innerHTML = '';
      els.empty.textContent = 'Ничего не найдено по фильтру';
      els.empty.classList.remove('hidden');
    } else {
      els.empty.classList.add('hidden');
      els.tbody.innerHTML = rows.map(rowHtml).join('');
      for (const tr of els.tbody.querySelectorAll('tr[data-key]')) {
        state.rowEls.set(tr.getAttribute('data-key'), tr);
      }
    }
    updateHeaderCheck();
  }

  function updateRow(key) {
    if (!els) return;
    const g = state.groupsByKey.get(key);
    const tr = state.rowEls.get(key);
    if (!g || !tr || !tr.isConnected) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = rowHtml(g).trim();
    const newTr = tpl.content.firstElementChild;
    if (!newTr) return;
    tr.replaceWith(newTr);
    state.rowEls.set(key, newTr);
    updateHeaderCheck();
  }

  function updateHeaderCheck() {
    if (!els || !els.checkAll) return;
    const rows = visibleGroups().filter((g) => pricingFor(g).status === 'ready' && g.assetIds.length > 0);
    const some = rows.some((g) => state.selection.has(g.key));
    const all = rows.length > 0 && rows.every((g) => state.selection.has(g.key));
    els.checkAll.checked = all;
    els.checkAll.indeterminate = !all && some;
    els.checkAll.disabled = state.selling || rows.length === 0 || state.loading || state.loadingPrices || !!state.fatal;
  }

  function renderWalletChip() {
    if (!els) return;
    if (state.currency && state.wallet) {
      els.walletChip.textContent = 'Валюта: ' + (state.currency.strCode || state.wallet.currency);
    } else {
      els.walletChip.textContent = 'Steam';
    }
  }

  function renderToolbarState() {
    if (!els) return;
    const busy = state.selling || state.loading || state.loadingPrices;
    els.search.disabled = state.selling;
    els.filter.disabled = state.selling;
    els.strategy.disabled = busy;
    els.delayMode.disabled = busy;
    els.confirmBeforeSell.disabled = busy;
    els.backgroundSelling.disabled = busy;
    els.refreshInventory.disabled = busy;
    els.refreshPrices.disabled = busy || !state.groups.length || !!state.fatal;
    els.close.disabled = state.selling;
    els.toggleLog.textContent = 'Журнал' + (state.log.length ? ' (' + state.log.length + ')' : '');
    els.logWrap.classList.toggle('hidden', !state.logOpen);
    els.settingsPanel.classList.toggle('hidden', !state.settingsOpen);
    els.toggleSettings.classList.toggle('active', !!state.settingsOpen);
    if (els.strategy.value !== state.strategy) els.strategy.value = state.strategy;
    if (els.delayMode.value !== state.delayMode) els.delayMode.value = state.delayMode;
    if (els.confirmBeforeSell.checked !== !!state.confirmBeforeSell) els.confirmBeforeSell.checked = !!state.confirmBeforeSell;
    if (els.backgroundSelling.checked !== !!state.backgroundSelling) els.backgroundSelling.checked = !!state.backgroundSelling;
  }

  function renderStatus() {
    if (!els) return;
    let html = '';
    let cls = 'scs-status';

    if (state.fatal) {
      html = '⚠ ' + esc(state.fatal);
      cls += ' err';
    } else if (state.loading) {
      html = '⏳ Загружаю инвентарь карточек…';
    } else if (state.loadingPrices && state.priceProgress) {
      const pr = state.priceProgress;
      const pct = pr.total ? Math.round((pr.done / pr.total) * 100) : 0;
      html = '⏳ Загружаю минимальные цены: <b>' + pr.done + ' / ' + pr.total + '</b>' +
        '<span class="progress"><span style="width:' + pct + '%"></span></span>';
    } else if (state.selling && state.stats) {
      const st = state.stats;
      html = '⏳ Идёт продажа: обработано <b>' + st.done + ' / ' + st.total + '</b> · выставлено ' + st.listed +
        ' · ждут подтверждения ' + st.pending + ' · ошибок ' + st.errors + (state.paused ? ' · <span class="warn-text">ПАУЗА</span>' : '');
    } else if (!state.initialized) {
      html = 'Подключение к Steam…';
    } else {
      const counts = priceCounts();
      const listInfo = 'Карточек: <b>' + state.totalAssets + '</b> · видов: <b>' + state.groups.length + '</b>' +
        (state.skipped ? ' · пропущено не-карточек: ' + state.skipped : '');
      let priceInfo = '';
      if (state.groups.length) {
        if (state.loadingPrices) priceInfo = ' · загружаю цены…';
        else {
          priceInfo = ' · цены: ' + counts.ready + '/' + state.groups.length;
          if (counts.issues) priceInfo += ' (проблемных: ' + counts.issues + ')';
          if (state.lastPriceAt) priceInfo += ' · обновлено ' + timeHHMM(state.lastPriceAt);
        }
      }
      let runInfo = '';
      if (state.lastRun) {
        const r = state.lastRun;
        runInfo = ' · <span class="' + (r.errors ? 'warn-text' : 'ok-text') + '">' + (r.stopped ? 'остановлено' : 'готово') +
          ': выставлено ' + r.listed + ', ждут подтв. ' + r.pending + ', ошибок ' + r.errors + '</span>';
        if (r.pending > 0) runInfo += ' · <span class="warn-text">подтверди лоты в приложении Steam</span>';
      }
      html = listInfo + priceInfo + runInfo;
    }

    els.status.className = cls;
    els.status.innerHTML = html;
  }

  function renderFooter() {
    if (!els) return;

    if (state.selling && state.stats) {
      const st = state.stats;
      const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
      els.footerInfo.innerHTML =
        '<div class="sell-progress">' +
          '<div class="line"><b>Продажа:</b> обработано ' + st.done + ' из ' + st.total +
          ' · выставлено ' + st.listed + ' · ждут подтв. ' + st.pending + ' · ошибок ' + st.errors +
          (state.paused ? ' · <span class="warn-text">ПАУЗА</span>' : '') +
          (state.backgroundSelling ? ' · <span class="muted">вкладку можно свернуть</span>' : '') + '</div>' +
          '<div class="progress"><span style="width:' + pct + '%"></span></div>' +
        '</div>';
      els.footerButtons.innerHTML =
        '<button type="button" class="scs-btn" data-action="pause">' + (state.paused ? '▶ Продолжить' : '⏸ Пауза') + '</button>' +
        '<button type="button" class="scs-btn danger" data-action="stop">⏹ Стоп</button>';
      return;
    }

    const sum = computeSummary();

    if (state.confirmPending && sum.lots > 0) {
      els.footerInfo.innerHTML =
        '<div class="confirm">' +
          '<div class="line"><b>Подтверди продажу:</b> ' + sum.lots + ' лот(ов) с ' + sum.unique + ' вид(ов) карточек. ' +
          'Цена каждого вида пересчитается по актуальному минимуму перед выставлением.</div>' +
          '<div class="sub">Получишь ≈ <b>' + fmt(sum.total) + '</b> после комиссий Steam. Отменить все лоты разом нельзя — только по одному на рынке.</div>' +
        '</div>';
      els.footerButtons.innerHTML =
        '<button type="button" class="scs-btn danger" data-action="confirm-sell">Да, продать ' + sum.lots + ' лот(ов)</button>' +
        '<button type="button" class="scs-btn" data-action="cancel-confirm">Отмена</button>';
      return;
    }

    let summary = 'Выбрано: <b>' + sum.lots + '</b> лот(ов) · ' + sum.unique + ' вид(ов) · получишь ≈ <b>' + fmt(sum.total) + '</b>';
    if (sum.blocks) summary += ' <span class="muted">· ещё ' + sum.blocks + ' вид(ов) без цены/недоступны</span>';
    if (!state.groups.length) summary = state.fatal ? 'Нет данных' : 'Нет карточек для продажи';
    if (state.loadingPrices) summary = state.priceProgress ? 'Загружаю цены: ' + state.priceProgress.done + ' / ' + state.priceProgress.total + '…' : 'Загружаю цены…';

    els.footerInfo.innerHTML = '<div class="summary">' + summary + '</div>';
    const disabled = sum.lots === 0 || state.loading || state.loadingPrices || !state.initialized || !!state.fatal;
    els.footerButtons.innerHTML =
      '<button type="button" class="scs-btn primary" data-action="sell"' + (disabled ? ' disabled' : '') + '>' +
      'Продать выбранные' + (sum.lots ? ' (' + sum.lots + ')' : '') + '</button>';
  }

  function renderAll() {
    if (!els) return;
    renderWalletChip();
    renderToolbarState();
    renderTable();
    renderStatus();
    renderFooter();
  }

  // ---------------------------------------------------------------------------
  // Selling
  // ---------------------------------------------------------------------------

  function buildTasks() {
    const tasks = [];
    for (const g of state.groups) {
      if (!state.selection.has(g.key)) continue;
      const remaining = g.assetIds.length;
      if (remaining <= 0) continue;
      if (pricingFor(g).status !== 'ready') continue;
      const copies = clampCopies(g);
      if (copies <= 0) continue;
      tasks.push({ group: g, assetIds: g.assetIds.slice(0, copies) });
    }
    return tasks;
  }

  async function waitWhilePaused() {
    while (state.paused && !state.stopRequested) {
      await sleep(200);
    }
    return !state.stopRequested;
  }

  async function interruptibleDelay(ms) {
    let remaining = ms;
    let last = Date.now();
    const useTicker = !!tickWorker;
    while (remaining > 0 || state.paused) {
      if (state.stopRequested) return false;
      if (state.paused) {
        await sleep(150);
        last = Date.now(); // время паузы не учитывается
        continue;
      }
      if (useTicker) await waitTickOrTimeout(250);
      else await sleep(Math.min(120, remaining));
      const now = Date.now();
      const delta = now - last; // реально прошедшее время (в т.ч. если таймер сработал позже)
      last = now;
      remaining -= delta;
    }
    return !state.stopRequested;
  }

  function removeAsset(g, assetId) {
    const idx = g.assetIds.indexOf(String(assetId));
    if (idx >= 0) g.assetIds.splice(idx, 1);
  }

  function togglePause() {
    if (!state.selling) return;
    state.paused = !state.paused;
    if (!state.paused) {
      state.consecutiveErrors = 0;
      log('info', '▶ Продолжаю продажу');
    } else {
      log('warn', '⏸ Пауза — текущий запрос завершится, следующие лоты ждут «Продолжить»');
    }
    renderStatus();
    renderFooter();
  }

  function requestStop() {
    if (!state.selling || state.stopRequested) return;
    state.stopRequested = true;
    state.paused = false;
    log('warn', '⏹ Останавливаюсь после текущего запроса…');
    renderStatus();
    renderFooter();
  }

  async function startSelling() {
    if (state.selling || state.loading || state.loadingPrices) return;
    const tasks = buildTasks();
    if (!tasks.length) return;

    state.selling = true;
    state.paused = false;
    state.stopRequested = false;
    state.confirmPending = false;
    state.consecutiveErrors = 0;
    state.lastRun = null;
    state.stats = {
      total: tasks.reduce((sum, t) => sum + t.assetIds.length, 0),
      done: 0,
      listed: 0,
      pending: 0,
      errors: 0
    };
    state.logOpen = true;
    beginBackgroundSupport();

    const [delayMin, delayMax] = getSellDelayBounds();
    renderAll();
    log(
      'info',
      'Старт продажи: ' + tasks.length + ' вид(ов), ' + state.stats.total + ' лот(ов), стратегия «' +
      (state.strategy === 'match' ? 'по минимальной цене' : 'ниже минимальной на ' + fmt(state.wallet.increment)) +
      '», задержка ' + (delayMin / 1000) + '–' + (delayMax / 1000) + ' с' +
      (state.confirmBeforeSell ? '' : ', без подтверждения') +
      (state.backgroundSelling ? ', фоновая продажа: вкл (вкладку можно свернуть)' : '')
    );

    const delayBetween = () => delayMin + Math.floor(Math.random() * (delayMax - delayMin + 1));

    try {
      let firstRequest = true;

      outer:
      for (const task of tasks) {
        const g = task.group;
        if (state.stopRequested) break;
        if (!(await waitWhilePaused())) break;

        const gs = getGroupStatus(g.key);
        gs.active = true;
        updateRow(g.key);
        renderFooter();
        renderStatus();

        // Refresh the lowest price right before listing this kind of card.
        let pricing = null;
        try {
          let entry;
          try {
            entry = await requestPriceEntry(g);
            state.prices.set(g.key, entry);
          } catch (freshErr) {
            const cached = state.prices.get(g.key);
            if (cached && !cached.error && Number.isFinite(cached.lowestCents) && cached.lowestCents > 0) {
              log('warn', 'Не удалось обновить цену «' + g.name + '» (' + errorMessage(freshErr) + ') — использую кэш');
              entry = cached;
            } else {
              throw freshErr;
            }
          }

          const fees = await ensureFees(g.feeApp);
          const p = SCS.calcPricing({
            lowestCents: entry.lowestCents,
            wallet: state.wallet,
            fees,
            strategy: state.strategy
          });

          if (entry.noMarket || !p) {
            gs.errors++;
            gs.lastError = 'нет активной цены на рынке';
            state.stats.errors += task.assetIds.length;
            state.stats.done += task.assetIds.length;
            gs.active = false;
            log('err', '✖ «' + g.name + '»: нет активной цены на рынке — пропуск');
            updateRow(g.key);
            renderFooter();
            renderStatus();
            continue;
          }
          if (!p.valid) {
            gs.errors++;
            gs.lastError = p.reason === 'min_price' ? 'нельзя выставить ниже минимальной цены' : 'не удалось подобрать цену';
            state.stats.errors += task.assetIds.length;
            state.stats.done += task.assetIds.length;
            gs.active = false;
            log('err', '✖ «' + g.name + '»: ' + gs.lastError + ' — пропуск');
            updateRow(g.key);
            renderFooter();
            renderStatus();
            continue;
          }
          pricing = p;
        } catch (e) {
          gs.errors++;
          gs.lastError = 'не удалось получить цену: ' + errorMessage(e);
          state.stats.errors += task.assetIds.length;
          state.stats.done += task.assetIds.length;
          gs.active = false;
          log('err', '✖ «' + g.name + '»: ' + gs.lastError + ' — пропуск');
          updateRow(g.key);
          renderFooter();
          renderStatus();
          continue;
        }

        updateRow(g.key);

        for (const assetId of task.assetIds) {
          if (state.stopRequested) break outer;
          if (!(await waitWhilePaused())) break outer;

          if (!firstRequest) {
            const okDelay = await interruptibleDelay(delayBetween());
            if (!okDelay) break outer;
          }
          firstRequest = false;

          let res = null;
          let callErr = null;
          try {
            res = await callPage(
              'sellItem',
              { appid: APP_ID, contextid: CONTEXT_ID, assetid: assetId, amount: 1, price: pricing.basePrice },
              45000
            );
          } catch (e) {
            callErr = e;
          }

          const st = state.stats;
          st.done++;
          const data = res && res.data;

          if (!callErr && res && res.ok && data && data.success) {
            const requires = !!data.requires_confirmation;
            removeAsset(g, assetId);
            if (requires) {
              st.pending++;
              gs.pending++;
            } else {
              st.listed++;
              gs.listed++;
            }
            state.consecutiveErrors = 0;
            const rem = g.assetIds.length;
            if (state.copies.get(g.key) > rem) state.copies.set(g.key, rem);
            log(
              'ok',
              '✔ «' + g.name + '» → ' + fmt(pricing.buyerPays) + ' (получишь ' + fmt(pricing.youReceive) + ')' +
              (requires ? ' · ждёт подтверждения в приложении' : ' · выставлено')
            );
          } else {
            let msg;
            if (callErr) msg = errorMessage(callErr);
            else if (data && (data.message || data.error)) msg = data.message || data.error;
            else if (res && res.text) msg = res.text.slice(0, 120);
            else msg = 'HTTP ' + (res ? res.status : '?');
            const rateLimited = !callErr && res && (res.status === 429 || /too quickly|too many|rate limit|slow down/i.test(msg));
            st.errors++;
            gs.errors++;
            gs.lastError = msg;
            state.consecutiveErrors++;
            log('err', '✖ «' + g.name + '»: ' + msg + (res && res.status ? ' (HTTP ' + res.status + ')' : ''));
            if (rateLimited) {
              log('warn', 'Steam ограничил частоту запросов — пауза ' + Math.round(RATE_LIMIT_COOLDOWN_MS / 1000) + ' с…');
              const okCooldown = await interruptibleDelay(RATE_LIMIT_COOLDOWN_MS);
              if (!okCooldown) break outer;
            }
            if (state.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS && !state.stopRequested) {
              state.paused = true;
              log('warn', MAX_CONSECUTIVE_ERRORS + ' ошибки подряд — продажа на паузе. Проверь сообщение выше и нажми «Продолжить» или «Стоп».');
            }
          }

          updateRow(g.key);
          renderFooter();
          renderStatus();
          if (state.stopRequested) break outer;
        }

        gs.active = false;
        updateRow(g.key);
        savePriceCache();
      }

      for (const gs of state.groupStatus.values()) gs.active = false;
    } catch (e) {
      log('err', 'Непредвиденная ошибка продажи: ' + errorMessage(e));
    } finally {
      endBackgroundSupport();
      for (const gs of state.groupStatus.values()) gs.active = false;
      const st = state.stats;
      const stopped = state.stopRequested;
      state.selling = false;
      state.paused = false;
      state.stopRequested = false;
      state.lastPriceAt = Date.now();
      state.lastRun = {
        total: st.total,
        done: st.done,
        listed: st.listed,
        pending: st.pending,
        errors: st.errors,
        stopped
      };
      const tail = st.pending > 0 ? ' Подтверди лоты в приложении Steam.' : '';
      log(stopped ? 'warn' : 'info', (stopped ? '⏹ Остановлено' : '✅ Готово') + ': выставлено ' + st.listed + ', ждут подтверждения ' + st.pending + ', ошибок ' + st.errors + ' из ' + st.total + '.' + tail);
      savePriceCache();
      renderAll();
    }
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  let searchTimer = null;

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
      state.filters.query = els.search.value;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        renderTable();
        updateHeaderCheck();
      }, 120);
    });

    els.filter.addEventListener('change', () => {
      state.filters.filter = els.filter.value;
      renderTable();
      updateHeaderCheck();
    });

    els.strategy.addEventListener('change', () => {
      if (state.selling || state.loading || state.loadingPrices) return;
      state.strategy = els.strategy.value === 'match' ? 'match' : 'below';
      state.confirmPending = false;
      state.lastRun = null;
      saveSettings();
      renderTable();
      renderStatus();
      renderFooter();
    });

    els.delayMode.addEventListener('change', () => {
      if (state.selling || state.loading || state.loadingPrices) return;
      state.delayMode = els.delayMode.value === 'fast' ? 'fast' : 'safe';
      saveSettings();
    });

    els.confirmBeforeSell.addEventListener('change', () => {
      if (state.selling || state.loading || state.loadingPrices) return;
      state.confirmBeforeSell = !!els.confirmBeforeSell.checked;
      if (!state.confirmBeforeSell) state.confirmPending = false;
      saveSettings();
      renderFooter();
    });

    els.backgroundSelling.addEventListener('change', () => {
      if (state.selling || state.loading || state.loadingPrices) return;
      state.backgroundSelling = !!els.backgroundSelling.checked;
      saveSettings();
      renderFooter();
    });

    els.toggleSettings.addEventListener('click', () => {
      state.settingsOpen = !state.settingsOpen;
      renderToolbarState();
    });

    els.refreshInventory.addEventListener('click', async () => {
      if (state.selling || state.loading || state.loadingPrices) return;
      if (!state.wallet || state.fatal) {
        state.initPromise = null;
        state.initPromise = initialize();
        return;
      }
      await reloadInventory();
    });

    els.refreshPrices.addEventListener('click', async () => {
      if (state.selling || state.loading || state.loadingPrices || !state.groups.length) return;
      state.lastRun = null;
      await loadPrices(true);
    });

    els.toggleLog.addEventListener('click', () => {
      state.logOpen = !state.logOpen;
      renderToolbarState();
    });

    els.checkAll.addEventListener('change', () => {
      if (state.selling || state.loading || state.loadingPrices) return;
      const rows = visibleGroups().filter((g) => pricingFor(g).status === 'ready' && g.assetIds.length > 0);
      if (els.checkAll.checked) {
        for (const g of rows) state.selection.add(g.key);
      } else {
        for (const g of rows) state.selection.delete(g.key);
      }
      state.confirmPending = false;
      renderTable();
      renderFooter();
    });

    els.tbody.addEventListener('change', (e) => {
      const target = e.target;
      if (!target || !target.getAttribute) return;
      const role = target.getAttribute('data-role');
      const tr = target.closest ? target.closest('tr[data-key]') : null;
      if (!tr) return;
      const key = tr.getAttribute('data-key');
      const g = state.groupsByKey.get(key);
      if (!g) return;

      if (role === 'sel') {
        if (target.checked) state.selection.add(key);
        else state.selection.delete(key);
        state.confirmPending = false;
        updateRow(key);
        renderFooter();
      } else if (role === 'copies') {
        const rem = g.assetIds.length;
        let n = parseInt(target.value, 10);
        if (!Number.isFinite(n) || n < 1) n = 1;
        if (n > rem) n = rem;
        state.copies.set(key, n);
        state.confirmPending = false;
        updateRow(key);
        renderFooter();
      }
    });

    els.footerButtons.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
      if (!btn) return;
      const action = btn.getAttribute('data-action');
      if (action === 'sell') {
        if (btn.disabled) return;
        const sum = computeSummary();
        if (!sum.lots) return;
        if (state.confirmBeforeSell) {
          state.confirmPending = true;
          renderFooter();
        } else {
          startSelling();
        }
      } else if (action === 'cancel-confirm') {
        state.confirmPending = false;
        renderFooter();
      } else if (action === 'confirm-sell') {
        state.confirmPending = false;
        startSelling();
      } else if (action === 'pause') {
        togglePause();
      } else if (action === 'stop') {
        requestStop();
      }
    });
  }

  function openModal() {
    if (state.modalOpen || !state.isCardsPage) return;
    state.modalOpen = true;
    els.overlay.classList.remove('hidden');
    updateFabVisibility();
    renderAll();
    initialize();
  }

  function closeModal() {
    if (!state.modalOpen) return;
    if (state.selling) return; // нельзя закрыть во время продажи
    state.modalOpen = false;
    state.confirmPending = false;
    els.overlay.classList.add('hidden');
    updateFabVisibility();
  }

  // ---------------------------------------------------------------------------
  // UI skeleton
  // ---------------------------------------------------------------------------

  const CSS = `
    :host { all: initial; }
    *, *::before, *::after { box-sizing: border-box; }
    .hidden { display: none !important; }

    .scs-fab {
      position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
      display: flex; align-items: center; gap: 8px;
      padding: 11px 16px; border-radius: 6px; cursor: pointer; user-select: none;
      background: linear-gradient(to bottom, #a4d007 5%, #536904 95%);
      border: 1px solid #3d4e04; color: #fff;
      font: 700 14px/1 "Motiva Sans", "Segoe UI", Arial, sans-serif;
      text-shadow: 1px 1px 0 rgba(0,0,0,.3);
      box-shadow: 0 4px 18px rgba(0,0,0,.55);
    }
    .scs-fab:hover { background: linear-gradient(to bottom, #b6e30a 5%, #5f7a05 95%); }
    .scs-fab .fab-ico { font-size: 16px; line-height: 1; }

    .scs-overlay {
      position: fixed; inset: 0; z-index: 2147483001;
      background: rgba(0, 0, 0, .72);
      display: flex; align-items: center; justify-content: center; padding: 16px;
      font: 13px/1.35 "Motiva Sans", "Segoe UI", Arial, sans-serif; color: #c6d4df;
    }

    .scs-modal {
      width: min(1180px, 100%); height: min(88vh, 920px);
      display: flex; flex-direction: column; overflow: hidden;
      background: #1b2838; border: 1px solid #2a475e; border-radius: 8px;
      box-shadow: 0 16px 56px rgba(0, 0, 0, .75);
      color: #c6d4df; font: 13px/1.35 "Motiva Sans", "Segoe UI", Arial, sans-serif;
      text-align: left;
    }
    .scs-modal button, .scs-modal input, .scs-modal select { font-family: inherit; }

    .scs-header {
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
      padding: 12px 16px; background: linear-gradient(90deg, #171a21, #22344a);
      border-bottom: 1px solid #2a475e; flex: none;
    }
    .scs-title { font-size: 17px; font-weight: 700; color: #fff; letter-spacing: .01em; display: flex; align-items: center; gap: 8px; }
    .scs-title .logo { color: #66c0f4; font-size: 20px; }
    .scs-title .ver { font-size: 11px; font-weight: 400; color: #7d95a9; border: 1px solid #2a475e; border-radius: 8px; padding: 1px 6px; }
    .scs-header-right { display: flex; align-items: center; gap: 10px; }
    .scs-chip {
      padding: 3px 10px; border-radius: 10px; background: #2a475e; color: #b8d4e8;
      font-size: 12px; white-space: nowrap;
    }
    .scs-x {
      width: 30px; height: 30px; border: none; border-radius: 4px; background: transparent;
      color: #8f98a0; font-size: 24px; line-height: 1; cursor: pointer; padding: 0;
    }
    .scs-x:hover:not(:disabled) { color: #fff; background: rgba(255,255,255,.08); }
    .scs-x:disabled { opacity: .3; cursor: not-allowed; }

    .scs-toolbar {
      display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      padding: 10px 14px; background: #16202d; border-bottom: 1px solid #2a475e; flex: none;
    }
    .scs-search, .scs-select, .scs-modal input.copies {
      background: #0e1621; border: 1px solid #2a475e; color: #dfeaf3; border-radius: 4px;
      padding: 6px 8px; font-size: 13px; outline: none;
    }
    .scs-search { flex: 1 1 220px; min-width: 150px; }
    .scs-search:focus, .scs-select:focus, .scs-modal input.copies:focus { border-color: #66c0f4; }
    .scs-search:disabled, .scs-select:disabled { opacity: .55; }
    .scs-select option { background: #16202d; color: #dfeaf3; }

    .scs-btn {
      padding: 6px 11px; border-radius: 4px; border: 1px solid #1a2f42;
      background: linear-gradient(to bottom, #3d5e7c, #2a465f); color: #e6eef5;
      font-size: 13px; font-weight: 600; cursor: pointer; white-space: nowrap;
    }
    .scs-btn:hover:not(:disabled) { filter: brightness(1.12); }
    .scs-btn:disabled { opacity: .42; cursor: not-allowed; }
    .scs-btn.active { border-color: #66c0f4; color: #fff; box-shadow: 0 0 0 1px rgba(102, 192, 244, .35) inset; }

    .scs-settings {
      display: flex; align-items: center; gap: 14px; flex-wrap: wrap; flex: none;
      padding: 9px 14px; background: #132130; border-bottom: 1px solid #2a475e;
      font-size: 12.5px; color: #9fb4c7;
    }
    .scs-field { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
    .scs-field .scs-select { padding: 4px 6px; font-size: 12.5px; }
    .scs-check { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; color: #c6d4df; cursor: pointer; }
    .scs-check input { width: 14px; height: 14px; accent-color: #a4d007; cursor: pointer; }
    .scs-check input:disabled, .scs-field .scs-select:disabled { opacity: .5; cursor: not-allowed; }
    .scs-settings-hint { margin-left: auto; color: #5f7a90; font-size: 11.5px; white-space: nowrap; }
    .scs-btn.primary {
      background: linear-gradient(to bottom, #a4d007 5%, #536904 95%);
      border-color: #3d4e04; color: #fff; text-shadow: 1px 1px 0 rgba(0,0,0,.25);
    }
    .scs-btn.danger {
      background: linear-gradient(to bottom, #b84a3a, #7c2d22);
      border-color: #5a1f17; color: #fff;
    }

    .scs-status {
      padding: 8px 14px; min-height: 32px; flex: none;
      background: #14202c; border-bottom: 1px solid #223a52;
      color: #9fb4c7; font-size: 12.5px; line-height: 1.5;
    }
    .scs-status b { color: #dfeaf3; }
    .scs-status.err { color: #ff9c9c; }

    .progress {
      display: inline-block; vertical-align: middle; overflow: hidden;
      width: 180px; height: 8px; margin-left: 8px; border-radius: 4px;
      background: #0d1721; border: 1px solid #2a475e;
    }
    .progress > span {
      display: block; height: 100%; width: 0;
      background: linear-gradient(90deg, #66c0f4, #a4d007);
      transition: width .2s linear;
    }

    .scs-table-wrap { position: relative; flex: 1 1 auto; overflow: auto; background: #1b2838; }
    .scs-table-wrap::-webkit-scrollbar, .scs-log::-webkit-scrollbar { width: 10px; height: 10px; }
    .scs-table-wrap::-webkit-scrollbar-track, .scs-log::-webkit-scrollbar-track { background: #101a25; }
    .scs-table-wrap::-webkit-scrollbar-thumb, .scs-log::-webkit-scrollbar-thumb { background: #2a475e; border-radius: 5px; }

    .scs-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .scs-table thead th {
      position: sticky; top: 0; z-index: 2; background: #22344a; color: #8facc2;
      font-size: 11px; font-weight: 600; letter-spacing: .04em; text-transform: uppercase;
      padding: 8px 8px; text-align: left; white-space: nowrap; border-bottom: 1px solid #2a475e;
    }
    .scs-table td { padding: 7px 8px; border-bottom: 1px solid #23384d; vertical-align: middle; }
    .scs-table tbody tr:hover { background: rgba(102, 192, 244, .06); }
    .scs-table tbody tr.sel { background: rgba(164, 208, 7, .045); }
    .scs-table tbody tr.sel td:first-child { box-shadow: inset 3px 0 0 #a4d007; }
    .scs-table tbody tr.off { opacity: .66; }
    .scs-table tbody tr.active { background: rgba(102, 192, 244, .11); }

    .c-check { width: 28px; text-align: center; }
    .c-check input { width: 15px; height: 15px; accent-color: #a4d007; cursor: pointer; }
    .c-check input:disabled { cursor: not-allowed; opacity: .5; }

    .c-card { min-width: 230px; }
    .card-cell { display: flex; align-items: center; gap: 10px; }
    .card-icon { width: 48px; height: 24px; object-fit: cover; border-radius: 2px; background: #0e1621; flex: none; }
    .nm { color: #e9f0f6; font-weight: 600; font-size: 13px; line-height: 1.25; }
    .sub { color: #7d95a9; font-size: 11.5px; margin-top: 1px; line-height: 1.25; }
    .badge.foil {
      display: inline-block; margin-left: 4px; padding: 1px 5px; border-radius: 3px;
      background: linear-gradient(90deg, #f2c14e, #ffe08a); color: #3d2b00;
      font-size: 10px; font-weight: 700; vertical-align: 1px;
    }

    .c-qty { white-space: nowrap; }
    .avail { color: #c6d4df; font-size: 12px; margin-bottom: 2px; }
    .copies-wrap { display: inline-flex; align-items: center; gap: 4px; color: #7d95a9; font-size: 11.5px; }
    .scs-modal input.copies { width: 54px; padding: 2px 4px; text-align: center; font-size: 12.5px; }
    .scs-modal input.copies:disabled { opacity: .5; }

    .c-low { color: #9fb4c7; white-space: nowrap; }
    .c-our { color: #66c0f4; font-weight: 600; white-space: nowrap; }
    .c-our.wide { white-space: normal; font-weight: 400; }
    .c-get { color: #a4d007; font-weight: 600; white-space: nowrap; }
    .c-total { color: #e6eef5; font-weight: 600; white-space: nowrap; }
    .c-status { min-width: 105px; }

    .muted { color: #6f879a; }
    .warn-text { color: #e6b04a; }
    .err-text { color: #ff8e8e; }
    .ok-text { color: #a4d007; }

    .pill { display: inline-block; padding: 1px 6px; margin: 1px 2px 1px 0; border-radius: 8px; font-size: 11px; white-space: nowrap; }
    .pill.ok { background: rgba(164, 208, 7, .16); color: #b8e321; }
    .pill.wait { background: rgba(230, 176, 74, .16); color: #ffc766; }
    .pill.err { background: rgba(255, 110, 110, .14); color: #ff9b9b; }
    .pill.run { background: rgba(102, 192, 244, .15); color: #8ed0f5; }

    .scs-empty {
      position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
      padding: 24px; color: #7d95a9; font-size: 14px; text-align: center; pointer-events: none;
    }

    .scs-logwrap { flex: none; max-height: 130px; overflow: auto; background: #0b121b; border-top: 1px solid #2a475e; }
    .scs-log { padding: 6px 12px; font: 12px/1.45 Consolas, "Courier New", monospace; color: #9fb4c7; }
    .log-line.ok { color: #b3dd45; }
    .log-line.err { color: #ff9c9c; }
    .log-line.warn { color: #ffcf7d; }
    .log-line.info { color: #9fb4c7; }

    .scs-footer {
      display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
      padding: 10px 14px; background: #16202d; border-top: 1px solid #2a475e; flex: none;
    }
    .scs-footer-info { flex: 1 1 320px; min-width: 0; color: #c6d4df; font-size: 13px; }
    .scs-footer-info b { color: #fff; }
    .scs-footer-info .summary { line-height: 1.35; }
    .scs-footer-info .confirm .sub { margin-top: 3px; color: #9fb4c7; }
    .scs-footer-buttons { display: flex; align-items: center; gap: 8px; margin-left: auto; }
    .scs-footer-buttons .scs-btn { padding: 9px 14px; font-size: 13px; }
    .sell-progress .line { line-height: 1.35; }
    .sell-progress .progress { display: block; width: 100%; max-width: 420px; margin: 5px 0 0; height: 6px; }

    .scs-note {
      flex: none; padding: 6px 14px 8px; background: #16202d; color: #6f879a;
      font-size: 11.5px; border-top: 1px solid #1c2f42; line-height: 1.35;
    }
  `;

  const TEMPLATE = `
    <div class="scs-fab hidden" data-role="fab" title="Быстрая продажа карточек Steam">
      <span class="fab-ico">🃏</span><span>Продать карточки</span>
    </div>
    <div class="scs-overlay hidden" data-role="overlay">
      <div class="scs-modal" role="dialog" aria-modal="true" aria-label="Быстрая продажа карточек Steam">
        <header class="scs-header">
          <div class="scs-title"><span class="logo">♠</span> Быстрая продажа карточек Steam <span class="ver">v1.3.1</span></div>
          <div class="scs-header-right">
            <span class="scs-chip" data-role="walletChip">Steam</span>
            <button type="button" class="scs-x" data-role="close" title="Закрыть">×</button>
          </div>
        </header>
        <div class="scs-toolbar">
          <input type="search" class="scs-search" data-role="search" placeholder="Поиск по названию или игре…" autocomplete="off">
          <select class="scs-select" data-role="filter" title="Фильтр">
            <option value="all">Все карточки</option>
            <option value="dupes">Только дубликаты (2+)</option>
            <option value="foil">Только фойл</option>
          </select>
          <button type="button" class="scs-btn" data-role="refreshInventory" title="Перечитать инвентарь из Steam">↻ Список</button>
          <button type="button" class="scs-btn" data-role="refreshPrices" title="Заново загрузить минимальные цены">↻ Цены</button>
          <button type="button" class="scs-btn" data-role="toggleLog" title="Журнал действий">Журнал</button>
          <button type="button" class="scs-btn" data-role="toggleSettings" title="Настройки продажи">⚙ Настройки</button>
        </div>
        <div class="scs-settings hidden" data-role="settingsPanel">
          <label class="scs-field"><span>Цена</span><select class="scs-select" data-role="strategy" title="Стратегия цены"></select></label>
          <label class="scs-field"><span>Задержка между лотами</span>
            <select class="scs-select" data-role="delayMode" title="Задержка между запросами на продажу">
              <option value="safe">1.5–3 с (безопасно)</option>
              <option value="fast">0.8–1.5 с (быстрее, выше риск лимитов)</option>
            </select>
          </label>
          <label class="scs-check"><input type="checkbox" data-role="confirmBeforeSell"> Спрашивать подтверждение перед продажей</label>
          <label class="scs-check" title="Не даёт Chrome усыплять таймеры и замораживать вкладку, пока идёт продажа (тихий звук). Если выключить, продажа при свёрнутом окне может замедляться."><input type="checkbox" data-role="backgroundSelling"> Фоновая продажа (вкладку можно свернуть)</label>
          <span class="scs-settings-hint">Настройки сохраняются автоматически</span>
        </div>
        <div class="scs-status" data-role="status">Подключение к Steam…</div>
        <div class="scs-table-wrap">
          <table class="scs-table">
            <thead>
              <tr>
                <th class="c-check"><input type="checkbox" data-role="checkAll" title="Выбрать все видимые"></th>
                <th class="c-card">Карточка</th>
                <th class="c-qty">В наличии / продать</th>
                <th class="c-low">Мин. цена</th>
                <th class="c-our">Наша цена</th>
                <th class="c-get">Вы получите</th>
                <th class="c-total">Итого</th>
                <th class="c-status">Статус</th>
              </tr>
            </thead>
            <tbody data-role="tbody"></tbody>
          </table>
          <div class="scs-empty" data-role="empty">Открываю…</div>
        </div>
        <div class="scs-logwrap hidden" data-role="logwrap"><div class="scs-log" data-role="log"></div></div>
        <footer class="scs-footer">
          <div class="scs-footer-info" data-role="footerInfo"></div>
          <div class="scs-footer-buttons" data-role="footerButtons"></div>
        </footer>
        <div class="scs-note">
          «Наша цена» — сколько платит покупатель. «Вы получите» — после комиссий Steam (5% + 10%).
          Лоты с пометкой «ждёт подтверждения» нужно подтвердить в приложении Steam.
        </div>
      </div>
    </div>
  `;

  let els = null;

  function buildUi() {
    const host = document.createElement('div');
    host.id = 'steam-card-seller-host';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = '<style>' + CSS + '</style>' + TEMPLATE;

    const q = (role) => shadow.querySelector('[data-role="' + role + '"]');
    els = {
      shadow,
      fab: q('fab'),
      overlay: q('overlay'),
      close: q('close'),
      walletChip: q('walletChip'),
      search: q('search'),
      filter: q('filter'),
      strategy: q('strategy'),
      refreshInventory: q('refreshInventory'),
      refreshPrices: q('refreshPrices'),
      toggleLog: q('toggleLog'),
      toggleSettings: q('toggleSettings'),
      settingsPanel: q('settingsPanel'),
      delayMode: q('delayMode'),
      confirmBeforeSell: q('confirmBeforeSell'),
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

    // Кнопка «Продать карточки» показывается только на странице карточек Steam (753 / context 6).
    checkActiveContext();
    setInterval(checkActiveContext, 1000);
    window.addEventListener('hashchange', checkActiveContext);
    window.addEventListener('popstate', checkActiveContext);
    window.addEventListener('focus', checkActiveContext);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) checkActiveContext();
    });
    document.addEventListener(
      'click',
      (e) => {
        const t = e.target;
        if (t && t.closest && t.closest('a.games_list_tab, .games_list_tab')) setTimeout(checkActiveContext, 300);
      },
      true
    );
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildUi, { once: true });
  } else {
    buildUi();
  }
})();
