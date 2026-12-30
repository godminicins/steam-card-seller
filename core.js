/*
 * Steam Card Seller — pure logic shared by the content script and tests.
 * No chrome.* or DOM APIs here: everything in this file is deterministic math/data.
 */
(function (root) {
  'use strict';

  const EPS = 1e-5;

  function toInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
  }

  function toFloat(value, fallback) {
    const n = parseFloat(value);
    return Number.isFinite(n) ? n : fallback;
  }

  /** Wallet info (g_rgWalletInfo) -> compact normalized object. */
  function normalizeWallet(raw) {
    const w = raw || {};
    return {
      currency: toInt(w.wallet_currency, 1),
      minimum: toInt(w.wallet_market_minimum, 1),
      increment: toInt(w.wallet_currency_increment, 1),
      feePercent: toFloat(w.wallet_fee_percent, 0.05),
      feeMinimum: toInt(w.wallet_fee_minimum, 1),
      pubPercentDefault: toFloat(w.wallet_publisher_fee_percent_default, 0.1),
      maxBalance: toInt(w.wallet_trade_max_balance, 0)
    };
  }

  /** Fallback fee structure built from wallet defaults (Steam 5% + publisher 10%). */
  function defaultFees(wallet) {
    const w = wallet || normalizeWallet({});
    return {
      steam_fee: { fee_rate: w.feePercent, fee_cap: 0 },
      publisher_fee: { fee_rate: w.pubPercentDefault, fee_cap: 0 }
    };
  }

  /**
   * /market/ajaxfeestructure/ response -> normalized fees.
   * Steam returns publisher_fee: null for many games; in that case the default
   * publisher fee from wallet info is used (this is what the Steam dialog does).
   */
  function normalizeFees(feeStructure, wallet) {
    const w = wallet || normalizeWallet({});
    let steamRate = w.feePercent;
    let steamCap = 0;
    let pubRate = w.pubPercentDefault;
    let pubCap = 0;

    if (feeStructure && feeStructure.steam_fee) {
      const r = parseFloat(feeStructure.steam_fee.fee_rate);
      if (Number.isFinite(r)) steamRate = r;
      steamCap = toInt(feeStructure.steam_fee.fee_cap, 0);
    }
    if (feeStructure && feeStructure.publisher_fee) {
      const r = parseFloat(feeStructure.publisher_fee.fee_rate);
      if (Number.isFinite(r)) pubRate = r;
      pubCap = toInt(feeStructure.publisher_fee.fee_cap, 0);
    }
    return {
      steam_fee: { fee_rate: steamRate, fee_cap: steamCap },
      publisher_fee: { fee_rate: pubRate, fee_cap: pubCap }
    };
  }

  /** Parse a Steam-formatted price string ("2.000₫", "$1.23", "1,23€") into 1/100 currency units. */
  function parsePrice(text, currency) {
    if (text == null) return null;
    if (typeof text === 'number') return Number.isFinite(text) ? Math.round(text * 100) : null;
    const cur = currency || {};
    let s = String(text).trim();
    if (!s) return null;

    const symbol = cur.strSymbol || '';
    if (symbol) s = s.split(symbol).join('');

    const thousands = cur.strThousandsSeparator || '';
    if (thousands) s = s.split(thousands).join('');

    s = s.replace(/[\s\u00A0\u202F]/g, '');

    const dec = cur.strDecimalSymbol || '.';
    if (dec !== '.') {
      s = s.split(dec).join('.');
    }

    s = s.replace(/[^0-9.]/g, '');
    if (!s) return null;

    const firstDot = s.indexOf('.');
    if (firstDot !== -1 && s.indexOf('.', firstDot + 1) !== -1) {
      const parts = s.split('.');
      const last = parts.pop();
      s = parts.join('') + '.' + last;
    }

    const n = parseFloat(s);
    if (!Number.isFinite(n)) return null;
    return Math.round(n * 100);
  }

  /** Format 1/100 currency units the way Steam shows them ("2.000₫", "$2.00"). */
  function formatMoney(cents, currency) {
    if (cents == null || !Number.isFinite(Number(cents))) return '—';
    const cur = currency || {};
    const value = Number(cents);
    const whole = !!cur.bWholeUnitsOnly;
    const sign = value < 0 ? '-' : '';
    const abs = Math.abs(value);
    const dec = cur.strDecimalSymbol || '.';
    const thousands = cur.strThousandsSeparator || ' ';

    let intPart;
    let fracPart = '';
    if (whole) {
      intPart = String(Math.round(abs / 100));
    } else {
      const fixed = (abs / 100).toFixed(2);
      const parts = fixed.split('.');
      intPart = parts[0];
      fracPart = parts[1] || '00';
    }

    let grouped = '';
    for (let i = 0; i < intPart.length; i++) {
      if (i > 0 && (intPart.length - i) % 3 === 0) grouped += thousands;
      grouped += intPart[i];
    }

    const number = sign + grouped + (whole ? '' : dec + fracPart);
    const sym = cur.strSymbol || '';
    const sep = cur.strSymbolAndNumberSeparator == null ? '' : cur.strSymbolAndNumberSeparator;
    return cur.bSymbolIsPrefix ? sym + sep + number : number + sep + sym;
  }

  // ---- Fee math (ported from Steam's own market sell dialog) ----------------

  function marketParams(wallet) {
    return {
      floor: Math.max(1, wallet && wallet.minimum ? wallet.minimum : 1),
      inc: Math.max(1, wallet && wallet.increment ? wallet.increment : 1)
    };
  }

  /** Round price to a valid listing step. roundUp=true -> ceil, otherwise round-half-up. */
  function roundToStep(price, inc, roundUp) {
    let r = price;
    if (inc > 1) {
      const q = price / inc;
      const sign = q < 0 ? -1 : 1;
      const abs = Math.abs(q);
      r = sign * (roundUp ? Math.ceil(abs) : Math.floor(abs + 0.5)) * inc;
    }
    return Math.max(r, inc);
  }

  /** Clamp to floor and round to a valid step. */
  function toValidPrice(price, floor, inc, roundUp) {
    if (price <= floor) return floor;
    return roundToStep(price, inc, roundUp);
  }

  function feeFor(base, fee, floor, inc) {
    const rate = fee && Number.isFinite(fee.fee_rate) ? fee.fee_rate : 0;
    if (rate <= EPS) return { fee: 0, capped: false };
    let amount = toValidPrice(Math.trunc(base * rate), floor, inc, false);
    const cap = fee && fee.fee_cap ? toInt(fee.fee_cap, 0) : 0;
    if (cap > 0 && amount >= cap) return { fee: cap, capped: true };
    return { fee: amount, capped: false };
  }

  /** Base (seller receives, rounded up to a valid step) + Steam fee + publisher fee = buyer pays. */
  function computeTotal(base, fees, wallet) {
    const { floor, inc } = marketParams(wallet);
    if (base === 0) {
      return { basePrice: 0, steamFee: 0, pubFee: 0, total: 0, steamCapped: false, pubCapped: false };
    }
    const b = toValidPrice(base, floor, inc, true);
    const pub = feeFor(b, fees && fees.publisher_fee, floor, inc);
    const steam = feeFor(b, fees && fees.steam_fee, floor, inc);
    return {
      basePrice: b,
      steamFee: steam.fee,
      pubFee: pub.fee,
      total: b + steam.fee + pub.fee,
      steamCapped: steam.capped,
      pubCapped: pub.capped
    };
  }

  /** Buyer pays total -> seller base price. Port of Steam's inverse fee calculation. */
  function sellerBaseFromTotal(total, fees, wallet) {
    const { floor, inc } = marketParams(wallet);
    const pubRate = fees && fees.publisher_fee && Number.isFinite(fees.publisher_fee.fee_rate) ? fees.publisher_fee.fee_rate : 0;
    const steamRate = fees && fees.steam_fee && Number.isFinite(fees.steam_fee.fee_rate) ? fees.steam_fee.fee_rate : 0;
    const maxBase = total - 2 * floor;
    const guess = (t, n) => Math.min(Math.trunc((total - n) / (1 + t)), maxBase);

    let res = computeTotal(guess(pubRate + steamRate, 0), fees, wallet);

    if (res.steamCapped !== res.pubCapped) {
      if (res.pubCapped) res = computeTotal(guess(steamRate, res.pubFee), fees, wallet);
      else if (res.steamCapped) res = computeTotal(guess(pubRate, res.steamFee), fees, wallet);
    }
    if (res.pubCapped && res.steamCapped) {
      res = computeTotal(total - (res.steamFee + res.pubFee), fees, wallet);
    }

    for (let i = 0; i < 3 && res.total !== total; i++) {
      if (res.total < total) {
        res = computeTotal(res.basePrice + inc, fees, wallet);
      } else {
        res = computeTotal(res.basePrice - inc, fees, wallet);
        break;
      }
    }

    if (res.basePrice < floor) return computeTotal(floor, fees, wallet);
    return res;
  }

  /**
   * Pricing for one card group.
   * strategy: 'below' (undercut the current lowest by one price step) or 'match' (same as lowest).
   * Returns null if there is no lowest price.
   */
  function calcPricing(options) {
    const opts = options || {};
    const lowestCents = opts.lowestCents;
    const wallet = opts.wallet;
    const fees = opts.fees || defaultFees(wallet);
    const strategy = opts.strategy === 'match' ? 'match' : 'below';

    if (lowestCents == null || !Number.isFinite(lowestCents) || lowestCents <= 0) return null;
    const { floor, inc } = marketParams(wallet);
    const atFloor = computeTotal(floor, fees, wallet);
    const minTotal = atFloor.total;

    if (strategy === 'match') {
      const res = sellerBaseFromTotal(lowestCents, fees, wallet);
      const buyerPays = res.total;
      return {
        valid: buyerPays === lowestCents,
        reason: buyerPays === lowestCents ? null : 'rounding',
        strategy,
        lowestCents,
        targetTotal: lowestCents,
        basePrice: res.basePrice,
        buyerPays,
        youReceive: res.basePrice,
        steamFee: res.steamFee,
        pubFee: res.pubFee,
        minTotal
      };
    }

    const undercut = Math.max(1, inc);
    const targetTotal = lowestCents - undercut;
    if (targetTotal < minTotal) {
      return {
        valid: false,
        reason: 'min_price',
        strategy,
        lowestCents,
        targetTotal,
        basePrice: atFloor.basePrice,
        buyerPays: minTotal,
        youReceive: atFloor.basePrice,
        steamFee: atFloor.steamFee,
        pubFee: atFloor.pubFee,
        minTotal
      };
    }

    const res = sellerBaseFromTotal(targetTotal, fees, wallet);
    const valid = res.basePrice >= floor && res.total < lowestCents;
    return {
      valid,
      reason: valid ? null : 'min_price',
      strategy,
      lowestCents,
      targetTotal,
      basePrice: res.basePrice,
      buyerPays: res.total,
      youReceive: res.basePrice,
      steamFee: res.steamFee,
      pubFee: res.pubFee,
      minTotal
    };
  }

  // ---- Inventory grouping ----------------------------------------------------

  /**
   * Group Steam inventory assets (appid 753, context 6) by market_hash_name.
   * Only Trading Cards are returned; everything else is counted in `skipped`.
   */
  function groupInventory(assets, descriptions) {
    const descMap = new Map();
    for (const d of descriptions || []) {
      if (!d) continue;
      descMap.set(String(d.classid) + '_' + String(d.instanceid), d);
    }

    const groups = new Map();
    let skipped = 0;

    for (const a of assets || []) {
      if (!a) continue;
      const d = descMap.get(String(a.classid) + '_' + String(a.instanceid));
      if (!d) {
        skipped++;
        continue;
      }
      const tags = Array.isArray(d.tags) ? d.tags : [];
      const isTradingCard =
        /trading card/i.test(d.type || '') ||
        tags.some((t) => t && t.category === 'item_class' && /trading card|trading_card/i.test(String(t.internal_name || '')));
      if (!isTradingCard) {
        skipped++;
        continue;
      }

      const key = d.market_hash_name || d.market_name || d.name;
      const assetId = String(a.assetid);
      let g = groups.get(key);
      if (!g) {
        const gameTag = tags.find((t) => t && t.category === 'Game');
        const borderTag = tags.find((t) => t && t.category === 'cardborder');
        const rarityTag = tags.find((t) => t && t.category === 'droprate');
        const icon = d.icon_url ? 'https://community.fastly.steamstatic.com/economy/image/' + d.icon_url + '/64fx32f' : '';
        const foil =
          /foil/i.test(String(d.type || '')) ||
          /foil/i.test(String(d.name || '')) ||
          (borderTag && /foil/i.test(String(borderTag.internal_name || '') + ' ' + String(borderTag.localized_tag_name || '')));
        g = {
          key,
          name: d.market_name || d.name || key,
          marketHashName: d.market_hash_name || key,
          type: d.type || '',
          game: gameTag ? gameTag.localized_tag_name || '' : '',
          rarity: rarityTag ? rarityTag.localized_tag_name || '' : '',
          foil: !!foil,
          icon,
          marketable: d.marketable === 1,
          tradable: d.tradable === 1,
          feeApp: d.market_fee_app != null ? Number(d.market_fee_app) : 753,
          assetIds: [assetId],
          count: 1
        };
        groups.set(key, g);
      } else {
        g.assetIds.push(assetId);
        g.count++;
      }
    }

    return { groups: Array.from(groups.values()), skipped };
  }

  // ---- Steam Community Market "my listings" ----------------------------------

  // ECurrencyCode by Steam currency id (new market returns currencyid = 2000 + ECurrencyCode).
  const CURRENCY_ISO = {
    1: 'USD', 2: 'GBP', 3: 'EUR', 4: 'CHF', 5: 'RUB', 6: 'PLN', 7: 'BRL', 8: 'JPY',
    9: 'NOK', 10: 'IDR', 11: 'MYR', 12: 'PHP', 13: 'SGD', 14: 'THB', 15: 'VND',
    16: 'KRW', 17: 'TRY', 18: 'UAH', 19: 'MXN', 20: 'CAD', 21: 'AUD', 22: 'NZD',
    23: 'CNY', 24: 'INR', 25: 'CLP', 26: 'PEN', 27: 'COP', 28: 'ZAR', 29: 'HKD',
    30: 'TWD', 31: 'SAR', 32: 'AED', 33: 'SEK', 34: 'ARS', 35: 'ILS', 36: 'BYN',
    37: 'KZT', 38: 'KWD', 39: 'QAR', 40: 'CRC', 41: 'UYU', 42: 'RON', 43: 'BGN',
    44: 'ISK', 45: 'HRK', 46: 'HUF', 47: 'CZK', 48: 'DKK'
  };

  function marketCurrencyCode(currencyId) {
    const id = parseInt(currencyId, 10);
    return Number.isFinite(id) ? id - 2000 : null;
  }

  function currencyIso(code) {
    return CURRENCY_ISO[code] || null;
  }

  /** Format a market listing price (stored in 1/100 currency units) for the UI. */
  function formatMarketPrice(cents, currencyCode) {
    const n = Number(cents);
    if (!Number.isFinite(n)) return '—';
    const iso = currencyIso(currencyCode);
    const value = n / 100;
    if (iso) {
      try {
        return new Intl.NumberFormat('ru-RU', {
          style: 'currency',
          currency: iso,
          minimumFractionDigits: 2,
          maximumFractionDigits: 2
        }).format(value);
      } catch (e) { /* fall through */ }
    }
    return value.toFixed(2).replace('.', ',') + ' ' + (iso || (currencyCode != null ? 'C' + currencyCode : ''));
  }

  /** Parse a price typed by the user ("0,05", "0.05", "1") into 1/100 currency units. */
  function parseUserPriceToCents(text) {
    const s = String(text == null ? '' : text)
      .trim()
      .replace(/[\s\u00A0\u202F]/g, '')
      .replace(',', '.');
    if (!s) return null;
    if (!/^\d+(?:\.\d{1,2})?$/.test(s)) return null;
    const n = parseFloat(s);
    return Number.isFinite(n) ? Math.round(n * 100) : null;
  }

  /**
   * Normalize one item from POST/GET /market/actions QueryMyListings
   * ({ listing, description }) into a flat listing object for the UI.
   */
  function normalizeMarketListing(item) {
    if (!item || typeof item !== 'object') return null;
    const l = item.listing || {};
    const d = item.description || {};
    if (l.listingid == null) return null;

    const pickInt = function () {
      for (let i = 0; i < arguments.length; i++) {
        const v = arguments[i];
        if (v != null && v !== '') {
          const n = parseInt(v, 10);
          if (Number.isFinite(n)) return n;
        }
      }
      return 0;
    };

    const sellerCents = pickInt(l.original_price_per_unit, l.converted_price_per_unit, l.price, l.converted_price, l.original_price);
    const steamFee = pickInt(l.steam_fee_per_unit, l.converted_steam_fee_per_unit, l.steam_fee, l.converted_steam_fee);
    const pubFee = pickInt(l.publisher_fee_per_unit, l.converted_publisher_fee_per_unit, l.publisher_fee, l.converted_publisher_fee);
    const currencyId = l.currencyid != null ? l.currencyid : l.converted_currencyid;
    const tags = Array.isArray(d.tags) ? d.tags : [];
    const gameTag = tags.find(function (t) { return t && t.category === 'Game'; });
    const appid = d.appid != null ? Number(d.appid) : (l.asset && l.asset.appid != null ? Number(l.asset.appid) : null);

    return {
      id: String(l.listingid),
      appid,
      name: d.market_name || d.name || d.market_hash_name || 'Без названия',
      marketHashName: d.market_hash_name || d.market_name || '',
      type: d.type || (gameTag ? gameTag.localized_tag_name || '' : ''),
      game: gameTag ? gameTag.localized_tag_name || '' : '',
      icon: d.icon_url ? 'https://community.fastly.steamstatic.com/economy/image/' + d.icon_url + '/64fx32f' : '',
      sellerCents,
      steamFee,
      pubFee,
      buyerCents: sellerCents + steamFee + pubFee,
      currencyId: currencyId != null ? String(currencyId) : '',
      currencyCode: marketCurrencyCode(currencyId),
      timeCreated: pickInt(l.time_created),
      quantity: Math.max(1, pickInt(l.asset && l.asset.amount, l.amount, 1) || 1)
    };
  }

  const SCS = {
    normalizeWallet,
    defaultFees,
    normalizeFees,
    parsePrice,
    formatMoney,
    computeTotal,
    sellerBaseFromTotal,
    calcPricing,
    groupInventory,
    marketCurrencyCode,
    currencyIso,
    formatMarketPrice,
    parseUserPriceToCents,
    normalizeMarketListing
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = SCS;
  root.SCS = SCS;
})(typeof globalThis !== 'undefined' ? globalThis : this);
