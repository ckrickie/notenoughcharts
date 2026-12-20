// Paper-trading broker: accounts, orders (market/limit/stop/stop-limit, brackets), fills against
// live bid/ask with fees and slippage, multi-currency P&L, shorts, leverage limits, stats.
// Pure JS with no I/O: the server and the browser persist it with toJSON()/fromJSON().
import { buildReport, closedTrades } from './report.js';

// DEX pool addresses are case-sensitive (Solana base58) — everything else is upper-cased
const normSym = (s) => { s = String(s || '').trim(); const m = s.match(/^dex:([^:]+):(.+)$/i); return m ? `DEX:${m[1].toLowerCase()}:${/^0x/i.test(m[2]) ? m[2].toLowerCase() : m[2]}` : s.toUpperCase(); };
const r6 = (x) => Math.abs(x) >= 0.01 || x === 0 ? Math.round(x * 1e6) / 1e6 : +x.toPrecision(8);
const r2 = (x) => Math.round(x * 100) / 100;
const rid = (p) => p + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);

const newToken = () => 'tok_' + Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');

export const ORDER_TYPES = ['market', 'limit', 'stop', 'stop_limit'];

export class PaperBroker {
  /**
   * @param {object} o
   * @param {(ccy:string, base:string)=>number} [o.fx] units of `base` per 1 unit of `ccy`
   * @param {(evt:object)=>void} [o.onEvent] receives {type:'fill'|'order'|'account', ...}
   * @param {()=>number} [o.now] seconds
   */
  constructor({ fx = () => 1, onEvent = () => {}, now = () => Date.now() / 1000 } = {}) {
    this.fx = fx; this.onEvent = onEvent; this.now = now;
    this.accounts = {}; this.quotes = {}; this.dirty = false;
  }

  // ---------------------------------------------------------------- accounts
  createAccount({ name, cash = 100000, base = 'EUR', feeBps = 5, minFee = 1, slippageBps = 2, allowShort = true, leverage = 1, venueFees = true, id, token } = {}) {
    if (!name || !/^[\w .\-]{1,40}$/.test(name)) throw err('name must be 1–40 letters, digits, spaces, dots, dashes or underscores');
    if (Object.values(this.accounts).some((a) => a.name.toLowerCase() === name.toLowerCase())) throw err(`account "${name}" already exists`);
    cash = +cash; if (!(cash > 0)) throw err('cash must be > 0');
    const a = {
      id: id || rid('acc_'), token: token || newToken(), name, base: String(base).toUpperCase(), created: this.now(),
      initial: cash, cash, positions: {}, orders: [], fills: [], equity: [],
      settings: { feeBps: +feeBps, minFee: +minFee, slippageBps: +slippageBps, allowShort: !!allowShort, leverage: Math.max(1, +leverage || 1), venueFees: venueFees !== false },
      realized: 0, fees: 0, peak: cash, maxDD: 0,
    };
    this.accounts[a.id] = a; this.dirty = true; this._snap(a, true);
    this.onEvent({ type: 'account', account: a.id, action: 'created' });
    return a;
  }
  get(id) { const a = Object.hasOwn(this.accounts, id) ? this.accounts[id] : Object.values(this.accounts).find((x) => x.name.toLowerCase() === String(id).toLowerCase()); if (!a) throw err('unknown account ' + id, 404); return a; }
  auth(id, token) { const a = this.get(id); if (!token || a.token !== token) throw err('wrong or missing account token', 401); return a; }
  deleteAccount(id) { const a = this.get(id); delete this.accounts[a.id]; this.dirty = true; }
  reset(id, cash) {
    const a = this.get(id); const c = cash != null ? +cash : a.initial;
    Object.assign(a, { initial: c, cash: c, positions: {}, orders: [], fills: [], equity: [], realized: 0, fees: 0, peak: c, maxDD: 0, created: this.now() });
    this._snap(a, true); this.dirty = true; this.onEvent({ type: 'account', account: a.id, action: 'reset' });
    return this.summary(a.id);
  }

