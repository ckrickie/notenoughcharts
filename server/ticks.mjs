// Tick-level US stock history from Alpaca (free Basic plan: full SIP trades + quotes, everything older than 15 min).
// Point-in-time rules baked in:
//   • prices are RAW (adjustment=raw): no split/dividend adjustments that were only known later
//   • quote sizes before 2025-11-03 come in round lots and are converted to shares
//   • session times use New York time with the DST rules of that date
// Data is cached on disk (gzip) so a replay of the same window never hits the API twice.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const DATA = 'https://data.alpaca.markets';
// trade conditions that are not regular last-sale prints (average price, out of sequence, derivatively priced, official open/close marks…)
export const NON_LAST_SALE = new Set(['W', 'Z', '4', '7', '9', 'P', 'C', 'N', 'R', 'H', 'M', 'Q', 'V', 'B', 'G']);
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

/** RFC-3339 with nanoseconds → epoch milliseconds with sub-ms fraction */
export function parseNs(t) { const m = /^(.+?\.\d{3})(\d*)Z$/.exec(t); if (!m) return Date.parse(t); return Date.parse(m[1] + 'Z') + (m[2] ? +('0.' + m[2]) : 0); }
/** UTC ms of a New York wall-clock time on a date (DST-correct) */
export function nyTime(date, hhmm) {
  const [h, mi] = hhmm.split(':').map(Number), guess = Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h, mi);
  const off = (ms) => { const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', timeZoneName: 'shortOffset' }).formatToParts(new Date(ms)).find((x) => x.type === 'timeZoneName').value; const m = /GMT([+-]\d+)(?::(\d+))?/.exec(p); return m ? (+m[1] * 60 + Math.sign(+m[1]) * (+m[2] || 0)) : 0; };
  let ms = guess - off(guess) * 60000; ms = guess - off(ms) * 60000; return ms;
}
/** last weekday before `today` (NY), as YYYY-MM-DD — holidays are detected later by an empty tape */
export function previousSession(now = Date.now()) {
  const ny = new Date(new Date(now).toLocaleString('en-US', { timeZone: 'America/New_York' }));
  do ny.setDate(ny.getDate() - 1); while (ny.getDay() === 0 || ny.getDay() === 6);
  return `${ny.getFullYear()}-${String(ny.getMonth() + 1).padStart(2, '0')}-${String(ny.getDate()).padStart(2, '0')}`;
}

export class AlpacaTicks {
  constructor({ key, secret, fetch = globalThis.fetch, cacheDir, log = () => {}, gapMs = 310, now = () => Date.now() } = {}) {
    Object.assign(this, { key, secret, fetch, cacheDir, log, gapMs, now }); this.next = 0; this.chain = Promise.resolve();
  }
  get configured() { return !!(this.key && this.secret); }
  /** one API call, serialized to stay under 200/min */
  _get(url) {
    const run = async () => {
      const w = Math.max(0, this.next - this.now()); if (w) await new Promise((r) => setTimeout(r, w)); this.next = this.now() + this.gapMs;
      const res = await this.fetch(url, { headers: { 'APCA-API-KEY-ID': this.key, 'APCA-API-SECRET-KEY': this.secret, accept: 'application/json' } });
      const txt = await res.text(); let j; try { j = JSON.parse(txt); } catch (e) { throw err(`Alpaca ${res.status}: ${txt.slice(0, 120)}`, res.status === 401 || res.status === 403 ? 401 : 502); }
      if (res.status === 429) { this.next = this.now() + 15000; throw Object.assign(err('Alpaca rate limit', 429), { retry: true }); }
      if (!res.ok) throw err('Alpaca: ' + (j.message || res.status), res.status === 401 || res.status === 403 ? 401 : res.status === 422 ? 400 : 502);
      return j;
    };
    const p = this.chain.then(() => run().catch((e) => (e.retry ? run() : Promise.reject(e)))); this.chain = p.catch(() => {}); return p;
  }
  async _all(kind, sym, q, map, onPage) {
    if (!this.configured) throw err('Alpaca keys missing: set ALPACA_KEY_ID and ALPACA_SECRET_KEY (free account at alpaca.markets)', 401);
    const out = []; let token = null, pages = 0;
    do {
      const url = `${DATA}/v2/stocks/${kind}?symbols=${encodeURIComponent(sym)}&${q}&limit=10000&sort=asc${token ? '&page_token=' + encodeURIComponent(token) : ''}`;
      const j = await this._get(url); const rows = j[kind]?.[sym] || [];
      for (const r of rows) out.push(map(r)); token = j.next_page_token; pages++; onPage?.(kind, pages, out.length);
      if (pages > 2000) throw err('too much data for one window — use a shorter time range');
    } while (token);
    return out;
  }
  /**
   * Everything for one replay window: trades + quotes inside [from, to) New York time, plus raw 1-minute bars
   * of the previous `histDays` sessions for context, plus news headlines (with their publish times).
   */
  async window(sym, date, { from = '09:25', to = '10:30', histDays = 3, onProgress } = {}) {
    sym = String(sym).toUpperCase(); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw err('date must be YYYY-MM-DD');
    const start = nyTime(date, from), end = nyTime(date, to);
    if (end <= start) throw err('to must be after from'); if (end > this.now() - 16 * 60000) throw err('the free plan only serves data older than 15 minutes — pick an earlier window');
    if (end - start > 4 * 3600e3) throw err('max 4 hours per window (tick data gets big)');
    const file = this.cacheDir && path.join(this.cacheDir, sym, `${date}_${from.replace(':', '')}-${to.replace(':', '')}.json.gz`);
    if (file && fs.existsSync(file)) return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString());
    const lots = date < '2025-11-03' ? 100 : 1, iso = (ms) => new Date(ms).toISOString(), q = `start=${iso(start)}&end=${iso(end)}&feed=sip`;
    const trades = await this._all('trades', sym, q, (r) => [parseNs(r.t), r.p, r.s, r.x, (r.c || []).join('')], onProgress);
    if (!trades.length) throw err(`no trades for ${sym} on ${date} ${from}-${to} New York — market holiday, wrong symbol, or outside trading hours`, 404);
    const quotes = await this._all('quotes', sym, q, (r) => [parseNs(r.t), r.bp, r.bs * lots, r.ap, r.as * lots], onProgress);
    const histStart = start - (histDays + 3) * 86400e3; // calendar padding for weekends
    const bars = await this._all('bars', sym, `timeframe=1Min&start=${iso(histStart)}&end=${iso(start - 1)}&adjustment=raw&feed=sip`, (r) => ({ time: Math.floor(Date.parse(r.t) / 1000), open: r.o, high: r.h, low: r.l, close: r.c, volume: r.v }));
    let news = [];
    try { const j = await this._get(`${DATA}/v1beta1/news?symbols=${sym}&start=${iso(start - 3 * 86400e3)}&end=${iso(end)}&limit=50&sort=asc`); news = (j.news || []).map((n) => ({ time: Date.parse(n.created_at), headline: String(n.headline || '').slice(0, 300), source: n.source, url: n.url })); } catch (e) { this.log('news', e.message); }
    const out = { symbol: sym, date, from, to, start, end, tz: 'America/New_York', trades, quotes, bars, news, source: 'Alpaca SIP (consolidated tape)', fetched: this.now() };
    if (file) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, zlib.gzipSync(JSON.stringify(out))); }
    return out;
  }
}
