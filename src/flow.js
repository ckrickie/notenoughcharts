// Order-flow math, no DOM: footprint aggregation, imbalances, a sequenced local order book,
// options-implied volatility term structure and Monte Carlo paths. Runs in the browser and in Node (tests).

// ------------------------------------------------------------------ trade store (columnar, bounded)
/** Compact store of trades [time s, price, qty, side +1 buy / -1 sell], kept sorted by time. */
export class TradeStore {
  constructor(max = 1_500_000) { this.max = max; this.n = 0; this.t = new Float64Array(4096); this.p = new Float64Array(4096); this.q = new Float64Array(4096); this.s = new Int8Array(4096); this.dropped = 0; this.ids = { lo: Infinity, hi: -Infinity }; }
  _grow(need) {
    if (need <= this.t.length) return;
    const cap = Math.min(Math.max(need, this.t.length * 2), this.max);
    for (const k of ['t', 'p', 'q', 's']) { const a = new this[k].constructor(cap); a.set(this[k].subarray(0, this.n)); this[k] = a; }
  }
  /** append trades in time order (newer than everything held) */
  push(t, p, q, s) {
    if (this.n >= this.max) this._trim(Math.floor(this.max * 0.25));
    this._grow(this.n + 1); const i = this.n++; this.t[i] = t; this.p[i] = p; this.q[i] = q; this.s[i] = s;
    if (i && t < this.t[i - 1]) this._sortTail(i);
  }
  /** prepend an older batch (already sorted ascending) — used by the REST backfill */
  prepend(list) {
    if (!list.length) return; const k = Math.min(list.length, this.max - this.n); if (k <= 0) return;
    const L = list.slice(list.length - k); this._grow(this.n + k);
    for (const a of ['t', 'p', 'q', 's']) this[a].copyWithin(k, 0, this.n);
    L.forEach((x, i) => { this.t[i] = x[0]; this.p[i] = x[1]; this.q[i] = x[2]; this.s[i] = x[3]; });
    this.n += k; this.version = (this.version || 0) + 1;
  }
  _sortTail(i) { // insertion step for slightly out-of-order websocket arrivals
    while (i > 0 && this.t[i] < this.t[i - 1]) { for (const a of ['t', 'p', 'q', 's']) { const x = this[a][i]; this[a][i] = this[a][i - 1]; this[a][i - 1] = x; } i--; }
    this.version = (this.version || 0) + 1;
  }
  _trim(k) { for (const a of ['t', 'p', 'q', 's']) this[a].copyWithin(0, k, this.n); this.n -= k; this.dropped += k; this.version = (this.version || 0) + 1; }
  get first() { return this.n ? this.t[0] : Infinity; }
  get last() { return this.n ? this.t[this.n - 1] : -Infinity; }
  /** first index with time >= t */
  lower(t) { let lo = 0, hi = this.n; while (lo < hi) { const m = (lo + hi) >> 1; if (this.t[m] < t) lo = m + 1; else hi = m; } return lo; }
  clear() { this.n = 0; this.dropped = 0; this.version = (this.version || 0) + 1; }
}

// ------------------------------------------------------------------ footprint
const rowKey = (p, row) => Math.floor(p / row + 1e-9);
/**
 * Incremental footprint: per bar (sec), per price row (row), [sell-aggressor volume (hits the bid), buy-aggressor volume (lifts the ask)].
 * feed(store) consumes new trades; a change of sec/row or a backfill rebuilds.
 */
