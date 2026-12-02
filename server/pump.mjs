// Pump mode: paper trading on REAL pump.fun launches with pump.fun's own mechanics.
//   launches   : PumpPortal websocket (free: new coins + migrations; with PUMPPORTAL_KEY also every trade)
//   live price : DexScreener (every few seconds); the curve reserves are rebuilt exactly from the price
//   execution  : delayed view → order planned like pump.fun's UI → lands after a random latency against the
//                TRUE curve (including every paper trader's open positions) → 1.25 % fee + priority/base fee,
//                slippage failures, dropped txs and sandwich attacks
// Coins are exposed to agents as opaque aliases (PUMP:XXXXXX). Names, tickers, links and descriptions are
// attacker-controlled text and never leave this module unless the caller proves it is the owner (reveal=true).
import crypto from 'node:crypto';
import { CURVE, stateFromPrice, clampCurve, priceOf, progressOf, realSolOf, mcapSolOf, withNet, planOrder, executePlan, EXEC_DEFAULTS, sampleLatency, pumpswapFeeBps, tokensForSol, solForSell, amm } from '../src/pump.js';
import { rng as mkRng } from '../src/sim.js';

const DS_TOKENS = 'https://api.dexscreener.com/tokens/v1/solana/';
const WSOL = 'So11111111111111111111111111111111111111112';
const B32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

export class PumpFeed {
  constructor({ fetch = globalThis.fetch, WebSocket = globalThis.WebSocket, log = () => {}, now = () => Date.now(), aliasSecret = 'nec', apiKey = '', pollMs = 2500, keep = 300, wsUrl = 'wss://pumpportal.fun/api/data' } = {}) {
    Object.assign(this, { fetch, WS: WebSocket, log, now, aliasSecret, apiKey, pollMs, keep, wsUrl });
    this.coins = new Map(); this.byMint = new Map(); this.subs = new Map(); this.hot = new Map(); this.rot = 0; this.started = false; this.ws = null; this.wsState = 'idle'; this.solUsd = null;
  }
  alias(mint) { const h = crypto.createHmac('sha256', this.aliasSecret).update(mint).digest(); let s = ''; for (let i = 0; i < 6; i++) s += B32[h[i] % 32]; return 'PUMP:' + s; }
  start() {
    if (this.started) return; this.started = true;
    this._connect(); this.timer = setInterval(() => this._poll().catch((e) => this.log('pump poll', e.message)), this.pollMs); this.timer.unref?.();
  }
  stop() { this.started = false; clearInterval(this.timer); clearTimeout(this._re); try { this.ws?.close(); } catch (e) {} }
  status() { return { websocket: this.wsState, tradesStream: !!this.apiKey, coins: this.coins.size, source: this.apiKey ? 'PumpPortal (launches + every trade)' : 'PumpPortal launches + DexScreener prices (~2-10 s old)' }; }

