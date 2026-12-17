// Tick-level market replay for US stocks — point in time, no lookahead.
//
// The tape (every SIP trade and NBBO quote) is played back in timestamp order. Orders enter the stream at
// `now + latency`, see only the book that existed at that instant, and fill like they would have:
//   market     takes the displayed NBBO size; the rest takes whatever is displayed on later quotes (walks forward in time)
//   limit      marketable part fills as taker; the rest rests with a queue position = displayed size ahead of you
//              at your price. It fills when prints at your price exhaust the queue, or immediately when prints trade through it.
//   stop       triggers on a regular print at/through the stop, then executes like a market order
//   tp/sl      broker-held OCO children after the entry fills
//   cancel     also takes `latency` to arrive: you can be filled while your cancel is in flight
// Fees (USD, by trade date): IBKR Pro Fixed $0.005/share (min $1, max 1 % of value), plus on sells SEC Section 31
// and FINRA TAF with the rates that applied on that date.
import { resample } from './bars.js';
import { rng as mkRng } from './sim.js';

const NON_LAST = new Set(['W', 'Z', '4', '7', '9', 'P', 'C', 'N', 'R', 'H', 'M', 'Q', 'V', 'B', 'G']);
const regular = (cond) => { for (const c of cond || '') if (NON_LAST.has(c)) return false; return true; };

/** regulatory sell-side fees that applied on `date` (YYYY-MM-DD) */
export function usRegFees(date) {
  const sec = date >= '2026-04-04' ? 20.6e-6 : date >= '2025-05-14' ? 0 : date >= '2024-05-22' ? 27.8e-6 : 8e-6; // $ per $ sold
  const taf = date >= '2027-01-01' ? [0.000195, 9.79] : date >= '2026-10-01' ? [0, 0] : date >= '2026-01-01' ? [0.000195, 9.79] : [0.000166, 8.3]; // FINRA TAF (2026 Q4 paused; 2026 rates kept 2027-28)
  return { sec, tafPerShare: taf[0], tafMax: taf[1] };
}
export const COMMISSIONS = {
  'ibkr-fixed': { perShare: 0.005, min: 1, maxPct: 0.01, label: 'IBKR Pro Fixed ($0.005/share, min $1, max 1 %)' },
  'ibkr-tiered': { perShare: 0.0035 + 0.0002 + 0.003, min: 0.35, maxPct: 0.01, label: 'IBKR Pro Tiered, lowest tier + clearing + typical exchange take fee (approx.)' },
  zero: { perShare: 0, min: 0, maxPct: 0, label: 'no commission (regulatory fees still apply)' },
};

