// Data layer: providers (Twelve Data, Binance, CSV, demo), IndexedDB cache, live streaming.
// Bars are {time (unix seconds, exchange-local wall clock written as UTC), open, high, low, close, volume}.

import { parseCSV } from './csv.js';
import DEMO from './demo-data.js';

export const INTERVALS = [
  { id: '1m', label: '1m', sec: 60 }, { id: '5m', label: '5m', sec: 300 }, { id: '15m', label: '15m', sec: 900 },
  { id: '30m', label: '30m', sec: 1800 }, { id: '1h', label: '1H', sec: 3600 }, { id: '2h', label: '2H', sec: 7200 },
  { id: '4h', label: '4H', sec: 14400 }, { id: '1d', label: '1D', sec: 86400 }, { id: '1w', label: '1W', sec: 604800 },
  { id: '1M', label: '1M', sec: 2592000 },
];
export const ivSec = (iv) => (INTERVALS.find((i) => i.id === iv) || INTERVALS[7]).sec;

export class NetworkBlocked extends Error {}

async function getJSON(url) {
  let r;
  try { r = await fetch(url); } catch (e) { throw new NetworkBlocked('Could not reach the data service.'); }
  if (r.status === 429) throw new Error('Rate limit reached. Wait a minute and try again.');
  let j; try { j = await r.json(); } catch (e) { throw new Error('Unexpected response (' + r.status + ').'); }
  return j;
}

const utcFromString = (s) => {
  const m = s.match(/^(\d{4})-(\d\d)-(\d\d)(?: (\d\d):(\d\d)(?::(\d\d))?)?/);
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) / 1000;
};
const fmtDate = (t) => new Date(t * 1000).toISOString().slice(0, 19).replace('T', ' ');

// ------------------------------------------------------------------ providers
const twelve = {
  id: 'td', label: 'Stocks · Twelve Data', needsKey: true, intervals: ['1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w', '1M'],
  map: { '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1h', '2h': '2h', '4h': '4h', '1d': '1day', '1w': '1week', '1M': '1month' },
  url(sym, iv, key, end) {
    const [symbol, venue] = sym.split(':');
    const vp = !venue ? '' : /^X[A-Z]{3}$/.test(venue) ? '&mic_code=' + venue : '&exchange=' + encodeURIComponent(venue);
    return 'https://api.twelvedata.com/time_series?symbol=' + encodeURIComponent(symbol) + vp +
      '&interval=' + this.map[iv] + '&outputsize=5000&apikey=' + encodeURIComponent(key) + (end ? '&end_date=' + encodeURIComponent(fmtDate(end)) : '');
  },
  async load(sym, iv, { key, before } = {}) {
    if (!key) throw new Error('Add your free Twelve Data API key in Settings first.');
    const d = await getJSON(this.url(sym, iv, key, before ? before - 1 : 0));
    if (d.status !== 'ok') {
      if (before && /No data/i.test(d.message || '')) return { bars: [], meta: {} };
      throw new Error('Twelve Data: ' + (d.message || 'error'));
    }
    const bars = d.values.map((v) => ({ time: utcFromString(v.datetime), open: +v.open, high: +v.high, low: +v.low, close: +v.close, volume: +(v.volume || 0) })).reverse();
    return { bars, meta: { currency: d.meta?.currency || '', exchange: d.meta?.exchange || '', name: d.meta?.symbol || sym } };
  },
  async search(q, key) {
    const d = await getJSON('https://api.twelvedata.com/symbol_search?outputsize=20&symbol=' + encodeURIComponent(q) + (key ? '&apikey=' + encodeURIComponent(key) : ''));
    const US = /^(XNYS|XNAS|XNGS|XNCM|XNMS|ARCX|BATS|XASE|IEXG)$/;
    const seen = new Set();
    return (d.data || []).filter((x) => x.instrument_type !== 'Digital Currency')
      .map((x) => ({ src: 'td', sym: x.symbol + (x.mic_code && !US.test(x.mic_code) ? ':' + x.mic_code : ''), name: x.instrument_name, ex: x.exchange, type: x.instrument_type, ccy: x.currency }))
      .filter((x) => !seen.has(x.sym) && seen.add(x.sym));
  },
};