  // ---------------------------------------------------------------- market data
  /** Feed a quote {symbol, bid, ask, last, time, ccy}. Triggers fills. Returns fills. */
  onQuote(q) {
    if (!q || !q.symbol) return [];
    const bid = q.bid ?? q.last, ask = q.ask ?? q.last;
    if (!(bid > 0) || !(ask > 0)) return [];
    const prev = this.quotes[q.symbol];
    const { size, ...extra } = q; // keep pool liquidity, token taxes and sellability for AMM tokens
    const quote = this.quotes[q.symbol] = { ...extra, symbol: q.symbol, bid, ask, last: q.last ?? (bid + ask) / 2, time: q.time ?? this.now(), ccy: q.ccy || prev?.ccy || 'USD' };
    const fills = [];
    for (const a of Object.values(this.accounts)) {
      if (!a.orders.length && !a.positions[q.symbol]) continue;
      for (const o of a.orders.filter((x) => x.symbol === q.symbol && x.status === 'open')) { const f = this._try(a, o, quote); if (f) fills.push(f); }
      this._expireDay(a, quote);
      this._snap(a);
    }
    return fills;
  }
  quote(symbol) { return this.quotes[symbol]; }

  // ---------------------------------------------------------------- orders
  /**
   * order: {symbol, side:'buy'|'sell', qty | notional, type, limit, stop, tif:'gtc'|'day'|'ioc', tp, sl, reduceOnly, note}
   * notional is in the account base currency.
   */
  place(accountId, o) {
    const a = this.get(accountId);
    const symbol = normSym(o.symbol); if (!symbol) throw err('symbol required');
    const side = String(o.side || '').toLowerCase(); if (!['buy', 'sell'].includes(side)) throw err('side must be buy or sell');
    const type = String(o.type || (o.limit != null && o.stop != null ? 'stop_limit' : o.limit != null ? 'limit' : o.stop != null ? 'stop' : 'market')).toLowerCase();
    if (!ORDER_TYPES.includes(type)) throw err('type must be one of ' + ORDER_TYPES.join(', '));
    const limit = o.limit != null ? +o.limit : null, stop = o.stop != null ? +o.stop : null;
    if ((type === 'limit' || type === 'stop_limit') && !(limit > 0)) throw err('limit price required');
    if ((type === 'stop' || type === 'stop_limit') && !(stop > 0)) throw err('stop price required');
    const q = this.quotes[symbol];
    let qty = o.qty != null ? +o.qty : null;
    if (qty == null && o.notional != null) {
      const px = limit ?? stop ?? (q ? (side === 'buy' ? q.ask : q.bid) : null);
      if (!px) throw err('no price yet for ' + symbol + ' — request a quote first or pass qty');
      qty = +o.notional / (px * this.fx(q?.ccy || 'USD', a.base));
      qty = qty >= 1 ? Math.floor(qty * 1e4) / 1e4 : r6(qty);
    }
    if (!(qty > 0)) throw err('qty (or notional) must be > 0');
    const tif = String(o.tif || 'gtc').toLowerCase(); if (!['gtc', 'day', 'ioc'].includes(tif)) throw err('tif must be gtc, day or ioc');
    const order = {
      id: rid('ord_'), symbol, side, qty: r6(qty), filled: 0, type, limit, stop, tif, status: 'open', triggered: false,
      created: this.now(), reduceOnly: !!o.reduceOnly, note: o.note ? String(o.note).slice(0, 200) : undefined,
      tp: o.tp != null ? +o.tp : undefined, sl: o.sl != null ? +o.sl : undefined, oco: o.oco, parent: o.parent,
    };
    const pre = this._precheck(a, order); if (pre) { order.status = 'rejected'; order.reason = pre; this._remember(a, order); this.onEvent({ type: 'order', account: a.id, order }); return order; }
    a.orders.push(order); this.dirty = true;
    this.onEvent({ type: 'order', account: a.id, order });
    if (q) this._try(a, order, q);
    if (order.status === 'open' && tif === 'ioc') { this._close(a, order, 'canceled', 'IOC not fillable'); }
    if (order.status === 'open' && !q) order.waiting = 'no quote yet — fills on the next price update';
    this._snap(a);
    return order;
  }
  // ---------------------------------------------------------------- orders executed elsewhere (pump.fun venue, …)
  /** record an order that another venue executes; status 'submitted' (in flight, not cancelable) or 'rejected' */
  addPending(accountId, o) {
    const a = this.get(accountId);
    const order = { id: o.id || rid('ord_'), symbol: o.symbol, side: o.side, qty: r6(o.qty || 0), filled: 0, type: o.type || 'market', tif: o.tif || 'ioc', status: o.status || 'submitted', created: this.now(), venue: o.venue, note: o.note ? String(o.note).slice(0, 200) : undefined, ...(o.pump ? { pump: o.pump } : {}), ...(o.reason ? { reason: o.reason } : {}), ...(o.fields || {}) };
    if (order.status === 'submitted') a.orders.push(order); else this._remember(a, order);
    this.dirty = true; this.onEvent({ type: 'order', account: a.id, order }); return order;
  }
  externalFill(accountId, orderId, { qty, price, ccy, time, feeBps, netFee = 0, extra }) {
    const a = this.get(accountId), o = a.orders.find((x) => x.id === orderId); if (!o) return null;
    o.qty = r6(qty); o.filled = 0;
    return this._fill(a, o, price, { ccy, time: time ?? this.now(), last: price, bid: price, ask: price, feeBps, netFee, forceVenue: true, extra });
  }
  /** one partial fill of a venue order that stays open (stocks fill in pieces against displayed size) */
  externalPartial(accountId, orderId, { qty, price, ccy, time, netFee = 0, extra }) {
    const a = this.get(accountId), o = a.orders.find((x) => x.id === orderId); if (!o) return null;
    const shadow = { id: o.id, symbol: o.symbol, side: o.side, qty: r6(qty), filled: 0, type: o.type, note: o.note, venue: o.venue };
    const f = this._fill(a, shadow, price, { ccy, time: time ?? this.now(), last: price, bid: price, ask: price, feeBps: 0, netFee, forceVenue: true, extra });
    a.history = a.history.filter((x) => x !== shadow);
    o.avgFill = r6(((o.avgFill || 0) * o.filled + qty * price) / (o.filled + qty)); o.filled = r6(o.filled + qty);
    if (o.filled >= o.qty - 1e-9) { o.status = 'filled'; o.filledAt = time; a.orders = a.orders.filter((x) => x !== o); this._remember(a, o); } else o.status = 'partial';
    this.dirty = true; this.onEvent({ type: 'order', account: a.id, order: o }); return f;
  }
  /** a venue order that did not fill; `cost` (account currency) is still charged, e.g. network fees of a failed tx */
  externalFail(accountId, orderId, status, reason, cost = 0, extra) {
    const a = this.get(accountId), o = a.orders.find((x) => x.id === orderId); if (!o) return null;
    if (cost > 0) { a.cash = r2(a.cash - cost); a.fees = r2(a.fees + cost); o.cost = r2(cost); }
    if (extra) o.result = extra;
    this._close(a, o, status, reason); this._snap(a, true); return o;
  }
  order(accountId, orderId) { const a = this.get(accountId); return a.orders.find((x) => x.id === orderId) || (a.history || []).find((x) => x.id === orderId) || null; }
  cancel(accountId, orderId) {
    const a = this.get(accountId);
    // orders working at an external venue (tick replay, pump) are canceled by that venue, with its latency
    const list = orderId === 'all' ? a.orders.filter((o) => o.status === 'open' && !o.venue) : a.orders.filter((o) => o.id === orderId && o.status === 'open' && !o.venue);
    if (!list.length && orderId !== 'all') throw err('no open order ' + orderId, 404);
    for (const o of list) this._close(a, o, 'canceled');
    return list.length;
  }
  /** Close one or all positions at market. */
  closePosition(accountId, symbol) {
    const a = this.get(accountId); const syms = symbol && symbol !== 'all' ? [normSym(symbol)] : Object.keys(a.positions);
    const out = [];
    for (const s of syms) {
      const p = a.positions[s]; if (!p || !p.qty) continue;
      for (const o of a.orders.filter((x) => x.symbol === s && x.status === 'open')) this._close(a, o, 'canceled', 'position closed');
      out.push(this.place(a.id, { symbol: s, side: p.qty > 0 ? 'sell' : 'buy', qty: Math.abs(p.qty), type: 'market', reduceOnly: true, note: 'close' }));
    }
    return out;
  }