export class TickReplay {
  /**
   * @param data {symbol, date, start, end, trades:[[ms,p,s,x,cond]], quotes:[[ms,bp,bs,ap,as]], bars:[1m history], news:[{time,headline}]}
   * @param opts {speed, latencyMs, jitterMs, commission, seed, onFill, onOrder, startAt}
   */
  constructor(symbol, data, { speed = 1, latencyMs = 150, jitterMs = 60, commission = 'ibkr-fixed', seed = 42, onFill = () => {}, onOrder = () => {}, startAt } = {}) {
    Object.assign(this, { symbol, data, speed, latencyMs, jitterMs, onFill, onOrder, kind: 'tick' });
    this.comm = COMMISSIONS[commission] || COMMISSIONS['ibkr-fixed']; this.commName = commission; this.fees = usRegFees(data.date); this.rng = mkRng(seed);
    this.ccy = 'USD'; this.paused = false; this.i = 0; this.j = 0; this.clock = startAt ?? data.start; this.end = data.end;
    this.nbbo = { bid: 0, bs: 0, ask: 0, as: 0, t: 0 }; this.last = null; this.secBars = []; this.orders = new Map(); this.seq = 0; this.stepVol = 0; this.stepBuy = 0; this.prints = 0;
    // aggressor side of every print (Lee-Ready: quote rule vs the NBBO in force, tick rule at the midpoint): +1 buy, -1 sell, 0 unknown
    this.sides = new Int8Array(data.trades.length); this._tickDir = 0; this._lastPx = null;
    this._tick = null; this.lastEmit = null;
    // warm up: everything before the replay clock happened already (opening auction context etc.)
    if (this.clock > data.start) this.advanceTo(this.clock, true); else this.advanceTo(data.start - 1, true);
  }
  // ---------------------------------------------------------------- clock
  get done() { return this.i >= this.data.trades.length && this.j >= this.data.quotes.length && this.clock >= this.end; }
  _nextEventTime() { const t = this.data.trades[this.i]?.[0] ?? Infinity, q = this.data.quotes[this.j]?.[0] ?? Infinity; return Math.min(t, q); }
  _nextArrival() { let m = Infinity; for (const o of this.orders.values()) { if (o.state === 'flight' && o.arrive < m) m = o.arrive; if (o.cancelAt && o.cancelAt < m) m = o.cancelAt; } return m; }
  /** process every event and order arrival up to `ms` in strict time order */
  advanceTo(ms, silent = false) {
    ms = Math.min(ms, this.end);
    for (;;) {
      const te = this._nextEventTime(), ta = this._nextArrival();
      if (ta <= ms && ta <= te) { this.clock = ta; this._arrivals(ta); continue; }
      if (te > ms) break;
      this.clock = te;
      const tq = this.data.quotes[this.j]?.[0] ?? Infinity, tt = this.data.trades[this.i]?.[0] ?? Infinity;
      if (tq <= tt) this._quote(this.data.quotes[this.j++], silent); else this._trade(this.data.trades[this.i++], silent);
    }
    this.clock = Math.max(this.clock, ms);
  }
  /** process the next single event (and every order arrival before it); returns 'trade' | 'quote' | null */
  next() {
    const te = this._nextEventTime(); if (te === Infinity || te > this.end) return null;
    for (let ta = this._nextArrival(); ta <= te; ta = this._nextArrival()) { this.clock = ta; this._arrivals(ta); }
    this.clock = te; const tq = this.data.quotes[this.j]?.[0] ?? Infinity, tt = this.data.trades[this.i]?.[0] ?? Infinity;
    if (tq <= tt) { this._quote(this.data.quotes[this.j++]); return 'quote'; } this._trade(this.data.trades[this.i++]); return 'trade';
  }
  /** real seconds → replay time at the current speed; emits one coalesced quote to the hub */
  step(realDt) {
    if (this.paused || this.clock >= this.end) return;
    this.advanceTo(this.clock + realDt * 1000 * this.speed);
    if (this._tick && this.quote.last > 0 && (this.stepVol || !this.lastEmit || this.lastEmit.bid !== this.nbbo.bid || this.lastEmit.ask !== this.nbbo.ask)) { const q = this.quote; q.size = this.stepVol; q.buyVol = this.stepBuy; this.stepVol = 0; this.stepBuy = 0; this.lastEmit = q; this._tick(q); }
  }
  onTick(fn) { this._tick = fn; }
  set({ speed, paused } = {}) { if (speed != null) this.speed = Math.max(0.1, Math.min(10000, +speed)); if (paused != null) this.paused = !!paused; return this.info(); }
  get quote() {
    const { bid, ask, bs, as } = this.nbbo, last = this.last?.p ?? (bid && ask ? (bid + ask) / 2 : bid || ask || this.data.bars.at(-1)?.close || 0);
    return { symbol: this.symbol, time: this.clock / 1000, last, bid: bid || last, ask: ask || last, bidSize: bs, askSize: as, ccy: 'USD', feed: 'replay' };
  }
  info() {
    const d = this.data, ny = new Date(this.clock).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour12: false });
    return { symbol: this.symbol, kind: 'tick', source: d.source, underlying: d.symbol, date: d.date, window: `${d.from}–${d.to} New York`, nyTime: ny, clock: this.clock, progress: +((this.clock - d.start) / (d.end - d.start)).toFixed(4),
      speed: this.speed, paused: this.paused, done: this.clock >= this.end, events: { trades: d.trades.length, quotes: d.quotes.length, played: this.i + this.j },
      execution: { latencyMs: this.latencyMs, jitterMs: this.jitterMs, commission: this.comm.label, secFeePerMillion: +(this.fees.sec * 1e6).toFixed(2), tafPerShare: this.fees.tafPerShare } };
  }
  // ---------------------------------------------------------------- point-in-time views
  /** bars up to the replay clock only (history = raw 1m bars of earlier sessions) */
  bars(sec, limit = 1000) {
    const live = this.secBars.length ? (sec === 1 ? this.secBars : resample(this.secBars, sec)) : [];
    // earlier sessions (raw 1m bars, all before the replay start) give context; sub-minute charts get them as-is
    const hist = sec <= 60 ? this.data.bars : resample(this.data.bars, sec), first = live[0]?.time ?? Infinity;
    const bars = hist.filter((b) => b.time < first).concat(live).slice(-limit);
    // Only the active one-second candle is updated in place by the next print.
    // A saved strategy snapshot must keep the values it saw at this clock.
    if (sec === 1 && live.length) bars[bars.length - 1] = { ...bars.at(-1) };
    return bars;
  }
  news() { return (this.data.news || []).filter((n) => n.time <= this.clock); }
  tape(n = 50) { const out = []; for (let k = this.i - 1; k >= 0 && out.length < n; k--) { const t = this.data.trades[k]; out.push({ t: t[0] / 1000, p: t[1], q: t[2], x: t[3], c: t[4] }); } return out; }
  // ---------------------------------------------------------------- events
  _quote(q, silent) {
    const [t, bp, bs, ap, as] = q; Object.assign(this.nbbo, { bid: bp, bs, ask: ap, as, t });
    if (silent) return;
    for (const o of this.orders.values()) if (o.state === 'live') this._onBook(o);
  }
  _trade(tr, silent) {
    const [t, p, s, , cond] = tr, reg = regular(cond), side = this._classify(p, reg), buy = side > 0 ? s : 0;
    this.sides[this.i - 1] = side;
    if (reg) { this.last = { p, s, t }; const sb = Math.floor(t / 1000), b = this.secBars[this.secBars.length - 1];
      if (b && b.time === sb) { b.high = Math.max(b.high, p); b.low = Math.min(b.low, p); b.close = p; b.volume += s; b.buy += buy; } else this.secBars.push({ time: sb, open: p, high: p, low: p, close: p, volume: s, buy }); }
    this.stepVol += s; this.stepBuy += buy; this.prints++;
    if (silent) return;
    for (const o of [...this.orders.values()]) if (o.state === 'live' || o.state === 'armed') this._onPrint(o, p, s, reg);
  }
  /** Lee-Ready with the quote in force at the print (no lookahead) */
  _classify(p, reg) {
    if (!reg) return 0; // odd-lot averages, derivatively priced, out-of-sequence prints: price is not a live aggression
    if (this._lastPx != null && p !== this._lastPx) this._tickDir = p > this._lastPx ? 1 : -1;
    this._lastPx = p;
    const { bid, ask } = this.nbbo;
    if (bid > 0 && ask > 0 && ask >= bid) { const mid = (bid + ask) / 2; if (p > mid) return 1; if (p < mid) return -1; }
    return this._tickDir;
  }
  /**
   * Footprint of the played part of the session: per bar of `sec` seconds, volume by price row (`row` dollars) split into
   * bid (sell aggressor) and ask (buy aggressor). Only prints up to the replay clock; unclassified prints are skipped.
   */
  footprint(sec = 60, row = 0.01, n = 120) {
    const T = this.data.trades, end = this.i; if (!end) return { bars: [], row, sec };
    const lastT = T[end - 1][0] / 1000, from = (Math.floor(lastT / sec) - n + 1) * sec * 1000;
    let lo = 0, hi = end; while (lo < hi) { const m = (lo + hi) >> 1; if (T[m][0] < from) lo = m + 1; else hi = m; }
    const map = new Map();
    for (let k = lo; k < end; k++) {
      const side = this.sides[k]; if (!side) continue;
      const [t, p, s] = T[k], bt = Math.floor(t / 1000 / sec) * sec, r = Math.round(Math.floor(p / row + 1e-9) * row * 1e6) / 1e6;
      let b = map.get(bt); if (!b) map.set(bt, (b = new Map()));
      let c = b.get(r); if (!c) b.set(r, (c = [0, 0])); c[side > 0 ? 1 : 0] += s;
    }
    const bars = [...map].sort((a, b) => a[0] - b[0]).map(([time, m]) => ({ time, rows: [...m].sort((a, b) => a[0] - b[0]).map(([p, c]) => [p, c[0], c[1]]) }));
    return { bars, row, sec, method: 'Lee-Ready (quote rule vs NBBO in force, tick rule at the midpoint)' };
  }
  // ---------------------------------------------------------------- orders
  /** o: {side, qty, type: market|limit|stop, limit, stop, tp, sl, tag} → returns the order record */
  submit(o) {
    const side = String(o.side).toLowerCase(), qty = Math.floor(+o.qty);
    if (!['buy', 'sell'].includes(side) || !(qty > 0)) throw Object.assign(new Error('need side and a whole number of shares'), { status: 400 });
    const type = o.type || (o.limit ? 'limit' : o.stop ? 'stop' : 'market');
    if (type === 'limit' && !(o.limit > 0)) throw Object.assign(new Error('limit price required'), { status: 400 });
    if (type === 'stop' && !(o.stop > 0)) throw Object.assign(new Error('stop price required'), { status: 400 });
    const lat = o.brokerHeld ? 0 : this.latencyMs + this.rng() * this.jitterMs;
    const rec = { id: o.id || 'tk' + ++this.seq, side, qty, filled: 0, type, limit: o.limit ? +o.limit : null, stop: o.stop ? +o.stop : null, tp: o.tp ? +o.tp : null, sl: o.sl ? +o.sl : null, oco: o.oco, tag: o.tag,
      sent: this.clock, arrive: this.clock + lat, state: 'flight', queueAhead: null, comm: 0, value: 0, arrivalMid: null, latencyMs: Math.round(lat) };
    this.orders.set(rec.id, rec); if (lat === 0) this._arrivals(this.clock); return rec;
  }
  cancel(id) { const o = this.orders.get(id); if (!o || o.state === 'done') return false; o.cancelAt = this.clock + this.latencyMs + this.rng() * this.jitterMs; return true; }
  _arrivals(t) {
    for (const o of [...this.orders.values()]) {
      if (o.cancelAt && o.cancelAt <= t) { o.cancelAt = null; this._finish(o, 'canceled', o.filled ? 'canceled (partly filled)' : 'canceled'); continue; }
      if (o.state !== 'flight' || o.arrive > t) continue;
      const { bid, ask, bs } = this.nbbo; o.arrivalMid = bid && ask ? (bid + ask) / 2 : this.last?.p;
      if (o.type === 'stop') { o.state = 'armed'; this.onOrder(o, 'accepted'); continue; }
      o.state = 'live'; o.acceptedAt = t;
      if (o.type === 'limit') { // queue position if we join an existing level
        const best = o.side === 'buy' ? bid : ask, size = o.side === 'buy' ? bs : this.nbbo.as;
        o.queueAhead = o.limit === best ? size : (o.side === 'buy' ? o.limit > best : o.limit < best) ? 0 : null; // null: behind the best, depth unknown
      }
      this.onOrder(o, 'accepted');
      this._onBook(o);
    }
  }
  /** taker liquidity on the current NBBO */
  _onBook(o) {
    const { bid, bs, ask, as } = this.nbbo, buy = o.side === 'buy', px = buy ? ask : bid, size = buy ? as : bs;
    if (!(px > 0) || !(size > 0)) return;
    const marketable = o.type === 'market' || o.triggered || (o.type === 'limit' && (buy ? px <= o.limit : px >= o.limit));
    if (!marketable) { if (o.type === 'limit' && o.queueAhead == null && (buy ? bid === o.limit : ask === o.limit)) o.queueAhead = buy ? bs : as; return; }
    // displayed liquidity at this quote can only be taken once
    const key = px + '@' + this.nbbo.t; if (o.takenKey === key) return; o.takenKey = key;
    // a limit order that was already resting when the market crossed it trades at ITS price, as maker
    const resting = o.type === 'limit' && !o.triggered && o.acceptedAt < this.clock;
    const q = Math.min(o.qty - o.filled, size); if (q > 0) this._fill(o, q, resting ? o.limit : px, resting ? 'maker' : 'taker');
  }
  _onPrint(o, p, s, reg) {
    const buy = o.side === 'buy';
    if (o.state === 'armed') { if (reg && (buy ? p >= o.stop : p <= o.stop)) { o.state = 'live'; o.triggered = true; this.onOrder(o, 'triggered'); this._onBook(o); } return; }
    if (o.type !== 'limit' || o.triggered) return;
    if (buy ? p < o.limit : p > o.limit) { this._fill(o, Math.min(o.qty - o.filled, s), o.limit, 'maker'); return; } // traded through our price
    if (p === o.limit) {
      if (o.queueAhead == null) return; // behind unknown depth: only a trade-through fills us
      o.queueAhead -= s; if (o.queueAhead < 0) { const q = Math.min(o.qty - o.filled, -o.queueAhead); o.queueAhead = 0; if (q > 0) this._fill(o, q, o.limit, 'maker'); }
    }
  }
  _fill(o, qty, price, liquidity) {
    qty = Math.floor(qty); if (!(qty > 0)) return;
    o.filled += qty; o.value += qty * price;
    const due = Math.min(Math.max(this.comm.min, o.filled * this.comm.perShare), this.comm.maxPct * o.value || Infinity), commission = Math.max(0, due - o.comm); o.comm += commission;
    const sec = o.side === 'sell' ? qty * price * this.fees.sec : 0, taf = o.side === 'sell' ? Math.min(qty * this.fees.tafPerShare, this.fees.tafMax) : 0;
    const f = { order: o, qty, price, time: this.clock, liquidity, commission, secFee: sec, taf, fee: commission + sec + taf, arrivalMid: o.arrivalMid, slippageBps: o.arrivalMid ? +(((price - o.arrivalMid) / o.arrivalMid) * 1e4 * (o.side === 'buy' ? 1 : -1)).toFixed(2) : null, latencyMs: o.latencyMs, done: o.filled >= o.qty };
    this.onFill(f);
    if (f.done) {
      this._finish(o, 'filled');
      if ((o.tp || o.sl) && !o.oco) { const oco = 'oco' + o.id, side = o.side === 'buy' ? 'sell' : 'buy';
        if (o.tp) this.submit({ side, qty: o.filled, type: 'limit', limit: o.tp, oco, tag: 'take profit', brokerHeld: true, parentId: o.id });
        if (o.sl) this.submit({ side, qty: o.filled, type: 'stop', stop: o.sl, oco, tag: 'stop loss', brokerHeld: true, parentId: o.id }); }
      if (o.oco) for (const x of this.orders.values()) if (x.oco === o.oco && x !== o) this._finish(x, 'canceled', 'OCO sibling filled');
    }
  }
  _finish(o, status, reason) { if (o.state === 'done') return; o.state = 'done'; o.status = status; o.reason = reason; this.orders.delete(o.id); this.onOrder(o, status, reason); }
}