const BN = 'https://data-api.binance.vision/api/v3/';
const binance = {
  id: 'bn', label: 'Crypto · Binance', needsKey: false, live: true, intervals: ['1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w', '1M'],
  norm(sym) { let s = sym.replace(/[\/\-_ :]/g, '').toUpperCase(); if (!/(USDT|USDC|FDUSD|EUR|BTC|ETH|BNB|TRY|BRL|JPY)$/.test(s)) s += 'USDT'; return s; },
  async load(sym, iv, { before } = {}) {
    const s = this.norm(sym);
    const d = await getJSON(BN + 'klines?symbol=' + s + '&interval=' + iv + '&limit=1000' + (before ? '&endTime=' + (before * 1000 - 1) : ''));
    if (!Array.isArray(d)) throw new Error('Binance: ' + (d.msg || 'unknown symbol ' + s));
    const q = s.match(/(USDT|USDC|FDUSD|EUR|BTC|ETH|BNB|TRY|BRL|JPY)$/)[1];
    return { bars: d.map((k) => ({ time: k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] })), meta: { currency: /USD/.test(q) ? 'USD' : q, exchange: 'Binance', name: s }, sym: s };
  },
  _list: null,
  async search(q) {
    if (!this._list) this._list = (await getJSON(BN + 'ticker/price')).map((x) => x.symbol);
    const Q = q.toUpperCase().replace(/[\/\- ]/g, ''), QUOTES = ['USDT', 'USDC', 'EUR', 'BTC', 'FDUSD', 'ETH', 'BNB'];
    const rank = (s) => (s.startsWith(Q) ? 0 : 100) + (QUOTES.some((q) => s === Q + q) ? 0 : 50) + Math.max(0, QUOTES.findIndex((q) => s.endsWith(q))) * 2 + s.length / 100;
    return this._list.filter((s) => s.includes(Q)).sort((a, b) => rank(a) - rank(b)).slice(0, 20)
      .map((s) => { const q = QUOTES.find((x) => s.endsWith(x)) || ''; return { src: 'bn', sym: s, name: q ? s.slice(0, -q.length) + ' / ' + q : '', ex: 'Binance', type: 'Crypto' }; });
  },
  stream(sym, iv, onBar) {
    let ws, closed = false, retry = 0;
    const open = () => {
      ws = new WebSocket('wss://data-stream.binance.vision/ws/' + this.norm(sym).toLowerCase() + '@kline_' + iv);
      ws.onmessage = (e) => { retry = 0; const k = JSON.parse(e.data).k; if (k) onBar({ time: k.t / 1000, open: +k.o, high: +k.h, low: +k.l, close: +k.c, volume: +k.v }); };
      ws.onclose = () => { if (!closed && retry < 8) setTimeout(open, 1000 * 2 ** retry++); };
    };
    try { open(); } catch (e) { return () => {}; }
    return () => { closed = true; try { ws.close(); } catch (e) {} };
  },
  async tickers(syms) {
    if (!syms.length) return {};
    const d = await getJSON(BN + 'ticker/24hr?symbols=' + encodeURIComponent(JSON.stringify(syms)) + '&type=MINI');
    const o = {}; if (Array.isArray(d)) for (const x of d) o[x.symbol] = { last: +x.lastPrice, chg: (x.lastPrice / x.openPrice - 1) * 100 };
    return o;
  },
};

const demo = {
  id: 'demo', label: 'Demo (offline)', needsKey: false, intervals: ['1d', '1w'],
  async load(sym, iv) {
    let bars = DEMO.map((r) => ({ time: utcFromString(r[0]), open: r[1], high: r[2], low: r[3], close: r[4], volume: r[5] }));
    if (iv === '1w') bars = resample(bars, 604800);
    return { bars, meta: { currency: 'USD', exchange: 'Demo snapshot', name: 'AAPL' }, sym: 'AAPL' };
  },
};