  // ---------------------------------------------------------------- inputs
  _connect() {
    if (!this.WS || !this.started) { this.wsState = this.WS ? 'stopped' : 'no websocket support'; return; }
    let ws; try { ws = new this.WS(this.wsUrl + (this.apiKey ? '?api-key=' + encodeURIComponent(this.apiKey) : '')); } catch (e) { this.wsState = 'error: ' + e.message; return; }
    this.ws = ws; this.wsState = 'connecting';
    ws.onopen = () => { this.wsState = 'open'; this._retry = 0; ws.send(JSON.stringify({ method: 'subscribeNewToken' })); ws.send(JSON.stringify({ method: 'subscribeMigration' }));
      if (this.apiKey && this.coins.size) ws.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [...this.coins.values()].map((c) => c.mint) })); };
    ws.onmessage = (e) => { let d; try { d = JSON.parse(typeof e.data === 'string' ? e.data : String(e.data)); } catch (x) { return; } this.ingest(d); };
    ws.onclose = () => { this.wsState = 'reconnecting'; if (!this.started) return; this._re = setTimeout(() => this._connect(), Math.min(30000, 1000 * 2 ** (this._retry = (this._retry || 0) + 1))); this._re.unref?.(); };
    ws.onerror = () => {};
  }
  /** one PumpPortal message (also used by tests) */
  ingest(d) {
    if (d.message || d.errors) { if (/only available|api key/i.test(d.message || '')) this.log('pumpportal:', d.message); return; }
    if (d.txType === 'create' && d.mint) return this._onCreate(d);
    if ((d.txType === 'buy' || d.txType === 'sell') && d.mint) return this._onTrade(d);
    if (/migrat/i.test(d.txType || '') && d.mint) { const c = this.byMint.get(d.mint) && this.coins.get(this.byMint.get(d.mint)); if (c) this._setStatus(c, 'migrating'); }
  }
  _onCreate(d) {
    if (d.pool && d.pool !== 'pump') return; // SOL curve only (pump.fun also has USDC/other quotes)
    if (this.byMint.has(d.mint)) return;
    const alias = this.alias(d.mint), t = this.now() / 1000;
    const c = { alias, mint: d.mint, curve: d.bondingCurveKey, creator: d.traderPublicKey, created: t, name: String(d.name || '').slice(0, 64), symbol: String(d.symbol || '').slice(0, 24), uri: String(d.uri || '').slice(0, 200),
      devBuyTokens: +d.initialBuy || 0, devSoldTokens: 0, status: 'curve', hist: [], pts: [], ath: 0, trades: 0, buys: 0, sells: 0, traders: new Set(), lastTrade: null, ds: null, updated: 0 };
    this.coins.set(alias, c); this.byMint.set(d.mint, alias);
    this._update(c, t, clampCurve({ vS: +d.vSolInBondingCurve || CURVE.VS0, vT: +d.vTokensInBondingCurve || CURVE.VT0 }), +d.solAmount || 0, true);
    if (this.apiKey && this.ws?.readyState === 1) this.ws.send(JSON.stringify({ method: 'subscribeTokenTrade', keys: [d.mint] }));
    this._prune();
  }
  _onTrade(d) {
    const c = this.coins.get(this.byMint.get(d.mint)); if (!c || c.status !== 'curve') return;
    const t = this.now() / 1000; c.trades++; d.txType === 'buy' ? c.buys++ : c.sells++; if (d.traderPublicKey) c.traders.add(d.traderPublicKey); c.lastTrade = t;
    if (d.txType === 'sell' && d.traderPublicKey === c.creator) c.devSoldTokens += +d.tokenAmount || 0;
    this._update(c, t, clampCurve({ vS: +d.vSolInBondingCurve, vT: +d.vTokensInBondingCurve }), +d.solAmount || 0);
  }
  _setStatus(c, st) { if (c.status === st) return; c.status = st; if (st === 'migrating') c.migratingSince = this.now() / 1000; this._push(c); }
  /** price/state update → history (for delayed views and bars) + subscribers */
  _update(c, t, state, volSol = 0, first = false) {
    const p = c.status === 'amm' ? state.quote / state.base : priceOf(state);
    c.state = state; c.updated = t; c.hist.push({ t, s: state, status: c.status }); if (c.hist.length > 400) c.hist.splice(0, c.hist.length - 400);
    if (!first || volSol) c.pts.push([t, p, volSol]); else c.pts.push([t, p, 0]); if (c.pts.length > 20000) c.pts.splice(0, c.pts.length - 20000);
    c.ath = Math.max(c.ath, p);
    if (c.status === 'curve' && progressOf(state) >= 0.9999) this._setStatus(c, 'migrating');
    this._push(c);
  }
  _push(c) { const subs = this.subs.get(c.alias); if (subs) for (const f of subs) f(c); }

  /** DexScreener: curve price (→ exact reserves) or PumpSwap pool reserves after graduation */
  async _poll() {
    const now = this.now() / 1000; for (const [a, until] of this.hot) if (until < now) this.hot.delete(a);
    const hot = [...this.hot.keys()].map((a) => this.coins.get(a)).filter(Boolean);
    const rest = [...this.coins.values()].filter((c) => !this.hot.has(c.alias)).sort((a, b) => b.created - a.created).slice(0, 90);
    const fresh = (c) => this.apiKey && c.status === 'curve' && c.lastTrade && now - c.lastTrade < 15; // trade stream is fresher
    const pick = hot.filter((c) => !fresh(c)).slice(0, 30);
    if (pick.length < 30 && rest.length) { const n = 30 - pick.length; for (let i = 0; i < Math.min(n, rest.length); i++) { const c = rest[(this.rot + i) % rest.length]; if (!fresh(c) && !pick.includes(c)) pick.push(c); } this.rot = (this.rot + n) % Math.max(1, rest.length); }
    if (!pick.length) return;
    const res = await this.fetch(DS_TOKENS + pick.map((c) => c.mint).join(','), { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error('DexScreener ' + res.status); const list = await res.json(); if (!Array.isArray(list)) return;
    const t = this.now() / 1000;
    for (const c of pick) {
      const pairs = list.filter((p) => p.baseToken?.address === c.mint && p.quoteToken?.address === WSOL);
      const swap = pairs.find((p) => p.dexId === 'pumpswap' && +p.liquidity?.base > 0 && +p.liquidity?.quote > 0), cur = pairs.find((p) => p.dexId === 'pumpfun');
      const pair = swap || cur; if (!pair) continue;
      if (+pair.priceUsd > 0 && +pair.priceNative > 0) this.solUsd = +pair.priceUsd / +pair.priceNative;
      const v = +pair.volume?.h24 || 0, dv = c.ds && v >= c.ds.vol24 ? v - c.ds.vol24 : 0;
      c.ds = { vol24: v, volH1Usd: +pair.volume?.h1 || 0, txM5: pair.txns?.m5 || null, txH1: pair.txns?.h1 || null, chgM5: pair.priceChange?.m5 ?? null, chgH1: pair.priceChange?.h1 ?? null, at: t };
      const volSol = this.solUsd ? dv / this.solUsd : 0;
      if (swap) { if (c.status !== 'amm') { c.status = 'amm'; c.pool = swap.pairAddress; } this._update(c, t, { base: +swap.liquidity.base, quote: +swap.liquidity.quote }, volSol); }
      else if (c.status === 'curve' && +cur.priceNative > 0) { const s = stateFromPrice(+cur.priceNative); if (!c.state || Math.abs(priceOf(s) / priceOf(c.state) - 1) > 1e-9 || volSol) this._update(c, t, s, volSol); else c.updated = t; }
    }
  }
  _prune() {
    if (this.coins.size <= this.keep) return;
    const now = this.now() / 1000, keepSet = new Set([...this.hot.keys(), ...this.subs.keys()]);
    const old = [...this.coins.values()].filter((c) => !keepSet.has(c.alias) && !c.pinned).sort((a, b) => a.created - b.created);
    for (const c of old.slice(0, this.coins.size - this.keep)) { this.coins.delete(c.alias); this.byMint.delete(c.mint); }
    void now;
  }

  /** coins worth remembering across restarts (held positions) */
  snapshot(aliases) { return [...aliases].map((a) => this.coins.get(a)).filter(Boolean).map((c) => ({ alias: c.alias, mint: c.mint, curve: c.curve, creator: c.creator, created: c.created, name: c.name, symbol: c.symbol, uri: c.uri, devBuyTokens: c.devBuyTokens, devSoldTokens: c.devSoldTokens, status: c.status, state: c.state, ath: c.ath })); }
  restore(list = []) {
    for (const x of list) { if (this.coins.has(x.alias)) continue; const c = { ...x, hist: [], pts: [], trades: 0, buys: 0, sells: 0, traders: new Set(), lastTrade: null, ds: null, updated: 0, pinned: true };
      this.coins.set(c.alias, c); this.byMint.set(c.mint, c.alias); if (c.state) this._update(c, this.now() / 1000, c.state, 0, true); this.hot.set(c.alias, this.now() / 1000 + 3600); }
  }
  // ---------------------------------------------------------------- outputs
  get(alias) { const c = this.coins.get(String(alias).toUpperCase()); if (!c) throw err(`unknown coin ${alias} (only coins launched while the server runs are tracked)`, 404); return c; }
  watch(alias, sec = 120) { this.hot.set(String(alias).toUpperCase(), this.now() / 1000 + sec); }
  pin(alias, on = true) { const c = this.coins.get(alias); if (c) c.pinned = on; }
  /** state as the agent sees it: `delayMs` old */
  view(alias, delayMs) {
    const c = this.get(alias); if (!c.hist.length) throw err(`no price for ${alias} yet`, 503); const target = this.now() / 1000 - delayMs / 1000;
    let h = c.hist[0], i = 0; for (; i < c.hist.length; i++) { if (c.hist[i].t <= target) h = c.hist[i]; else break; }
    // freshness: the newest entry stays valid until the last poll/trade that confirmed it
    const asOf = i >= c.hist.length ? Math.min(target, Math.max(h.t, c.updated)) : target;
    return { state: h.s, status: h.status, t: asOf, coin: c };
  }
  venue(c, status = c.status) { return status === 'amm' ? 'amm' : 'curve'; }
  feeOf(c, state = c.state, status = c.status, cfg = EXEC_DEFAULTS) { return status === 'amm' ? (cfg.ammFeeBps ?? pumpswapFeeBps(state.quote / state.base * CURVE.SUPPLY)) / 1e4 : CURVE.FEE; }
  priceFrom(state, status) { return status === 'amm' ? state.quote / state.base : priceOf(state); }

  /** numbers only, unless reveal (owner) */
  info(alias, { delayMs = 0, reveal = false, net = 0, solEur = null } = {}) {
    const v = this.view(alias, delayMs), c = v.coin, now = this.now() / 1000, st = v.status === 'amm' ? v.state : withNet(v.state, net);
    const p = this.priceFrom(st, v.status), mcap = p * CURVE.SUPPLY, r = (x, d = 4) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(d));
    const out = {
      symbol: c.alias, status: v.status, ageSec: Math.round(now - c.created), dataAgeSec: Math.round(now - v.t), priceSol: +p.toPrecision(6), mcapSol: r(mcap, 1), mcapEUR: solEur ? Math.round(mcap * solEur) : null,
      curvePct: v.status === 'curve' || v.status === 'migrating' ? r(progressOf(st) * 100, 2) : 100, curveSol: v.status === 'amm' ? null : r(realSolOf(st), 3), poolSol: v.status === 'amm' ? r(st.quote, 2) : null,
      athMcapSol: r(c.ath * CURVE.SUPPLY, 1), fromAthPct: c.ath ? r((p / c.ath - 1) * 100, 1) : null,
      devBuyPct: r(c.devBuyTokens / CURVE.SUPPLY * 100, 2), devSoldPct: this.apiKey ? r(c.devSoldTokens / Math.max(1, c.devBuyTokens) * 100, 1) : null,
      trades: this.apiKey ? { count: c.trades, buys: c.buys, sells: c.sells, traders: c.traders.size, lastTradeAgoSec: c.lastTrade ? Math.round(now - c.lastTrade) : null } : null,
      dex: c.ds ? { buysM5: c.ds.txM5?.buys ?? null, sellsM5: c.ds.txM5?.sells ?? null, buysH1: c.ds.txH1?.buys ?? null, sellsH1: c.ds.txH1?.sells ?? null, volH1Sol: this.solUsd ? r(c.ds.volH1Usd / this.solUsd, 2) : null, chgM5Pct: c.ds.chgM5, chgH1Pct: c.ds.chgH1 } : null,
      feePct: r(this.feeOf(c, v.state, v.status) * 100, 2),
    };
    if (reveal) Object.assign(out, { name: c.name, ticker: c.symbol, mint: c.mint, uri: c.uri, url: 'https://pump.fun/coin/' + c.mint });
    return out;
  }
  list({ sort = 'new', limit = 30, delayMs = 0, reveal = false, netOf = () => 0, solEur } = {}) {
    let cs = [...this.coins.values()].filter((c) => c.hist.length);
    const now = this.now() / 1000, info = (c) => this.info(c.alias, { delayMs, reveal, net: netOf(c.alias), solEur });
    if (sort === 'hot') cs.sort((a, b) => (b.ds?.volH1Usd || 0) + b.trades - ((a.ds?.volH1Usd || 0) + a.trades));
    else if (sort === 'mcap') cs.sort((a, b) => (b.pts.at(-1)?.[1] || 0) - (a.pts.at(-1)?.[1] || 0));
    else if (sort === 'graduating') cs = cs.filter((c) => c.status === 'curve').sort((a, b) => progressOf(b.state) - progressOf(a.state));
    else cs.sort((a, b) => b.created - a.created);
    void now; return cs.slice(0, Math.min(100, limit)).map(info);
  }
  /** bars in SOL per token from observed prices (delayed like the agent's view) */
  bars(alias, sec, { limit = 500, delayMs = 0 } = {}) {
    const c = this.get(alias), cut = this.now() / 1000 - delayMs / 1000, out = [];
    for (const [t, p, v] of c.pts) {
      if (t > cut) break; const b = Math.floor(t / sec) * sec, last = out[out.length - 1];
      if (last && last.time === b) { last.high = Math.max(last.high, p); last.low = Math.min(last.low, p); last.close = p; last.volume += v; }
      else out.push({ time: b, open: last ? last.close : p, high: Math.max(p, last ? last.close : p), low: Math.min(p, last ? last.close : p), close: p, volume: v });
    }
    return out.slice(-limit);
  }
  /** quote stream (delayed view) for the hub */
  stream(alias, emit, { delayMs = 0, netOf = () => 0 } = {}) {
    const c = this.get(alias); this.watch(alias, 600); this.start();
    const fire = () => { try { const v = this.view(alias, delayMs), st = v.status === 'amm' ? v.state : withNet(v.state, netOf(alias)), p = this.priceFrom(st, v.status);
      emit({ symbol: alias, time: v.t, last: p, bid: p, ask: p, ccy: 'SOL', size: 0, feed: 'live', amm: true, liquidity: v.status === 'amm' ? st.quote : realSolOf(st) + CURVE.VS0, feeBps: this.feeOf(c, v.state, v.status) * 1e4, venue: { name: v.status === 'amm' ? 'PumpSwap' : 'pump.fun curve', feeSource: v.status === 'amm' ? 'PumpSwap tier (approx.)' : 'pump.fun 1.25 %' }, pump: { status: v.status, curvePct: +(progressOf(st) * 100).toFixed(2) } }); } catch (e) {} };
    const f = () => { const t = setTimeout(fire, delayMs); t.unref?.(); };
    if (!this.subs.has(alias)) this.subs.set(alias, new Set()); this.subs.get(alias).add(f); fire();
    const keep = setInterval(() => this.watch(alias, 600), 60000); keep.unref?.();
    return () => { this.subs.get(alias)?.delete(f); clearInterval(keep); };
  }
}

