// Market simulator: seeded synthetic markets with stochastic volatility, jumps and crash regimes,
// plus historical replay. Runs in the browser or in Node. Time can run faster than real time.
import { BarBuilder, resample } from './bars.js';

export function rng(seed) { // mulberry32
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let spare = null;
  next.normal = () => { if (spare != null) { const s = spare; spare = null; return s; } let u = 0, v = 0; while (u === 0) u = next(); v = next(); const r = Math.sqrt(-2 * Math.log(u)); spare = r * Math.sin(2 * Math.PI * v); return r * Math.cos(2 * Math.PI * v); };
  return next;
}
const hash = (s) => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 16777619); return h >>> 0; };

// vol = annualized volatility, drift = annualized drift, tps = ticks per real second,
// jumps = expected jumps per simulated day, jumpSize = typical jump (fraction), spreadBps = bid/ask spread
export const SIM_PRESETS = {
  'SIM:CALM': { name: 'Calm large cap', price: 180, vol: 0.18, drift: 0.06, tps: 2, jumps: 0.05, jumpSize: 0.015, spreadBps: 2 },
  'SIM:TREND': { name: 'Trending growth stock', price: 75, vol: 0.35, drift: 0.9, tps: 4, jumps: 0.2, jumpSize: 0.03, spreadBps: 4 },
  'SIM:FAST': { name: 'High-speed volatile', price: 250, vol: 1.1, drift: 0, tps: 20, jumps: 8, jumpSize: 0.012, spreadBps: 5 },
  'SIM:CRASH': { name: 'Calm, then crash regimes', price: 120, vol: 0.25, drift: 0.1, tps: 10, jumps: 0.5, jumpSize: 0.04, spreadBps: 6, crash: true },
  'SIM:MEME': { name: 'Meme stock (huge swings)', price: 20, vol: 2.8, drift: 0, tps: 25, jumps: 20, jumpSize: 0.06, spreadBps: 25 },
};
const YEAR = 365 * 86400;