const csv = {
  id: 'csv', label: 'CSV import', needsKey: false, intervals: [],
  datasets: {},
  async load(sym) { const b = this.datasets[sym] || (await cacheGet('csv:' + sym))?.bars; if (!b) throw new Error('Import the CSV again.'); return { bars: b, meta: { name: sym } }; },
  async add(name, text) { const bars = parseCSV(text); this.datasets[name] = bars; await cachePut('csv:' + name, { bars, ts: Date.now() }); return bars; },
};

export const PROVIDERS = { td: twelve, bn: binance, demo, csv };

/** Aggregate bars into larger buckets (weekly resample anchored on Monday). */
export function resample(bars, sec) {
  const out = []; let cur = null, key = null;
  for (const b of bars) {
    const k = sec === 604800 ? Math.floor((b.time / 86400 + 3) / 7) : Math.floor(b.time / sec);
    if (k !== key) { if (cur) out.push(cur); key = k; cur = { ...b }; }
    else { cur.high = Math.max(cur.high, b.high); cur.low = Math.min(cur.low, b.low); cur.close = b.close; cur.volume += b.volume; }
  }
  if (cur) out.push(cur);
  return out;
}

// ------------------------------------------------------------------ IndexedDB cache
let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((res) => {
    try {
      const r = indexedDB.open('notenoughcharts', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result); r.onerror = () => res(null);
    } catch (e) { res(null); }
  });
  return dbp;
}
export async function cacheGet(k) {
  const d = await db(); if (!d) return null;
  return new Promise((res) => { try { const r = d.transaction('kv').objectStore('kv').get(k); r.onsuccess = () => res(r.result || null); r.onerror = () => res(null); } catch (e) { res(null); } });
}
export async function cachePut(k, v) {
  const d = await db(); if (!d) return;
  try { d.transaction('kv', 'readwrite').objectStore('kv').put(v, k); } catch (e) {}
}

const pack = (bars) => { const n = bars.length, a = new Float64Array(n * 6); bars.forEach((b, i) => { a.set([b.time, b.open, b.high, b.low, b.close, b.volume], i * 6); }); return a; };
const unpack = (a) => { const out = []; for (let i = 0; i < a.length; i += 6) out.push({ time: a[i], open: a[i + 1], high: a[i + 2], low: a[i + 3], close: a[i + 4], volume: a[i + 5] }); return out; };

/**
 * Stale-while-revalidate load. Calls onData once with cached bars (if any, instantly)
 * and again with fresh bars. Returns the final result.
 */
export async function loadSeries(src, sym, iv, { key, onData, maxAgeMs } = {}) {
  const p = PROVIDERS[src]; const ck = `bars:${src}:${sym}:${iv}`;
  if (src === 'csv' || src === 'demo') { const r = await p.load(sym, iv, { key }); onData?.(r, false); return r; }
  const cached = await cacheGet(ck);
  if (cached) {
    onData?.({ bars: unpack(cached.bars), meta: cached.meta, sym: cached.sym || sym }, true);
    if (Date.now() - cached.ts < (maxAgeMs ?? 15000)) return null;
  }
  const r = await p.load(sym, iv, { key });
  cachePut(ck, { bars: pack(r.bars.slice(-5000)), meta: r.meta, sym: r.sym || sym, ts: Date.now() });
  onData?.(r, false);
  return r;
}
export function saveSeries(src, sym, iv, bars, meta) {
  if (src === 'csv' || src === 'demo') return;
  cachePut(`bars:${src}:${sym}:${iv}`, { bars: pack(bars.slice(-5000)), meta, sym, ts: Date.now() });
}
export async function lastFromCache(src, sym, iv) {
  const c = await cacheGet(`bars:${src}:${sym}:${iv}`); if (!c || c.bars.length < 12) return null;
  const a = c.bars, n = a.length; return { last: a[n - 2], chg: (a[n - 2] / a[n - 8] - 1) * 100 };
}
