/*
 * Steam Card Seller — page bridge (runs in the page's MAIN world on steamcommunity.com).
 *
 * The content script lives in an isolated world and cannot read Steam page globals
 * (g_sessionID, g_rgWalletInfo) or send same-origin POSTs with them. This bridge
 * handles requests over window.postMessage and talks to Steam with the page's own
 * session cookies. It never stores or sends anything anywhere else.
 */
(function () {
  'use strict';
  if (window.__scsPageBridgeInstalled) return;
  window.__scsPageBridgeInstalled = true;

  const CONTENT_SOURCE = 'scs-content';
  const PAGE_SOURCE = 'scs-page';

  function parseJsonSafe(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function getSteamId() {
    try {
      if (window.UserYou && window.UserYou.strSteamId) return String(window.UserYou.strSteamId);
      if (window.g_ActiveInventory && window.g_ActiveInventory.m_steamid) return String(window.g_ActiveInventory.m_steamid);
    } catch (e) { /* ignore */ }
    const m = location.pathname.match(/\/profiles\/(\d{17})/);
    return m ? m[1] : null;
  }

  function getCurrencyInfo(code) {
    const data = window.g_rgCurrencyData || {};
    try {
      if (typeof window.GetCurrencyCode === 'function') {
        const key = window.GetCurrencyCode(code);
        if (key && data[key]) return data[key];
      }
    } catch (e) { /* ignore */ }
    for (const k of Object.keys(data)) {
      if (data[k] && Number(data[k].eCurrencyCode) === Number(code)) return data[k];
    }
    return null;
  }

  async function handle(type, payload) {
    switch (type) {
      case 'init': {
        const wallet = window.g_rgWalletInfo || null;
        const steamId = getSteamId();
        const ready = !!(wallet && wallet.success && wallet.wallet_currency && steamId);
        return {
          ready,
          loggedIn: ready,
          steamId,
          wallet: ready ? wallet : null,
          currency: ready ? getCurrencyInfo(parseInt(wallet.wallet_currency, 10)) : null,
          hasSession: typeof window.g_sessionID === 'string' && window.g_sessionID.length > 0
        };
      }

      case 'inventory': {
        const steamId = payload.steamId || getSteamId();
        if (!steamId) throw new Error('Не удалось определить SteamID — открой страницу инвентаря');

        const assets = [];
        const descMap = new Map();
        let total = 0;
        let start = null;

        for (let page = 0; page < 10; page++) {
          const qs =
            '?l=english&count=2000&preserve_bbcode=1&raw_asset_properties=1' +
            (start ? '&start_assetid=' + encodeURIComponent(start) : '');
          const url = '/inventory/' + encodeURIComponent(steamId) + '/753/6' + qs;
          const r = await fetch(url, { credentials: 'include' });
          const text = await r.text();
          const j = parseJsonSafe(text);
          if (!r.ok || !j || !j.success) {
            const msg = (j && (j.error || j.message)) || 'Steam вернул ошибку ' + r.status;
            throw new Error(msg);
          }
          total = Number(j.total_inventory_count) || total;
          for (const d of j.descriptions || []) {
            descMap.set(String(d.classid) + '_' + String(d.instanceid), d);
          }
          for (const a of j.assets || []) assets.push(a);
          if (j.more_items && j.last_assetid) start = String(j.last_assetid);
          else break;
        }

        return { assets, descriptions: Array.from(descMap.values()), total };
      }

      case 'activeContext': {
        let appid = null;
        let contextid = null;
        try {
          const inv = window.g_ActiveInventory;
          if (inv) {
            appid = Number(inv.m_appid);
            if (inv.m_contextid != null) contextid = String(inv.m_contextid);
          }
        } catch (e) { /* ignore */ }
        if (appid == null || !Number.isFinite(appid) || !contextid) {
          const m = String(location.hash || '').match(/^#(\d+)(?:_(\d+))?/);
          if (m) {
            appid = Number(m[1]);
            if (m[2] != null) contextid = m[2];
            else if (m[1] === '753') contextid = '6';
          }
        }
        let steamId = null;
        try {
          if (window.UserYou && window.UserYou.strSteamId) steamId = String(window.UserYou.strSteamId);
          else if (window.g_ActiveInventory && window.g_ActiveInventory.m_steamid) steamId = String(window.g_ActiveInventory.m_steamid);
        } catch (e) { /* ignore */ }
        if (!steamId) {
          const pm = location.pathname.match(/\/profiles\/(\d{17})/);
          if (pm) steamId = pm[1];
        }
        return { appid, contextid, steamId, hash: location.hash, path: location.pathname };
      }

      case 'priceOverview': {
        const name = String(payload.market_hash_name || '');
        if (!name) throw new Error('Не указано название предмета');
        const currency = payload.currency || 1;
        const url =
          '/market/priceoverview/?appid=753&currency=' +
          encodeURIComponent(currency) +
          '&market_hash_name=' +
          encodeURIComponent(name);
        const r = await fetch(url, { credentials: 'include' });
        const text = await r.text();
        return { ok: r.ok, status: r.status, data: parseJsonSafe(text) };
      }

      case 'fees': {
        const appid = payload.appid != null ? payload.appid : 753;
        const r = await fetch('/market/ajaxfeestructure/?appid=' + encodeURIComponent(appid), {
          credentials: 'include'
        });
        const text = await r.text();
        return { ok: r.ok, status: r.status, data: parseJsonSafe(text) };
      }

      case 'sellItem': {
        if (typeof window.g_sessionID !== 'string' || !window.g_sessionID) {
          throw new Error('Нет активной сессии Steam — обнови страницу');
        }
        const params = new URLSearchParams({
          sessionid: window.g_sessionID,
          appid: String(payload.appid != null ? payload.appid : 753),
          contextid: String(payload.contextid != null ? payload.contextid : '6'),
          assetid: String(payload.assetid),
          amount: String(payload.amount != null ? payload.amount : 1),
          price: String(payload.price)
        });
        const r = await fetch('/market/sellitem/', {
          method: 'POST',
          body: params,
          credentials: 'include'
        });
        const text = await r.text();
        return { ok: r.ok, status: r.status, data: parseJsonSafe(text), text: text.slice(0, 500) };
      }

      case 'marketListings': {
        // New Steam Community Market query action: GET /market/actions?q=QueryMyListings&qp=[...]
        const category = payload.category || 'active';
        const start = Number(payload.start) || 0;
        const count = Number(payload.count) || 50;
        const qp = encodeURIComponent(JSON.stringify([start, count, { category, bGetAllData: true }]));
        const r = await fetch('/market/actions?q=QueryMyListings&qp=' + qp, {
          headers: { 'x-valve-request-type': 'queryAction' },
          credentials: 'include',
          redirect: 'manual'
        });
        if (r.type === 'opaqueredirect') return { ok: false, status: 0, login: true, data: null };
        const text = await r.text();
        let j = null;
        try { j = JSON.parse(text); } catch (e) { /* not JSON */ }
        let data = null;
        if (j && typeof j === 'object') {
          if ('data' in j) data = j.data;
          else if (typeof j.success === 'number') data = { eResult: j.success, message: j.message || null, rgItems: [], cTotal: 0 };
          else data = j;
        }
        return { ok: r.ok, status: r.status, login: false, data: data || null, text: data ? null : text.slice(0, 300) };
      }

      case 'cancelMarketListing': {
        // New Steam Community Market mutation action: POST /market/actions { m: 'CancelSellListing', mp: [listingid] }
        const listingId = payload.listingid != null ? String(payload.listingid) : '';
        if (!listingId) throw new Error('Не указан id лота');
        const r = await fetch('/market/actions', {
          method: 'POST',
          credentials: 'include',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'x-valve-request-type': 'mutationAction'
          },
          body: JSON.stringify({ m: 'CancelSellListing', mp: [listingId] })
        });
        if (r.type === 'opaqueredirect') return { ok: false, status: 0, login: true, data: null };
        const text = await r.text();
        let j = null;
        try { j = JSON.parse(text); } catch (e) { /* not JSON */ }
        let data = null;
        let message = null;
        if (j && typeof j === 'object') {
          if ('data' in j) data = j.data;
          else if (typeof j.success === 'number') {
            data = j.success;
            message = j.message || null;
          }
        }
        return {
          ok: r.ok,
          status: r.status,
          login: false,
          data,
          message,
          text: j ? null : text.slice(0, 300)
        };
      }

      default:
        throw new Error('Неизвестное действие: ' + type);
    }
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const d = event.data;
    if (!d || typeof d !== 'object' || d.source !== CONTENT_SOURCE) return;
    if (d.type === 'response') return;
    const id = d.id;
    const reply = (msg) => window.postMessage(Object.assign({ source: PAGE_SOURCE, type: 'response', id }, msg), '*');

    Promise.resolve()
      .then(() => handle(d.type, d.payload || {}))
      .then((result) => reply({ ok: true, result }))
      .catch((err) => reply({ ok: false, error: err && err.message ? err.message : String(err) }));
  });
})();