/**
 * Executes PUMP: orders like the real thing: planned from the agent's delayed view, landing after a random
 * latency against the true (current) curve. Orders in flight cannot be canceled — just like a sent transaction.
 */
export class PumpVenue {
  constructor({ feed, broker, solEur, log = () => {}, seed = Date.now() % 1e9, cfg = {}, setTimer = (f, ms) => { const t = setTimeout(f, ms); t.unref?.(); return t; } } = {}) {
    Object.assign(this, { feed, broker, solEur, log, setTimer }); this.cfg = { ...EXEC_DEFAULTS, ...cfg, landRate: { ...EXEC_DEFAULTS.landRate, ...(cfg.landRate || {}) } }; this.rng = mkRng(seed); this.inflight = new Set();
    for (const a of Object.values(broker.accounts)) for (const o of a.orders.filter((x) => x.venue === 'pump' && x.status === 'submitted')) broker.externalFail(a.id, o.id, 'failed', 'server restarted while the transaction was in flight', 0);
  }
  /** net tokens all paper accounts hold in a coin (their buys stay in the curve until sold) */
  net(alias) { let n = 0; for (const a of Object.values(this.broker.accounts)) n += a.positions[alias]?.qty || 0; return n; }
  config(patch) {
    if (patch) { for (const k of Object.keys(EXEC_DEFAULTS)) if (patch[k] != null) this.cfg[k] = typeof EXEC_DEFAULTS[k] === 'object' && EXEC_DEFAULTS[k] ? { ...this.cfg[k], ...patch[k] } : +patch[k]; }
    return { ...this.cfg, note: 'Latency, landing and sandwich numbers are model assumptions, not measurements. Curve math and fees follow pump.fun.' };
  }
  /** o: {symbol, side, sol | notional(EUR) | qty(tokens) | pct, slippagePct, priorityFeeSol, protect, note} */
  submit(a, o, { check } = {}) {
    const alias = String(o.symbol).toUpperCase(), c = this.feed.get(alias), side = String(o.side || '').toLowerCase();
    if (!['buy', 'sell'].includes(side)) throw err('side must be buy or sell');
    if (o.type && o.type !== 'market') throw err('pump.fun only has market swaps (buy/sell with slippage). Limit/stop/brackets would need a trading bot — not simulated.');
    if (o.tp != null || o.sl != null) throw err('no take-profit/stop-loss on pump.fun — watch the coin and sell yourself');
    const v = this.feed.view(alias, this.cfg.viewDelayMs);
    if (v.status === 'migrating') return this._reject(a, o, alias, side, 'coin is migrating from the curve to PumpSwap — trading paused');
    const venue = this.feed.venue(c, v.status), viewState = venue === 'amm' ? v.state : withNet(v.state, this.net(alias)), fee = this.feed.feeOf(c, v.state, v.status, this.cfg);
    const slip = Math.max(0.1, Math.min(100, +(o.slippagePct ?? o.slip ?? this.cfg.slippagePct))), prio = Math.max(0, Math.min(0.05, +(o.priorityFeeSol ?? o.prio ?? this.cfg.priorityFeeSol))), protect = !!o.protect;
    const solEur = this.solEur(), pos = a.positions[alias]?.qty || 0;
    let plan;
    if (side === 'buy') {
      let sol = o.sol != null ? +o.sol : o.notional != null ? +o.notional / solEur : o.qty != null ? null : null;
      if (sol == null && o.qty != null) { const p = this.feed.priceFrom(viewState, v.status); sol = +o.qty * p * (1 + fee); }
      if (!(sol > 0)) throw err('buy needs sol (SOL to spend), notional (EUR) or qty (tokens)');
      plan = planOrder(viewState, { side, sol, slippagePct: slip }, venue, fee);
      if (plan.error) return this._reject(a, o, alias, side, plan.error);
      plan.venueAt = venue;
      const worst = (plan.maxSolCost + 0.000005 + prio + (protect ? this.cfg.protectTipSol : 0)) * solEur;
      if (worst > a.cash + 1e-6) return this._reject(a, o, alias, side, `not enough cash: worst case ${worst.toFixed(2)} ${a.base} incl. slippage`);
    } else {
      if (!(pos > 0)) return this._reject(a, o, alias, side, 'nothing to sell (no shorting on pump.fun)');
      let tokens = o.pct != null ? pos * Math.min(100, +o.pct) / 100 : o.qty != null ? Math.min(+o.qty, pos) : o.sol != null ? null : pos;
      if (tokens == null) { const p = this.feed.priceFrom(viewState, v.status); tokens = Math.min(pos, +o.sol / (p * (1 - fee))); }
      if (!(tokens > 0)) throw err('sell needs qty (tokens), pct or sol');
      plan = planOrder(viewState, { side, tokens, slippagePct: slip }, venue, fee); plan.venueAt = venue;
    }
    const px = this.feed.priceFrom(viewState, v.status), why = check ? check(plan.amount, px) : null;
    if (why) return this._reject(a, o, alias, side, 'risk: ' + why);
    const ord = this.broker.addPending(a.id, { symbol: alias, side, qty: plan.amount, type: 'market', venue: 'pump', note: o.note,
      pump: { venue, solIn: side === 'buy' ? plan.expectedSol : undefined, maxSolCost: plan.maxSolCost, minSolOutput: plan.minSolOutput, expectedSol: plan.expectedSol, slippagePct: slip, priorityFeeSol: prio, protect, viewPrice: px, viewAgeSec: +(this.feed.now() / 1000 - v.t).toFixed(1) } });
    const latency = sampleLatency(this.rng, this.cfg, protect), rec = { alias, side, id: ord.id };
    this.inflight.add(rec);
    this.setTimer(() => { this.inflight.delete(rec); this._land(a.id, ord.id, alias, plan, { prio, protect, latency }); }, latency);
    return ord;
  }
  _reject(a, o, alias, side, reason) { return this.broker.addPending(a.id, { symbol: alias, side, qty: 0, type: 'market', venue: 'pump', note: o.note, status: 'rejected', reason }); }
  _land(accountId, orderId, alias, plan, { prio, protect, latency }) {
    let c, truth, status; try { c = this.feed.get(alias); truth = c.state; status = c.status; } catch (e) { return this.broker.externalFail(accountId, orderId, 'failed', e.message, 0); }
    if (status === 'migrating') return this.broker.externalFail(accountId, orderId, 'failed', 'coin started migrating while your tx was in flight', (0.000005 + prio) * this.solEur());
    const venue = this.feed.venue(c, status);
    if (venue !== plan.venueAt && plan.venueAt) return this.broker.externalFail(accountId, orderId, 'failed', 'pool changed (graduated) while in flight', 0);
    const net = this.net(alias), state = venue === 'amm' ? truth : withNet(truth, net), fee = this.feed.feeOf(c, truth, status, this.cfg);
    const r = executePlan(plan, state, { rng: this.rng, cfg: this.cfg, prioSol: prio, protect, venue, fee }), solEur = this.solEur();
    if (r.status !== 'filled') { this.log(`pump ${alias}: ${r.status} — ${r.reason}`); return this.broker.externalFail(accountId, orderId, r.status === 'dropped' ? 'expired' : 'failed', r.reason, r.netFee * solEur, { latencyMs: Math.round(latency), networkSol: r.netFee }); }
    return this.broker.externalFill(accountId, orderId, { qty: r.tokens, price: r.avgPrice, ccy: 'SOL', time: this.feed.now() / 1000, feeBps: fee * 1e4, netFee: r.netFee,
      extra: { latencyMs: Math.round(latency), sol: +r.sol.toFixed(6), sandwichSol: +r.sandwichSol.toFixed(6), venue, priorityFeeSol: prio, protect } });
  }
}

export { tokensForSol, solForSell, amm };