export class Footprint {
  constructor(sec, row, ratio = 3) { this.sec = sec; this.row = row; this.ratio = ratio; this.bars = new Map(); this.done = 0; this.ver = -1; this.from = Infinity; }
  feed(st) {
    if (st.version !== this.ver) { this.bars.clear(); this.done = 0; this.ver = st.version; }
    for (let i = this.done; i < st.n; i++) {
      const bt = Math.floor(st.t[i] / this.sec) * this.sec, k = rowKey(st.p[i], this.row);
      let b = this.bars.get(bt); if (!b) this.bars.set(bt, (b = { rows: new Map(), buy: 0, sell: 0, stats: null }));
      let c = b.rows.get(k); if (!c) b.rows.set(k, (c = [0, 0]));
      if (st.s[i] > 0) { c[1] += st.q[i]; b.buy += st.q[i]; } else { c[0] += st.q[i]; b.sell += st.q[i]; }
      b.stats = null;
    }
    this.done = st.n; this.from = st.n ? Math.floor(st.t[0] / this.sec) * this.sec : Infinity;
    return this;
  }
  /** load pre-aggregated bars from the server: [{time, rows:[[price, bid, ask]]}] */
  load(list) {
    this.bars.clear();
    for (const x of list) { const b = { rows: new Map(), buy: 0, sell: 0, stats: null }; for (const [p, bid, ask] of x.rows) { b.rows.set(rowKey(p, this.row), [bid, ask]); b.buy += ask; b.sell += bid; } this.bars.set(x.time, b); }
    this.from = list.length ? list[0].time : Infinity; return this;
  }
  /** true when the bar at `time` holds every trade of its period */
  complete(time) { return time >= this.from; }
  get(time) { const b = this.bars.get(time); if (b && (!b.stats || b.stats.ratio !== this.ratio)) { b.stats = footprintStats(b, this.row, this.ratio); b.stats.ratio = this.ratio; } return b; }
}

/**
 * Per-bar stats: rows sorted by price, delta, POC, diagonal imbalances (buyers lifting the ask at p vs sellers hitting
 * the bid one row below, and vice versa) and stacked imbalances (3+ in a row).
 */
export function footprintStats(b, row, ratio = 3, minShare = 0.05) {
  const keys = [...b.rows.keys()].sort((x, y) => x - y), rows = keys.map((k) => ({ k, price: k * row, bid: b.rows.get(k)[0], ask: b.rows.get(k)[1], buyImb: false, sellImb: false }));
  if (!rows.length) return { rows, poc: null, delta: 0, volume: 0, maxCell: 0, stackedBuy: [], stackedSell: [] };
  const byK = new Map(rows.map((r) => [r.k, r])), lo = rows[0].k, hi = rows[rows.length - 1].k;
  const maxCell = rows.reduce((m, r) => Math.max(m, r.bid, r.ask), 0), minVol = maxCell * minShare;
  let poc = rows[0];
  for (const r of rows) {
    if (r.bid + r.ask > poc.bid + poc.ask) poc = r;
    // diagonal: buyers lifting the ask at p vs sellers hitting the bid one row lower (and mirrored). Inside the bar's
    // range an empty opposite cell counts as 0; the bar's own extreme rows have no diagonal partner.
    if (r.k > lo) { const opp = byK.get(r.k - 1)?.bid || 0; r.buyImb = r.ask >= minVol && r.ask > 0 && r.ask >= ratio * opp; }
    if (r.k < hi) { const opp = byK.get(r.k + 1)?.ask || 0; r.sellImb = r.bid >= minVol && r.bid > 0 && r.bid >= ratio * opp; }
  }
  const stacked = (flag) => { const out = []; let run = [];
    const close = () => { if (run.length >= 3) out.push([run[0].price, run[run.length - 1].price + row]); };
    for (const r of rows) { if (r[flag] && run.length && r.k === run[run.length - 1].k + 1) run.push(r); else { close(); run = r[flag] ? [r] : []; } }
    close(); return out; };
  return { rows, poc, delta: b.buy - b.sell, volume: b.buy + b.sell, maxCell, stackedBuy: stacked('buyImb'), stackedSell: stacked('sellImb') };
}

/** a "nice" row size near `target` (1, 2, 2.5, 5 × 10^n), never finer than the instrument tick */
export function niceRow(target, tick = 0) {
  if (!(target > 0)) return tick || 1;
  const e = Math.floor(Math.log10(target)), m = target / 10 ** e, n = m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10;
  const r = +(n * 10 ** e).toPrecision(3); return tick && r < tick ? tick : r;
}

// ------------------------------------------------------------------ local order book (Binance diff-depth protocol)
/**
 * Snapshot + diff stream with update-id sequencing (Binance spot rules): drop events with u <= lastUpdateId,
 * the first applied event must straddle lastUpdateId + 1, then every event must start at previous u + 1.
 * Any gap → 'gap' (caller re-snapshots). Quantity 0 removes a level.
 */