  _precheck(a, o) {
    const p = a.positions[o.symbol]; const pos = p?.qty || 0;
    const delta = o.side === 'buy' ? o.qty : -o.qty;
    if (o.reduceOnly && (pos === 0 || Math.sign(delta) === Math.sign(pos) || Math.abs(delta) > Math.abs(pos) + 1e-9)) return 'reduce-only order would not reduce the position';
    if (!a.settings.allowShort && pos + delta < -1e-9) return 'short selling is disabled for this account';
    return null;
  }
  _buyingPowerOk(a, o, px, q) {
    const fx = this.fx(q.ccy, a.base), pos = a.positions[o.symbol]?.qty || 0, delta = o.side === 'buy' ? o.qty : -o.qty;
    if (Math.abs(pos + delta) <= Math.abs(pos) + 1e-12) return true; // reducing exposure is always allowed
    const s = this.summary(a.id, true);
    const grossAfter = s.gross - Math.abs(pos * (q.last ?? px) * fx) + Math.abs((pos + delta) * px * fx);
    return grossAfter <= Math.max(0, s.equity) * a.settings.leverage + 1e-6 && (a.settings.leverage > 1 || o.side === 'sell' || o.qty * px * fx * (1 + a.settings.feeBps / 1e4) <= a.cash + Math.max(0, -pos) * px * fx + 1e-6);
  }
  _try(a, o, q) {
    if (o.status !== 'open') return null;
    const buy = o.side === 'buy', mkt = buy ? q.ask : q.bid;
    if (!buy && q.canSell === false) { this._close(a, o, 'rejected', 'honeypot: this token cannot be sold (transaction reverted)'); return null; }
    if (q.amm && !(q.liquidity >= 250)) { this._close(a, o, 'rejected', 'pool liquidity unknown right now — cannot price the swap'); return null; }
    if (!buy && (q.liquidity || q.amm) && (a.positions[o.symbol]?.qty || 0) - o.qty < -1e-9) { this._close(a, o, 'rejected', 'cannot short a token that only trades on an AMM pool'); return null; }
    if ((o.type === 'stop' || o.type === 'stop_limit') && !o.triggered) {
      if (buy ? q.ask >= o.stop : q.bid <= o.stop) { o.triggered = true; o.triggeredAt = q.time; } else return null;
    }
    let px;
    if (o.type === 'market' || o.type === 'stop') px = mkt;
    else { // limit / triggered stop_limit
      if (buy ? q.ask > o.limit : q.bid < o.limit) return null;
      px = buy ? Math.min(o.limit, q.ask) : Math.max(o.limit, q.bid);
    }
    if (o.type === 'market' || o.type === 'stop') { const s = a.settings.slippageBps / 1e4; px = buy ? px * (1 + s) : px * (1 - s); }
    if (q.liquidity > 0) { // constant-product pool: the bigger the order vs. liquidity, the worse the average price
      const imp = 1 + (o.qty - o.filled) * px / q.liquidity; px = buy ? px * imp : px / imp; o.impactBps = +((imp - 1) * 1e4).toFixed(1);
      if (o.limit != null && (o.type === 'limit' || o.type === 'stop_limit') && (buy ? px > o.limit : px < o.limit)) return null;
    }
    px = px >= 1 ? r6(px) : +px.toPrecision(8);
    if (!this._buyingPowerOk(a, o, px, q)) { this._close(a, o, 'rejected', 'insufficient buying power'); return null; }
    return this._fill(a, o, px, q);
  }
  _fill(a, o, px, q) {
    const fx = this.fx(q.ccy, a.base), qty = o.qty - o.filled, signed = o.side === 'buy' ? qty : -qty;
    const notional = qty * px * fx, tax = notional * ((o.side === 'buy' ? q.taxBuy : q.taxSell) || 0);
    // venue fee (real exchange/pool fee carried by the quote) replaces the account's generic fee; DEX swaps also pay the network
    const venue = q.feeBps != null && (q.forceVenue || a.settings.venueFees !== false);
    const trading = venue ? notional * q.feeBps / 1e4 : Math.max(a.settings.minFee, notional * a.settings.feeBps / 1e4);
    const network = venue && q.netFee ? q.netFee * fx : 0;
    const fee = r2(trading + network + tax);
    const p = a.positions[o.symbol] || (a.positions[o.symbol] = { symbol: o.symbol, qty: 0, avg: 0, avgFx: fx, ccy: q.ccy, realized: 0, opened: q.time });
    let realized = 0;
    if (p.qty === 0 || Math.sign(p.qty) === Math.sign(signed)) { // open / add
      const nq = p.qty + signed;
      p.avgFx = (Math.abs(p.qty) * p.avgFx + qty * fx) / Math.abs(nq);
      p.avg = (Math.abs(p.qty) * p.avg + qty * px) / Math.abs(nq); p.qty = r6(nq);
      if (Math.abs(nq) === qty) p.opened = q.time;
    } else { // reduce / close / flip
      const closeQty = Math.min(qty, Math.abs(p.qty)), dir = Math.sign(p.qty);
      realized = dir * closeQty * (px * fx - p.avg * p.avgFx);
      p.qty = r6(p.qty + signed);
      if (Math.abs(p.qty) < 1e-9) p.qty = 0;
      if (p.qty !== 0 && Math.sign(p.qty) !== dir) { p.avg = px; p.avgFx = fx; p.opened = q.time; }
    }
    realized = r2(realized); p.realized = r2(p.realized + realized); a.realized = r2(a.realized + realized);
    a.cash = r2(a.cash - signed * px * fx - fee); a.fees = r2(a.fees + fee);
    o.filled = o.qty; o.avgFill = px; o.status = 'filled'; o.filledAt = q.time;
    const fill = { id: rid('fil_'), order: o.id, symbol: o.symbol, side: o.side, qty, price: px, fee, realized, fx: r6(fx), ccy: q.ccy, time: q.time, note: o.note, positionAfter: p.qty, ...(tax ? { tax: r2(tax) } : {}), ...(venue ? { costs: { venueFee: r2(trading), feeBps: q.feeBps, network: r2(network), tax: r2(tax), ...(o.impactBps ? { impactBps: o.impactBps } : {}), ...(q.extra || {}) } } : o.impactBps ? { costs: { impactBps: o.impactBps } } : {}) };
    a.fills.push(fill); if (a.fills.length > 5000) a.fills.splice(0, a.fills.length - 5000);
    if (p.qty === 0) delete a.positions[o.symbol];
    this._remember(a, o); a.orders = a.orders.filter((x) => x !== o);
    // OCO siblings and bracket children
    if (o.oco) for (const s of a.orders.filter((x) => x.oco === o.oco && x.status === 'open')) this._close(a, s, 'canceled', 'OCO sibling filled');
    if ((o.tp || o.sl) && !o.parent) {
      const oco = rid('oco_'), side = o.side === 'buy' ? 'sell' : 'buy';
      if (o.tp) this.place(a.id, { symbol: o.symbol, side, qty, type: 'limit', limit: o.tp, reduceOnly: true, oco, parent: o.id, note: 'take profit' });
      if (o.sl) this.place(a.id, { symbol: o.symbol, side, qty, type: 'stop', stop: o.sl, reduceOnly: true, oco, parent: o.id, note: 'stop loss' });
    }
    this.dirty = true; this._snap(a, true);
    this.onEvent({ type: 'fill', account: a.id, fill });
    return fill;
  }
  _close(a, o, status, reason) {
    o.status = status; if (reason) o.reason = reason; o.closedAt = this.now();
    a.orders = a.orders.filter((x) => x !== o); this._remember(a, o); this.dirty = true;
    this.onEvent({ type: 'order', account: a.id, order: o });
  }
  _remember(a, o) { a.history = a.history || []; a.history.push(o); if (a.history.length > 2000) a.history.splice(0, a.history.length - 2000); }
  _expireDay(a, q) {
    const day = Math.floor(q.time / 86400);
    for (const o of a.orders.filter((x) => x.tif === 'day' && x.status === 'open')) if (Math.floor(o.created / 86400) < day) this._close(a, o, 'expired', 'day order expired');
  }