/**
 * Headless backtest at full speed. strategy: {onStart, onQuote, onTrade, onBar(bar, ctx, sec), onNews, onFill, onEnd, barSec}
 * ctx exposes only the past: ctx.now, ctx.quote, ctx.bars(sec,n), ctx.news(), ctx.position, ctx.cash, ctx.buy/sell/cancel, ctx.log
 */
export function backtest(data, strategy, { cash = 100000, latencyMs = 150, jitterMs = 60, commission = 'ibkr-fixed', seed = 42, barSec = strategy.barSec || 60 } = {}) {
  const fills = [], logs = [], orders = []; let pos = 0, cashUSD = cash, fees = 0, peak = cash, maxDD = 0, ctx;
  const mk = new TickReplay(data.symbol, data, { latencyMs, jitterMs, commission, seed,
    onFill: (f) => { const s = f.order.side === 'buy' ? 1 : -1; pos += s * f.qty; cashUSD -= s * f.qty * f.price + f.fee; fees += f.fee; fills.push({ time: f.time, side: f.order.side, qty: f.qty, price: f.price, fee: +f.fee.toFixed(4), liquidity: f.liquidity, slippageBps: f.slippageBps, tag: f.order.tag }); strategy.onFill?.(f, ctx); },
    onOrder: (o, st, why) => { if (st !== 'accepted') orders.push({ id: o.id, side: o.side, qty: o.qty, filled: o.filled, type: o.type, status: st, reason: why, tag: o.tag }); } });
  const eq = () => cashUSD + pos * (mk.quote.last || 0);
  ctx = {
    get now() { return mk.clock; }, get nyTime() { return mk.info().nyTime; }, get quote() { return mk.quote; }, get position() { return pos; }, get cash() { return cashUSD; }, get equity() { return eq(); },
    bars: (sec = barSec, n = 200) => mk.bars(sec, n), news: () => mk.news(), tape: (n) => mk.tape(n),
    buy: (qty, o = {}) => mk.submit({ ...o, side: 'buy', qty }).id, sell: (qty, o = {}) => mk.submit({ ...o, side: 'sell', qty }).id, cancel: (id) => mk.cancel(id),
    openOrders: () => [...mk.orders.values()].map((o) => ({ id: o.id, side: o.side, qty: o.qty, filled: o.filled, type: o.type, limit: o.limit, stop: o.stop, state: o.state })),
    log: (...a) => logs.push(`${mk.info().nyTime} ${a.join(' ')}`),
  };
  const t0 = performance.now(); strategy.onStart?.(ctx);
  const T = data.trades, Q = data.quotes; let lastBar = null, newsSeen = 0;
  // walk event by event so the strategy reacts to every print/quote (with its orders still subject to latency)
  for (let kind; (kind = mk.next());) {
    const te = mk.clock;
    if (kind === 'trade') { const tr = T[mk.i - 1]; strategy.onTrade?.({ time: tr[0], price: tr[1], size: tr[2], exchange: tr[3], cond: tr[4] }, ctx); } else strategy.onQuote?.(mk.quote, ctx);
    const b = Math.floor(te / 1000 / barSec) * barSec;
    if (lastBar != null && b > lastBar && strategy.onBar) { const bars = mk.bars(barSec, 2), done = bars.find((x) => x.time === lastBar); if (done) strategy.onBar(done, ctx); }
    lastBar = b;
    if (strategy.onNews) { const n = mk.news(); while (newsSeen < n.length) strategy.onNews(n[newsSeen++], ctx); }
    const e = eq(); peak = Math.max(peak, e); maxDD = Math.max(maxDD, (peak - e) / peak);
  }
  mk.advanceTo(data.end); strategy.onEnd?.(ctx);
  const ms = performance.now() - t0, events = T.length + Q.length, final = eq();
  return { symbol: data.symbol, date: data.date, window: `${data.from}–${data.to} New York`, events, ms: Math.round(ms), eventsPerSec: Math.round(events / (ms / 1000)),
    startCash: cash, endEquity: +final.toFixed(2), pnl: +(final - cash).toFixed(2), returnPct: +((final / cash - 1) * 100).toFixed(4), fees: +fees.toFixed(2), maxDrawdownPct: +(maxDD * 100).toFixed(3),
    openPosition: pos, fills, orders, logs, assumptions: mk.info().execution };
}