export class LocalBook {
  constructor() { this.bids = new Map(); this.asks = new Map(); this.lastId = 0; this.synced = false; this.buffer = []; this.ready = false; }
  snapshot(s) {
    this.bids.clear(); this.asks.clear();
    for (const [p, q] of s.bids) if (+q > 0) this.bids.set(+p, +q);
    for (const [p, q] of s.asks) if (+q > 0) this.asks.set(+p, +q);
    this.lastId = s.lastUpdateId; this.synced = false; this.ready = true;
    const buf = this.buffer; this.buffer = []; let r = 'ok';
    for (const e of buf) { r = this.diff(e); if (r === 'gap') break; }
    return r;
  }
  diff(e) {
    if (!this.ready) { this.buffer.push(e); if (this.buffer.length > 2000) this.buffer.shift(); return 'buffered'; }
    if (e.u <= this.lastId) return 'stale';
    if (!this.synced) { if (e.U > this.lastId + 1) { this.ready = false; return 'gap'; } this.synced = true; }
    else if (e.U !== this.lastId + 1) { this.ready = false; this.synced = false; return 'gap'; }
    for (const [p, q] of e.b) { const P = +p, Q = +q; if (Q > 0) this.bids.set(P, Q); else this.bids.delete(P); }
    for (const [p, q] of e.a) { const P = +p, Q = +q; if (Q > 0) this.asks.set(P, Q); else this.asks.delete(P); }
    this.lastId = e.u; return 'ok';
  }
  best() { let b = -Infinity, a = Infinity; for (const p of this.bids.keys()) if (p > b) b = p; for (const p of this.asks.keys()) if (p < a) a = p; return [b, a]; }
  /** resting size per price row between lo and hi: Float32Array indexed by floor(p/row) - k0 */
  rows(row, k0, n) {
    const out = new Float32Array(n);
    for (const m of [this.bids, this.asks]) for (const [p, q] of m) { const i = Math.floor(p / row + 1e-9) - k0; if (i >= 0 && i < n) out[i] += q; }
    return out;
  }
}

// ------------------------------------------------------------------ options-implied volatility
const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
/** Deribit expiry code (e.g. 9DEC26) → ms timestamp (expiries are 08:00 UTC) */
export function deribitExpiry(code) {
  const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(code); if (!m) return NaN;
  return Date.UTC(2000 + +m[3], MON[m[2]], +m[1], 8);
}
/** which Deribit book holds options on this base coin, and the instrument prefix */
export function deribitBook(base) {
  base = String(base || '').toUpperCase();
  if (base === 'BTC' || base === 'ETH') return { currency: base, prefix: base + '-' };
  if (['SOL', 'XRP', 'AVAX', 'TRX', 'HYPE'].includes(base)) return { currency: 'USDC', prefix: base + '_USDC-' };
  return null;
}
/**
 * ATM implied vol per expiry from a Deribit book summary: for each expiry, the two strikes around the forward
 * (underlying_price of that expiry), call and put mark IV averaged, linearly weighted by distance. Returns
 * [{expiry ms, T years, iv (decimal), forward}] sorted by expiry, skipping expiries closer than minHours.
 */