  // ---------------------------------------------------------------- reporting
  summary(id, light = false) {
    const a = this.get(id); let mv = 0, gross = 0, upnl = 0; const positions = [];
    for (const p of Object.values(a.positions)) {
      const q = this.quotes[p.symbol], px = q ? (p.qty > 0 ? q.bid : q.ask) : p.avg, fx = q ? this.fx(q.ccy, a.base) : p.avgFx;
      const value = p.qty * px * fx, u = p.qty * (px * fx - p.avg * p.avgFx);
      mv += value; gross += Math.abs(value); upnl += u;
      if (!light) positions.push({ symbol: p.symbol, qty: p.qty, avg: r6(p.avg), price: r6(px), ccy: p.ccy, value: r2(value), unrealized: r2(u), unrealizedPct: r2(100 * u / Math.abs(p.qty * p.avg * p.avgFx || 1)), realized: p.realized, opened: p.opened, stale: !q });
    }
    const equity = a.cash + mv;
    if (light) return { equity, gross };
    // a round trip runs from flat to flat and counts as won only if it beats all of its fees, entry included
    const trips = closedTrades(a.fills).closed.filter((t) => !t.partial), won = trips.filter((t) => t.pnl > 0).length;
    return {
      id: a.id, name: a.name, base: a.base, cash: r2(a.cash), equity: r2(equity), initial: a.initial, returnPct: r2(100 * (equity / a.initial - 1)),
      unrealized: r2(upnl), realized: a.realized, fees: a.fees, exposure: r2(gross), leverageUsed: r2(gross / Math.max(equity, 1e-9)),
      buyingPower: r2(Math.max(0, equity * a.settings.leverage - gross)), maxDrawdownPct: r2(a.maxDD * 100),
      trades: a.fills.length, roundTrips: trips.length, winRatePct: trips.length ? r2(100 * won / trips.length) : null,
      positions, openOrders: a.orders.map(pub), settings: a.settings, created: a.created,
    };
  }
  _snap(a, force) {
    const { equity } = this.summary(a.id, true);
    if (equity > a.peak) a.peak = equity; const dd = a.peak > 0 ? (a.peak - equity) / a.peak : 0; if (dd > a.maxDD) a.maxDD = dd;
    const t = this.now(), last = a.equity[a.equity.length - 1];
    if (force || !last || t - last.t >= 60) { a.equity.push({ t: Math.round(t), v: r2(equity) }); if (a.equity.length > 10000) a.equity.splice(0, a.equity.length - 10000); this.dirty = true; }
    else last.v = r2(equity);
  }
  orders(id, status = 'open') {
    const a = this.get(id); const all = [...(a.history || []), ...a.orders];
    return (status === 'all' ? all : all.filter((o) => o.status === status)).slice(-500).map(pub);
  }
  fills(id, limit = 50) { return this.get(id).fills.slice(-limit); }
  equityCurve(id) { return this.get(id).equity; }
  /** Closed-trade statistics and an edge-or-luck verdict. `tests`: accounts competing (default: all of them). */
  report(id, { tests, trades = 0 } = {}) { const a = this.get(id); return this._report(a, this.summary(a.id), tests ?? Object.keys(this.accounts).length, trades); }
  _report(a, summary, tests, list = 0) { return buildReport({ fills: a.fills, summary, peak: a.peak, tests, historyFull: a.fills.length < 5000, list }); }
  /** Ranked by return, which rewards luck; `edge` says whether a result clears the bar for `tests` competing accounts. */
  leaderboard({ tests } = {}) {
    const k = tests ?? Object.keys(this.accounts).length;
    return Object.values(this.accounts).map((a) => {
      const s = this.summary(a.id), e = this._report(a, s, k).edge;
      return { id: a.id, name: a.name, base: a.base, equity: s.equity, returnPct: s.returnPct, maxDrawdownPct: s.maxDrawdownPct, trades: s.trades, winRatePct: s.winRatePct, positions: s.positions.length, edge: { verdict: e.verdict, closedTrades: e.trades, tStat: e.tStat, tNeeded: e.tNeeded } };
    }).sort((x, y) => y.returnPct - x.returnPct);
  }
  list() { return Object.values(this.accounts).map((a) => ({ id: a.id, name: a.name, base: a.base, created: a.created })); }

  toJSON() { return { v: 1, accounts: this.accounts, quotes: this.quotes }; }
  load(json) { if (json?.accounts) this.accounts = json.accounts; if (json?.quotes) this.quotes = json.quotes; return this; }
}

const pub = (o) => { const { oco, ...rest } = o; return rest; };
function err(msg, status = 400) { const e = new Error(msg); e.status = status; return e; }