/** A synthetic market. Call step(realDtSec) from a timer; it emits ticks through onTick. */
export class SimMarket {
  constructor(symbol, opts = {}) {
    const p = Object.assign({}, SIM_PRESETS[symbol] || SIM_PRESETS['SIM:CALM'], opts);
    this.symbol = symbol; this.p = p; this.speed = opts.speed ?? 1; this.paused = false;
    this.r = rng(opts.seed ?? hash(symbol));
    this.ccy = opts.ccy || 'EUR';
    this.volMult = 1; this.regime = 0; // 0 normal, 1 crash
    this.listeners = new Set(); this.carry = 0;
    // history: generate 1-minute bars ending "now"
    const now = Math.floor((opts.now ?? Date.now() / 1000));
    const histMin = opts.historyMinutes ?? 5 * 1440;
    this.m1 = new BarBuilder(60, 60 * 24 * 30); this.s1 = new BarBuilder(1, 7200);
    this.price = p.price; this.clock = now - histMin * 60;
    const fine = Math.min(30, histMin); // last 30 minutes at 1-second resolution so 1s/5s/15s charts have history
    for (let i = 0; i < histMin; i++) {
      if (i >= histMin - fine) {
        for (let k = 0; k < 60; k++) { this._move(1); this.clock += 1; const sz = this._size() * this.p.tps; this.m1.add(this.clock - 1, this.price, sz); this.s1.add(this.clock - 1, this.price, sz); }
        continue;
      }
      const t0 = this.clock; let o = this.price, h = o, l = o, v = 0;
      for (let k = 0; k < 6; k++) { this._move(10); if (this.price > h) h = this.price; if (this.price < l) l = this.price; v += this._size() * this.p.tps * 10; }
      this.m1.list.push({ time: Math.floor(t0 / 60) * 60, open: o, high: h, low: l, close: this.price, volume: v });
      this.clock = t0 + 60;
    }
    this.clock = now;
  }
  _size() { return Math.round((1 + this.r() * 40) * (this.p.price / Math.max(this.price, 1e-9)) ** 0.3 * 10) / 10; }
  _move(dt) { // dt in simulated seconds
    const p = this.p, r = this.r, yrs = dt / YEAR;
    // stochastic volatility (mean-reverting multiplier)
    this.volMult += 3 * (1 - this.volMult) * (dt / 86400) + 0.6 * Math.sqrt(dt / 86400) * r.normal() * 0.5;
    this.volMult = Math.min(4, Math.max(0.3, this.volMult));
    if (p.crash) {
      if (this.regime === 0 && r() < (dt / 86400) * 0.15) this.regime = 1; // ~ every week
      else if (this.regime === 1 && r() < (dt / 86400) * 2) this.regime = 0; // lasts ~half a day
    }
    const vol = p.vol * this.volMult * (this.regime ? 3.5 : 1), drift = this.regime ? -6 : p.drift;
    let ret = (drift - 0.5 * vol * vol) * yrs + vol * Math.sqrt(yrs) * r.normal();
    if (r() < p.jumps * dt / 86400) ret += p.jumpSize * r.normal() * (this.regime ? 2 : 1) - (this.regime ? p.jumpSize : 0);
    this.price = Math.max(0.0001, this.price * Math.exp(ret));
  }
  get quote() {
    const h = this.price * this.p.spreadBps / 2e4, d = this.price < 1 ? 6 : 4, f = 10 ** d;
    return { symbol: this.symbol, time: this.clock, last: Math.round(this.price * f) / f, bid: Math.round((this.price - h) * f) / f, ask: Math.round((this.price + h) * f) / f, ccy: this.ccy };
  }
  /** Advance by realDt seconds of wall time; emits about tps*realDt ticks. */
  step(realDt) {
    if (this.paused) return [];
    this.carry += this.p.tps * realDt; const n = Math.floor(this.carry); this.carry -= n;
    const out = [], dtSim = this.speed / this.p.tps;
    for (let i = 0; i < n; i++) {
      this._move(dtSim); this.clock += dtSim;
      const q = this.quote, size = this._size();
      this.m1.add(q.time, q.last, size); this.s1.add(q.time, q.last, size);
      const tick = { ...q, size }; out.push(tick);
      for (const fn of this.listeners) fn(tick);
    }
    return out;
  }
  onTick(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  bars(sec, limit = 1000) {
    let b;
    if (sec < 60) b = sec === 1 ? this.s1.bars : resample(this.s1.bars, sec);
    else b = sec === 60 ? this.m1.bars : resample(this.m1.bars, sec);
    return b.slice(-limit).map((x) => ({ ...x }));
  }
  set(opts) {
    if (opts.speed != null) this.speed = Math.max(0.1, Math.min(10000, +opts.speed));
    if (opts.paused != null) this.paused = !!opts.paused;
    for (const k of ['vol', 'drift', 'tps', 'jumps', 'jumpSize', 'spreadBps']) if (opts[k] != null && isFinite(opts[k])) this.p[k] = +opts[k];
    this.p.tps = Math.max(0.2, Math.min(200, this.p.tps));
    return this.info();
  }
  info() { return { symbol: this.symbol, name: this.p.name, speed: this.speed, paused: this.paused, vol: this.p.vol, drift: this.p.drift, tps: this.p.tps, jumps: this.p.jumps, spreadBps: this.p.spreadBps, regime: this.regime ? 'crash' : 'normal', clock: this.clock }; }
}

/**
 * Replays historical bars as ticks (open → high/low → close inside each bar) at
 * `barsPerSec` bars per real second. Lets agents backtest at high speed on real data.
 */
export class ReplayMarket {
  constructor(symbol, bars, { barsPerSec = 2, ticksPerBar = 8, startIndex = 200, ccy = 'USD', spreadBps = 3, warmup = 200, extra = null } = {}) {
    this.extra = extra;
    this.symbol = symbol; this.src = bars; this.i = Math.min(startIndex, bars.length - 1); this.k = 0;
    this.barsPerSec = barsPerSec; this.tpb = ticksPerBar; this.ccy = ccy; this.spreadBps = spreadBps; this.paused = false; this.done = false;
    this.sec = bars.length > 1 ? bars[1].time - bars[0].time : 60;
    this.hist = new BarBuilder(this.sec, 100000, bars.slice(Math.max(0, this.i - warmup), this.i));
    this.listeners = new Set(); this.carry = 0; this.last = bars[this.i - 1]?.close ?? bars[0].open; this.clock = bars[this.i]?.time ?? 0;
  }
  get speed() { return this.barsPerSec; }
  _path(b) { // deterministic intrabar path
    const up = b.close >= b.open, pts = up ? [b.open, b.low, b.high, b.close] : [b.open, b.high, b.low, b.close], out = [];
    for (let j = 0; j < this.tpb; j++) { const f = j / (this.tpb - 1) * 3, s = Math.min(2, Math.floor(f)), w = f - s; out.push(pts[s] + (pts[s + 1] - pts[s]) * w); }
    return out;
  }
  get quote() { const h = this.last * this.spreadBps / 2e4; return { symbol: this.symbol, time: this.clock, last: this.last, bid: this.last - h, ask: this.last + h, ccy: this.ccy, ...(this.extra ? this.extra(this.last) : {}) }; }
  step(realDt) {
    if (this.paused || this.done) return [];
    this.carry += this.barsPerSec * this.tpb * realDt; const n = Math.floor(this.carry); this.carry -= n; const out = [];
    for (let j = 0; j < n; j++) {
      const b = this.src[this.i]; if (!b) { this.done = true; break; }
      const path = this._path(b); this.last = path[this.k]; this.clock = b.time + (this.k / this.tpb) * this.sec;
      const tick = { ...this.quote, size: (b.volume || 0) / this.tpb };
      this.hist.add(b.time, this.last, tick.size);
      if (this.k === this.tpb - 1) { const cur = this.hist.bars[this.hist.bars.length - 1]; Object.assign(cur, { open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 }); }
      out.push(tick); for (const fn of this.listeners) fn(tick);
      if (++this.k >= this.tpb) { this.k = 0; this.i++; }
    }
    return out;
  }
  onTick(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  bars(sec, limit = 1000) { const b = sec <= this.sec ? this.hist.bars : resample(this.hist.bars, sec); return b.slice(-limit).map((x) => ({ ...x })); }
  set(opts) { if (opts.speed != null) this.barsPerSec = Math.max(0.05, Math.min(2000, +opts.speed)); if (opts.paused != null) this.paused = !!opts.paused; return this.info(); }
  info() { return { symbol: this.symbol, replay: true, speed: this.barsPerSec, unit: 'bars/sec', paused: this.paused, done: this.done, progress: this.i / this.src.length, barSec: this.sec, clock: this.clock }; }
}