export function atmTermStructure(summary, prefix, now = Date.now(), minHours = 2) {
  const by = new Map();
  for (const x of summary) {
    if (!x.instrument_name?.startsWith(prefix) || !(x.mark_iv > 0)) continue;
    const [, exp, k, cp] = x.instrument_name.split('-'); const K = +String(k).replace('d', '.'), e = deribitExpiry(exp);
    if (!(e - now > minHours * 3600e3)) continue;
    let g = by.get(e); if (!g) by.set(e, (g = { F: x.underlying_price, strikes: new Map() }));
    let s = g.strikes.get(K); if (!s) g.strikes.set(K, (s = {}));
    s[cp] = x.mark_iv / 100;
  }
  const out = [];
  for (const [e, g] of by) {
    const ks = [...g.strikes.keys()].sort((a, b) => a - b); if (!ks.length || !(g.F > 0)) continue;
    const ivOf = (K) => { const s = g.strikes.get(K); return s.C && s.P ? (s.C + s.P) / 2 : s.C || s.P; };
    let j = ks.findIndex((K) => K >= g.F); let iv;
    if (j <= 0) iv = ivOf(ks[Math.max(0, j)]); else { const a = ks[j - 1], b = ks[j], w = (g.F - a) / (b - a); iv = ivOf(a) * (1 - w) + ivOf(b) * w; }
    if (iv > 0) out.push({ expiry: e, T: (e - now) / (365 * 864e5), iv, forward: g.F });
  }
  return out.sort((a, b) => a.expiry - b.expiry);
}
/** σ for horizon T (years): linear in total variance w = σ²T between expiries, flat vol outside */
export function volAt(curve, T) {
  if (!curve.length || !(T > 0)) return curve[0]?.iv ?? NaN;
  if (T <= curve[0].T) return curve[0].iv;
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1], b = curve[i];
    if (T <= b.T) { const wa = a.iv ** 2 * a.T, wb = b.iv ** 2 * b.T, w = wa + (wb - wa) * (T - a.T) / (b.T - a.T); return Math.sqrt(Math.max(w, 0) / T); }
  }
  return curve[curve.length - 1].iv;
}
/** realized vol (annualized) from closes: EWMA of squared log returns (λ = 0.94), periods per year from the bar size */
export function realizedVol(closes, barSec, lambda = 0.94, crypto = true) {
  let v = null; for (let i = 1; i < closes.length; i++) { const r = Math.log(closes[i] / closes[i - 1]); if (!isFinite(r)) continue; v = v == null ? r * r : lambda * v + (1 - lambda) * r * r; }
  const perYear = crypto ? 365 * 86400 / barSec : barSec >= 86400 ? 252 * 86400 / barSec : 252 * 6.5 * 3600 / barSec;
  return v == null ? NaN : Math.sqrt(v * perYear);
}
/** lognormal quantile of S_T with zero drift in log terms beyond the convexity term (martingale) */
export const lognQuantile = (S0, sigma, T, z) => S0 * Math.exp(-0.5 * sigma * sigma * T + z * sigma * Math.sqrt(T));
/** probability (risk-neutral, zero rates) of ending above K */
export function probAbove(S0, K, sigma, T) { if (!(sigma > 0 && T > 0)) return S0 > K ? 1 : 0; const d2 = (Math.log(S0 / K) - 0.5 * sigma * sigma * T) / (sigma * Math.sqrt(T)); return normCdf(d2); }
export function normCdf(x) { const t = 1 / (1 + 0.2316419 * Math.abs(x)), d = 0.3989423 * Math.exp(-x * x / 2), p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - p : p; }

/** seeded RNG (mulberry32) + Box-Muller normals */
export function mulberry(seed) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
/**
 * GBM log-paths relative to S0 = 1: Float32Array(paths × (steps + 1)) of ln(S_t / S0), with step variance taken from the
 * term structure (forward variance between steps), so the fan widens exactly like the cone.
 */
export function mcLogPaths(sigmaAt, stepYears, steps, paths, seed = 7) {
  const r = mulberry(seed), out = new Float32Array(paths * (steps + 1)); let spare = null;
  const norm = () => { if (spare != null) { const s = spare; spare = null; return s; } let u = 0, v = 0; while (u === 0) u = r(); v = r(); const m = Math.sqrt(-2 * Math.log(u)); spare = m * Math.sin(2 * Math.PI * v); return m * Math.cos(2 * Math.PI * v); };
  const fwdVar = new Float64Array(steps); let prevW = 0;
  for (let k = 1; k <= steps; k++) { const T = k * stepYears, s = sigmaAt(T), w = s * s * T; fwdVar[k - 1] = Math.max(w - prevW, 0); prevW = Math.max(w, prevW); }
  for (let p = 0; p < paths; p++) { let x = 0; const o = p * (steps + 1); out[o] = 0; for (let k = 0; k < steps; k++) { x += -0.5 * fwdVar[k] + Math.sqrt(fwdVar[k]) * norm(); out[o + k + 1] = x; } }
  return out;
}
