#!/usr/bin/env node
// NotEnoughCharts server: serves the chart app, streams market data and runs a paper-trading
// broker with a small REST API that AI agents (e.g. OpenClaw) can use. Node 22+, no dependencies.
//
//   node server/server.mjs [--port 8787] [--host 127.0.0.1] [--data ./data]
//   env: TWELVEDATA_KEY, FINNHUB_KEY (both optional)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FeedHub, FeedError, IV_SEC } from './feeds.mjs';
import { PaperBroker } from '../src/paper.js';
import { INDICATORS, BY_ID, run, defaults } from '../src/indicators.js';
import { SIM_PRESETS } from '../src/sim.js';
import { IbkrClient, ibkrTradingMode, isPaperAccount } from './ibkr.mjs';
import { checkOrder, sanitizeLimits, IBKR_DEFAULT_LIMITS } from './risk.mjs';
import { loadSecrets, makeOwnerCheck, accountToken, allowedApiRequest, ibkrRoutingLock, shieldPool, shieldDexInfo, shieldSearch } from './guard.mjs';
import { PumpVenue } from './pump.mjs';
import { previousSession } from './ticks.mjs';
import { createUpdater } from './update.mjs';
import { spawn } from 'node:child_process';

const VERSION = '0.8.0';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, d) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : process.env['NEC_' + name.toUpperCase()] ?? d; };

export async function createServer({ port = 8787, host = '127.0.0.1', dataDir = path.join(ROOT, 'data'), hub: hubOpt, ibkr: ibkrOpt, quiet = false, ownerKey, aliasSecret, pumpCfg = {}, pumpSeed, updater: updaterOpt, restart } = {}) {
  const log = quiet ? () => {} : (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
  // Updates replace this folder's code from GitHub and restart the server: owner only, and off with NEC_UPDATES=off.
  const updater = updaterOpt || createUpdater({ root: ROOT });
  const updatesOn = process.env.NEC_UPDATES !== 'off';
  const startedAt = Date.now() / 1000;
  const runningCommit = await updater.current().catch(() => null);
  // Keep gateway messages, order details and provider errors out of server logs.
  // With an injected hub, routing requires an explicitly supplied client.
  const ibkr = ibkrOpt !== undefined ? ibkrOpt : !hubOpt && process.env.IBKR_GATEWAY ? new IbkrClient() : null;
  const hub = hubOpt || new FeedHub({ tdKey: process.env.TWELVEDATA_KEY || '', finnhubKey: process.env.FINNHUB_KEY || '', alpacaKey: process.env.ALPACA_KEY_ID || '', alpacaSecret: process.env.ALPACA_SECRET_KEY || '', cgKey: process.env.COINGECKO_KEY || '', pumpKey: process.env.PUMPPORTAL_KEY || '', ibkr, mode: process.env.NEC_DATA_MODE || 'delayed', log: (event) => log(event) });
  if (ibkr && !hub.ibkr) hub.ibkr = ibkr;
  const secrets = loadSecrets(dataDir, { ownerKey: ownerKey || process.env.NEC_OWNER_KEY, aliasSecret }); if (!hub.aliasSecret) hub.aliasSecret = secrets.aliasSecret;
  const isOwner = makeOwnerCheck(secrets.ownerKey);
  let halted = null;
  hub.ticks.cacheDir = path.join(dataDir, 'ticks');
  // ---- tick replay venue: orders on REPLAY:…T markets execute inside the replay (latency, NBBO, queue position)
  const tickOwner = new Map(); // venue order id → account id
  const tickAcct = (o) => tickOwner.get(o.id) || tickOwner.get(o.parentId);
  hub.onTickMarket = (mk) => {
    mk.onFill = (f) => { const acct = tickAcct(f.order); if (!acct) return; try { broker.externalPartial(acct, f.order.id, { qty: f.qty, price: f.price, ccy: 'USD', time: f.time / 1000, netFee: f.fee,
      extra: { liquidity: f.liquidity, commission: +f.commission.toFixed(4), secFee: +f.secFee.toFixed(4), taf: +f.taf.toFixed(4), slippageBps: f.slippageBps, latencyMs: f.latencyMs } }); } catch { log('tick fill failed'); } };
    mk.onOrder = (o, st, why) => { const acct = tickAcct(o); if (!acct) return; try {
      if (st === 'accepted') { tickOwner.set(o.id, acct); const a = broker.get(acct), bo = a.orders.find((x) => x.id === o.id);
        if (!bo) broker.addPending(acct, { id: o.id, symbol: mk.symbol, side: o.side, qty: o.qty, type: o.type, venue: 'tick', note: o.tag, status: 'open', tif: 'day', fields: { limit: o.limit, stop: o.stop, oco: o.oco, parent: o.parentId } });
        else if (bo.status === 'submitted') { bo.status = o.type === 'stop' ? 'open' : bo.filled ? 'partial' : 'open'; broker.dirty = true; } }
      else if (st === 'canceled' || st === 'rejected') broker.externalFail(acct, o.id, 'canceled', why || st, 0);
    } catch { log('tick order failed'); } };
  };
  const tickCancel = (a, id) => { let n = 0; for (const o of a.orders.filter((x) => x.venue === 'tick' && (id === 'all' || x.id === id))) { const mk = hub.markets.get(o.symbol); if (mk?.cancel(o.id)) n++; } return n; }; // global kill: no orders, no new accounts until the owner resumes
  const ibCheck = setInterval(() => hub.checkIbkr(), 30000); ibCheck.unref?.(); await hub.checkIbkr();
  if (ibkr) log('IBKR configured · trading: ' + ibkrTradingMode().toUpperCase());
  const clients = new Set();
  const broker = new PaperBroker({ fx: (c, b) => hub.fx(c, b), onEvent: (e) => {
    // fills on simulated AMM tokens move the pool, like a real swap would
    if (e.type === 'fill' && e.fill.symbol.startsWith('MEME:')) { try { hub.market(e.fill.symbol).onTrade(e.fill.side, e.fill.qty * e.fill.price); } catch (err) {} }
    // createAccount emits synchronously, before the server assigns the route.
    if (e.action === 'created') queueMicrotask(() => broadcast(e));
    else broadcast(e);
  } });

  // ---------------------------------------------------------------- persistence
  fs.mkdirSync(dataDir, { recursive: true });
  const stateFile = path.join(dataDir, 'paper-state.json');
  try { broker.load(JSON.parse(fs.readFileSync(stateFile, 'utf8'))); log('loaded paper state'); } catch (e) { if (e.code !== 'ENOENT') log('could not read paper state'); }
  const pumpFile = path.join(dataDir, 'pump-coins.json');
  const heldPump = () => { const s = new Set(); for (const a of Object.values(broker.accounts)) for (const k of Object.keys(a.positions)) if (k.startsWith('PUMP:')) s.add(k); return s; };
  const save = () => {
    if (!broker.dirty) return;
    const tmp = stateFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(broker), { mode: 0o600 });
    fs.renameSync(tmp, stateFile); broker.dirty = false;
    if (hub._pump) { const held = heldPump(); if (held.size || fs.existsSync(pumpFile)) fs.writeFileSync(pumpFile, JSON.stringify(hub._pump.snapshot(held))); }
  };
  let venue = null;
  const pumpVenue = () => {
    if (venue) return venue;
    const feed = hub.pumpFeed();
    venue = new PumpVenue({ feed, broker, cfg: pumpCfg, ...(pumpSeed != null ? { seed: pumpSeed } : {}), solEur: () => { const r = hub.fx('SOL', 'EUR'); if (!(r > 0) || r === 1) throw new FeedError('SOL/EUR rate not loaded yet, try again in a few seconds', 503); return r; } });
    hub.pumpView = { get delayMs() { return venue.cfg.viewDelayMs; }, netOf: (a) => venue.net(a) };
    return venue;
  };
  if (heldPump().size) try { hub.pumpFeed().restore(JSON.parse(fs.readFileSync(pumpFile, 'utf8'))); pumpVenue(); } catch { log('pump coins not restored'); }
  const saver = setInterval(save, 2000); saver.unref?.();

  // keep quotes flowing for every symbol with a position or open order
  const keepAlive = () => { for (const a of Object.values(broker.accounts)) for (const s of new Set([...Object.keys(a.positions), ...a.orders.map((o) => o.symbol)])) { try { hub.keep(s); } catch (e) {} } };
  keepAlive();
  hub.onTick = (t) => { broker.onQuote(t); fanoutTick(t); };
  hub.refreshFx(); const fxTimer = setInterval(() => hub.refreshFx(), 6 * 3600e3); fxTimer.unref?.();

  // ---------------------------------------------------------------- SSE
  // The paper engine's snapshots are meaningful only for simulated accounts.
  const publicAccount = (id) => Object.hasOwn(broker.accounts, id) && broker.accounts[id].route !== 'ibkr';
  function broadcast(e) {
    if (e.account && !publicAccount(e.account)) return;
    for (const c of clients) {
      if (c.accounts && e.account && !c.accounts.has(e.account) && !c.accounts.has('*')) continue;
      send(c, e.type, e.type === 'fill' ? { account: e.account, ...e.fill } : e.type === 'order' ? { account: e.account, ...e.order } : e);
    }
  }
  function fanoutTick(t) {
    const now = Date.now();
    for (const c of clients) {
      if (!c.symbols.has(t.symbol)) continue;
      const last = c.sent.get(t.symbol) || 0;
      // throttled: keep the newest price but add up the volume, so coalescing never loses traded size
      if (now - last < c.minGap) { const prev = c.pending.get(t.symbol); c.pending.set(t.symbol, prev ? { ...t, size: (prev.size || 0) + (t.size || 0), buyVol: sideKnown(prev) && sideKnown(t) && (prev.size || t.size) && (hasSide(prev) || hasSide(t)) ? bvOf(prev) + bvOf(t) : undefined, side: undefined } : t); continue; }
      c.sent.set(t.symbol, now); c.pending.delete(t.symbol); send(c, 'tick', packTick(t));
    }
  }
  // trade side survives coalescing: a quote-only tick (size 0) carries no side and does not spoil the sum
  const hasSide = (t) => t.side != null || t.buyVol != null, sideKnown = (t) => hasSide(t) || !t.size;
  const bvOf = (t) => t.buyVol != null ? t.buyVol : t.side > 0 ? t.size || 0 : 0;
  const packTick = (t) => ({ s: t.symbol, t: t.time, p: t.last, b: t.bid, a: t.ask, v: t.size || 0, ...(hasSide(t) ? { bv: bvOf(t) } : {}), ...(t.bidSize != null ? { bs: t.bidSize, as: t.askSize } : {}), ...(t.delayed ? { d: 1 } : {}) });
  function send(c, event, data) { try { c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) {} }
  const flush = setInterval(() => { // deliver coalesced ticks and account snapshots
    const now = Date.now();
    for (const c of clients) {
      for (const [s, t] of c.pending) if (now - (c.sent.get(s) || 0) >= c.minGap) { c.sent.set(s, now); c.pending.delete(s); send(c, 'tick', packTick(t)); }
      if (c.accounts && now - c.lastAcct > 1000) { c.lastAcct = now; for (const id of c.accounts) if (id !== '*' && publicAccount(id)) send(c, 'account', broker.summary(id)); }
    }
  }, 25); flush.unref?.();
  const hb = setInterval(() => { for (const c of clients) try { c.res.write(': ping\n\n'); } catch (e) {} }, 15000); hb.unref?.();

  // ---------------------------------------------------------------- HTTP
  const json = (res, status, obj) => { const body = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(body); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e5) { reject(new FeedError('body too large', 413)); req.destroy(); } });
    req.on('end', () => { if (!d) return resolve({}); try { resolve(JSON.parse(d)); } catch (e) { reject(new FeedError('body must be JSON')); } });
  });
  let indexHtml = null;
  const appHtml = () => {
    if (!indexHtml || process.env.NEC_DEV) {
      const f = path.join(ROOT, 'docs', 'index.html');
      indexHtml = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace('<head>', '<head><script>window.NEC_SERVER=location.origin;</script>') : '<p>Run <code>npm run build</code> first.</p>';
    }
    return indexHtml;
  };

  const owner = (fn) => (q, b, m, tok, ctx) => { if (!ctx.owner) throw new FeedError('owner key required — agents cannot do this', 403); return fn(q, b, m, tok, ctx); };
  const canRead = (a, tok, ctx) => a.route !== 'ibkr' || ctx.owner || (tok && tok === a.token);
  const accountRead = (fn) => (q, b, m, tok, ctx) => {
    const a = broker.get(m[1]);
    if (!canRead(a, tok, ctx)) throw new FeedError('owner key or matching account token required', 401);
    if (a.route === 'ibkr' && !ibkr) throw new FeedError('IBKR is not configured', 423);
    return fn(a, q, m);
  };
  const publicMode = () => {
    const { mode, live, crypto } = hub.modeInfo();
    return { mode, crypto, live: { locked: live.locked, reason: live.locked ? 'Live stock data requires a connected gateway.' : null } };
  };
  const routes = [
    ['GET', /^\/api\/health$/, () => ({ ok: true, name: 'NotEnoughCharts', version: VERSION, commit: runningCommit?.short || null, started: startedAt, time: Date.now() / 1000, data: publicMode(), feeds: { binance: true, dex: 'GeckoTerminal (history) + DexScreener (quotes) + GoPlus (security)', stooq: true, alpaca: !!hub.alpacaKey, twelvedata: !!hub.tdKey, finnhub: !!hub.finnhubKey, fx: hub.fxSource }, halted: !!halted, pump: hub._pump ? hub._pump.status() : 'idle (starts on first use)', accounts: Object.keys(broker.accounts).filter(publicAccount).length, markets: hub.listMarkets().length })],
    ['GET', /^\/api\/mode$/, publicMode],
    ['GET', /^\/api\/update$/, () => ({ enabled: updatesOn, version: VERSION, current: runningCommit, restarts: !!restart })],
    ['POST', /^\/api\/update$/, owner(async (q, b) => {
      if (!updatesOn) throw new FeedError('Updates are turned off on this server (NEC_UPDATES=off).', 423);
      if (b.check) return updater.check();
      const r = await updater.update();
      if (!r.updated) return r;
      log(`updated ${r.current?.short || 'folder'} -> ${r.latest?.short}`);
      if (!restart) return { ...r, restarting: false, note: 'Restart the server to run the new version.' };
      setTimeout(() => { Promise.resolve(restart()).catch(() => log('restart failed: start the server again')); }, 250);
      return { ...r, restarting: true };
    })],
    ['POST', /^\/api\/mode$/, owner((q, b) => hub.setMode(b.mode))],
    ['GET', /^\/api\/ibkr$/, owner(async () => {
      await hub.checkIbkr();
      const { reachable, authenticated, connected, competing } = hub.ib;
      const out = { configured: !!ibkr, gateway: { reachable, authenticated, connected, competing }, trading: ibkrTradingMode(), note: tradingNote() };
      if (authenticated) try { out.accounts = (await ibkr.accounts()).accounts.map((a) => ({ id: a, paper: isPaperAccount(a) })); } catch { out.error = 'Could not load gateway accounts'; }
      return out;
    })],
    ['POST', /^\/api\/kill$/, owner(async (q, b) => { halted = b.reason || 'global kill switch'; const r = []; for (const a of Object.values(broker.accounts)) r.push(await kill(a, 'global kill switch')); log('GLOBAL KILL SWITCH'); return { killed: r.length, accounts: r, halted: true }; })],
    ['POST', /^\/api\/resume$/, owner(() => { halted = null; for (const a of Object.values(broker.accounts)) { delete a.killed; a.dayStart = null; } broker.dirty = true; log('global kill switch released by owner'); return { ok: true }; })],
    ['GET', /^\/api\/whoami$/, (q, b, m, tok, ctx) => ({ owner: ctx.owner, halted: ctx.owner ? halted : !!halted, note: ctx.owner ? 'owner: full access, names visible' : 'agent: can trade its own account only; coin names hidden' })],
    ['GET', /^\/api\/symbols$/, () => ({ sims: Object.entries(SIM_PRESETS).map(([id, p]) => ({ id, name: p.name, ticksPerSec: p.tps, vol: p.vol })), examples: ['BTCUSDT', 'ETHUSDT', 'SIM:FAST', 'AAPL', 'VOW3.DE', 'BABA', '4751.JP'], intervals: Object.keys(IV_SEC), markets: hub.listMarkets() })],
    ['GET', /^\/api\/search$/, async (q, b, m, tok, ctx) => { const r = await hub.search(q.get('q')); return { results: ctx.owner ? r : shieldSearch(r) }; }],
    ['GET', /^\/api\/resolve$/, (q) => { const r = hub.resolve(q.get('symbol')); return { ...r, ccy: hub.ccyOf(r) }; }],
    ['GET', /^\/api\/quote$/, async (q) => { const syms = String(q.get('symbol') || q.get('symbols') || '').split(',').filter(Boolean); if (!syms.length) throw new FeedError('symbol required'); const out = await Promise.all(syms.map(async (s) => { try { const t = await hub.waitQuote(s); return t ? { symbol: t.symbol, last: t.last, bid: t.bid, ask: t.ask, time: t.time, ccy: t.ccy, delayed: !!t.delayed, feed: t.feed || hub.feedOf(hub.resolve(t.symbol)), ...(t.canSell === false ? { canSell: false } : {}), ...(t.liquidity ? { liquidity: Math.round(t.liquidity), liquidityCcy: t.ccy, taxBuy: t.taxBuy, taxSell: t.taxSell } : {}), ...(t.feeBps != null ? { feeBps: t.feeBps, netFee: t.netFee, venue: t.venue } : {}) } : { symbol: hub.resolve(s).id, error: 'no quote yet' }; } catch (e) { return { symbol: s, error: e.message }; } })); return syms.length === 1 ? out[0] : { quotes: out }; }],
    ['GET', /^\/api\/bars$/, async (q, b, m, tok, ctx) => { const r = await hub.bars(q.get('symbol'), q.get('interval') || '1h', { limit: q.get('limit'), before: q.get('before') ? +q.get('before') : undefined }); return { symbol: r.id, ...(r.name && ctx.owner ? { name: r.name } : {}), ccy: r.ccy, feed: r.feed, interval: q.get('interval') || '1h', bars: r.bars }; }],
    ['GET', /^\/api\/indicators\/list$/, () => ({ indicators: INDICATORS.filter((d) => d.special !== 'vpvr').map((d) => ({ id: d.id, name: d.name, overlay: !!d.overlay, inputs: d.inputs.map((i) => `${i.k}=${i.d}`), outputs: d.outputs.map((o) => o.k) })) })],
    ['GET', /^\/api\/indicators$/, async (q) => indicatorsFor(q)],
    ['POST', /^\/api\/accounts$/, async (q, b, m, tok, ctx) => {
      if (halted) throw new FeedError('global kill switch is on — no new accounts until the owner resumes', 423);
      if (b.route === 'ibkr') { if (!ctx.owner) throw new FeedError('owner key required to create an IBKR-routed account', 403); return createIbkrAccount(b); }
      if (b.limits && !ctx.owner) throw new FeedError('owner key required to set risk limits', 403);
      const { name, cash, base, feeBps, minFee, slippageBps, allowShort, leverage, venueFees } = b;
      const limits = sanitizeLimits(b.limits || {});
      const a = broker.createAccount({ name, cash, base, feeBps, minFee, slippageBps, allowShort, leverage, venueFees });
      a.route = 'sim'; a.limits = limits;
      return { ...broker.summary(a.id), limits: a.limits, token: a.token, note: 'Keep the token: it is required to trade this account.' };
    }],
    ['POST', /^\/api\/accounts\/([^/]+)\/limits$/, owner((q, b, m) => { const a = broker.get(m[1]); a.limits = sanitizeLimits(b, a.limits || {}); broker.dirty = true; return { limits: a.limits }; })],
    ['POST', /^\/api\/accounts\/([^/]+)\/kill$/, async (q, b, m, tok) => kill(broker.auth(m[1], tok), b.reason || 'manual')],
    ['POST', /^\/api\/accounts\/([^/]+)\/unkill$/, owner((q, b, m) => { const a = broker.get(m[1]); delete a.killed; a.dayStart = null; broker.dirty = true; return { ok: true }; })],
    ['GET', /^\/api\/accounts$/, (q, b, m, tok, ctx) => ({ accounts: board(tok, ctx) })],
    ['GET', /^\/api\/leaderboard$/, (q, b, m, tok, ctx) => ({ leaderboard: board(tok, ctx) })],
    ['GET', /^\/api\/accounts\/([^/]+)$/, accountRead(summaryOf)],
    ['DELETE', /^\/api\/accounts\/([^/]+)$/, owner((q, b, m) => { broker.get(m[1]); broker.deleteAccount(m[1]); return { ok: true }; })],
    ['POST', /^\/api\/accounts\/([^/]+)\/reset$/, owner((q, b, m) => { broker.get(m[1]); return broker.reset(m[1], b.cash); })],
    ['GET', /^\/api\/accounts\/([^/]+)\/orders\/([^/]+)$/, accountRead(async (a, q, m) => {
      const o = a.route === 'ibkr' ? (await ibOrders(a)).find((x) => String(x.orderId) === m[2]) : broker.order(a.id, m[2]);
      if (!o) throw new FeedError('no order ' + m[2], 404);
      return o;
    })],
    ['GET', /^\/api\/accounts\/([^/]+)\/orders$/, accountRead(async (a, q) => ({
      orders: a.route === 'ibkr' ? await ibOrders(a) : broker.orders(a.id, q.get('status') || 'open'),
    }))],
    ['GET', /^\/api\/accounts\/([^/]+)\/fills$/, accountRead(async (a, q) => ({
      fills: a.route === 'ibkr' ? ibRows(a, await ibkr.trades()).map(ibFill) : broker.fills(a.id, Math.min(5000, +q.get('limit') || 50)),
    }))],
    ['GET', /^\/api\/accounts\/([^/]+)\/equity$/, accountRead((a) => ({ equity: broker.equityCurve(a.id) }))],
    ['GET', /^\/api\/accounts\/([^/]+)\/report$/, accountRead((a, q) => {
      if (a.route === 'ibkr') throw new FeedError('reports cover simulated accounts only', 400);
      return broker.report(a.id, { tests: simAccounts(), trades: Math.max(0, Math.min(500, Math.floor(+q.get('trades')) || 0)) });
    })],
    ['POST', /^\/api\/accounts\/([^/]+)\/orders$/, async (q, b, m, tok) => {
      const a = broker.auth(m[1], tok); const orders = Array.isArray(b.orders) ? b.orders : [b];
      const out = [];
      for (const o of orders) {
        const lock = a.route === 'ibkr' && ibkrRoutingLock(ibkr, a.ibAccount);
        if (lock) { out.push({ status: 'rejected', reason: lock, symbol: o.symbol }); continue; }
        const r = hub.resolve(o.symbol); hub.keep(r.id); const lq = await hub.waitQuote(r.id, 6000); if (lq && !broker.quote(r.id)) broker.onQuote({ ...lq, symbol: r.id });
        out.push(await routeOrder(a, { ...o, symbol: r.id }, lq));
      }
      return Array.isArray(b.orders) ? { orders: out } : out[0];
    }],
    ['DELETE', /^\/api\/accounts\/([^/]+)\/orders(?:\/([^/]+))?$/, async (q, b, m, tok) => { const a = broker.auth(m[1], tok); if (a.route === 'ibkr') return { canceled: await ibCancel(a, m[2] || 'all') }; const id = m[2] || 'all', venue = id !== 'all' && a.orders.find((x) => x.id === id)?.venue === 'tick'; return venue ? { cancelRequested: tickCancel(a, id), note: 'cancel is in flight (latency) — you can still be filled before it arrives' } : { canceled: broker.cancel(m[1], id) + tickCancel(a, 'all' === id ? 'all' : '') }; }],
    ['POST', /^\/api\/accounts\/([^/]+)\/close$/, async (q, b, m, tok) => {
      const a = broker.auth(m[1], tok); if (a.route === 'ibkr') return { orders: await ibClose(a, b.symbol) };
      const syms = b.symbol ? [hub.resolve(b.symbol).id] : Object.keys(a.positions), out = [];
      for (const s of syms) { if (!a.positions[s]) continue; out.push(...(s.startsWith('PUMP:') ? [await routeOrder(a, { symbol: s, side: 'sell', pct: 100, note: 'close' })] : broker.closePosition(m[1], s))); }
      return { orders: out };
    }],
    ['GET', /^\/api\/markets$/, () => ({ markets: hub.listMarkets() })],
    ['GET', /^\/api\/memes$/, () => ({ note: 'Simulated meme coins on an AMM. Most rug. Fate stays hidden until it happens.', coins: hub.memes().list() })],
    ['GET', /^\/api\/dex\/(trending|new|search)$/, async (q, b, m, tok, ctx) => { const network = q.get('network') || 'solana', pools = await hub.dexList(m[1], network, q.get('q')); return { network, source: 'GeckoTerminal / DexScreener (real on-chain pools, prices in USD)', ...(ctx.owner ? {} : { shielded: 'token names hidden from agents' }), pools: ctx.owner ? pools : pools.map(shieldPool) }; }],
    ['GET', /^\/api\/dex\/info$/, async (q, b, m, tok, ctx) => { const d = await hub.dexInfo(q.get('symbol') || q.get('id')); return ctx.owner ? d : shieldDexInfo(d); }],
    // ---- quant replay: past US sessions at tick level, point in time
    ['POST', /^\/api\/quant\/replay$/, async (q, b) => hub.startTickReplay({ symbol: b.symbol, date: b.date, from: b.from, to: b.to, speed: b.speed ?? 1, latencyMs: b.latencyMs ?? 150, jitterMs: b.jitterMs ?? 60, commission: b.commission, paused: !!b.paused, startAt: b.startAt })],
    ['GET', /^\/api\/footprint$/, (q) => hub.footprint(q.get('symbol'), q.get('interval') || '1m', { n: q.get('n'), row: q.get('row'), ratio: Math.max(1.5, +q.get('ratio') || 3), rows: q.get('rows') !== 'false' })],
    ['GET', /^\/api\/cone$/, async (q) => { const c = await hub.cone(q.get('symbol'), q.get('interval') || '1h', { horizon: q.get('horizon') }); const K = +q.get('above'); const out = { ...c }; delete out.probAbove; if (K > 0) out.probAbovePct = +(c.probAbove(K) * 100).toFixed(2); return out; }],
    ['GET', /^\/api\/quant\/footprint$/, (q) => { const mk = hub.market(hub.resolve(q.get('symbol')).id); if (mk.kind !== 'tick') throw new FeedError('footprint needs a tick replay (trades with sides)');
      const sec = Math.max(1, Math.min(86400, +q.get('sec') || 60)), row = Math.max(0.0001, +q.get('row') || 0.01), n = Math.max(1, Math.min(500, +q.get('n') || 120));
      return { asOf: mk.clock, ...mk.footprint(sec, row, n) }; }],
    ['GET', /^\/api\/quant\/(news|tape|info)$/, (q, b, m) => { const mk = hub.market(hub.resolve(q.get('symbol')).id); if (mk.kind !== 'tick') throw new FeedError('not a tick replay'); return m[1] === 'news' ? { asOf: mk.clock, news: mk.news() } : m[1] === 'tape' ? { asOf: mk.clock, quote: mk.quote, trades: mk.tape(Math.min(500, +q.get('n') || 50)) } : mk.info(); }],
    ['GET', /^\/api\/quant\/data$/, async (q) => hub.tickData(q.get('symbol'), q.get('date'), q.get('from') || '09:25', q.get('to') || '10:30')],
    ['GET', /^\/api\/quant\/status$/, () => ({ alpaca: hub.ticks.configured ? 'keys set' : 'missing: set ALPACA_KEY_ID / ALPACA_SECRET_KEY (free account at alpaca.markets)', defaultDate: previousSession(), note: 'Free plan: full SIP trades + quotes older than 15 minutes.' })],
    // ---- pump mode: real pump.fun launches, pump.fun execution, names hidden from agents
    ['GET', /^\/api\/pump\/status$/, () => ({ ...hub.pumpFeed().status(), exec: pumpVenue().config() })],
    ['GET', /^\/api\/pump\/config$/, () => pumpVenue().config()],
    ['POST', /^\/api\/pump\/config$/, owner((q, b) => pumpVenue().config(b))],
    ['GET', /^\/api\/pump\/feed$/, (q, b, m, tok, ctx) => { const v = pumpVenue(), f = hub.pumpFeed(); let solEur = null; try { solEur = v.solEur(); } catch (e) {}
      const coins = f.list({ sort: q.get('sort') || 'new', limit: +q.get('limit') || 30, delayMs: v.cfg.viewDelayMs, reveal: ctx.owner, netOf: (a) => v.net(a), solEur });
      return { note: `Real pump.fun coins, data ${v.cfg.viewDelayMs} ms delayed. Prices in SOL. ${ctx.owner ? '' : 'Names hidden (aliases only).'}`, source: f.status().source, coins, ...(coins.length ? {} : { hint: 'No launches seen yet — the feed only knows coins launched since it started. Try again in a minute.' }) }; }],
    ['GET', /^\/api\/pump\/coin$/, (q, b, m, tok, ctx) => { const v = pumpVenue(), f = hub.pumpFeed(), sym = String(q.get('symbol') || '').toUpperCase(); let solEur = null; try { solEur = v.solEur(); } catch (e) {} f.watch(sym); return f.info(sym, { delayMs: v.cfg.viewDelayMs, reveal: ctx.owner, net: v.net(sym), solEur }); }],
    ['GET', /^\/api\/memes\/binance$/, async () => ({ note: 'Real meme coins on Binance spot: real order book spread, 0.10% taker fee.', coins: await hub.binanceMemes() })],
    ['GET', /^\/api\/memes\/(.+)$/, (q, b, m) => hub.market(hub.resolve(decodeURIComponent(m[1])).id).info()],
    ['POST', /^\/api\/markets\/(.+)$/, (q, b, m) => hub.control(decodeURIComponent(m[1]), b)],
    ['POST', /^\/api\/replay$/, async (q, b) => hub.startReplay(b.symbol, b.interval || '1m', { bars: b.bars || 2000, speed: b.speed || 10, start: b.start || 200 })],
  ];

  // ---------------------------------------------------------------- routing, risk, IBKR accounts
  const tradingNote = () => ({ off: 'IBKR order routing is LOCKED. Set NEC_IBKR_TRADING=paper to allow IBKR paper accounts (DU…).', paper: 'IBKR paper accounts (DU…) may trade. Real-money accounts are locked (NEC_IBKR_TRADING=live unlocks them).', live: 'REAL-MONEY trading via IBKR is unlocked. Risk limits still apply.' })[ibkrTradingMode()];
  async function createIbkrAccount(b) {
    const mode = ibkrTradingMode();
    if (!ibkr) throw new FeedError('IBKR is not configured (set IBKR_GATEWAY)', 423);
    if (mode === 'off') throw new FeedError('IBKR order routing is locked. ' + tradingNote(), 423);
    await hub.checkIbkr(); if (!hub.ib.authenticated) throw new FeedError('IBKR gateway is not logged in', 423);
    const { accounts } = await ibkr.accounts(), ibAccount = b.ibAccount || accounts[0];
    if (!accounts.includes(ibAccount)) throw new FeedError(`IBKR account ${ibAccount} not found (have: ${accounts.join(', ')})`, 404);
    if (mode === 'paper' && !isPaperAccount(ibAccount)) throw new FeedError(`${ibAccount} is a real-money account. Only paper accounts (DU…) are allowed while NEC_IBKR_TRADING=paper.`, 423);
    const limits = sanitizeLimits(b.limits || {}, IBKR_DEFAULT_LIMITS);
    const a = broker.createAccount({ name: b.name, cash: 1, base: b.base || 'EUR' });
    Object.assign(a, { route: 'ibkr', ibAccount, limits });
    return { id: a.id, name: a.name, route: 'ibkr', ibAccount, paper: isPaperAccount(ibAccount), limits: a.limits, token: a.token };
  }
  async function routeOrder(a, o, quote) {
    if (halted) return { status: 'rejected', reason: 'global kill switch is on', symbol: o.symbol };
    const tmk = hub.markets.get(o.symbol);
    if (tmk?.kind === 'tick') {
      if (a.route === 'ibkr') return { status: 'rejected', reason: 'replays are paper-only', symbol: o.symbol };
      const q = tmk.quote, side = String(o.side).toLowerCase(), fx = hub.fx('USD', a.base), ref = side === 'buy' ? q.ask : q.bid;
      const qty = Math.floor(o.qty != null ? +o.qty : o.notional != null ? +o.notional / (ref * fx) : 0);
      if (!(qty > 0)) return { status: 'rejected', reason: 'size too small for one share', symbol: o.symbol };
      const why = checkOrder(a, { symbol: o.symbol, side, qty }, { position: a.positions[o.symbol]?.qty || 0, price: o.limit || ref, fx, equity: broker.summary(a.id, true).equity });
      if (why) return { status: 'rejected', reason: 'risk: ' + why, symbol: o.symbol, side, qty };
      const type = o.type || (o.limit ? 'limit' : o.stop ? 'stop' : 'market');
      const rec = broker.addPending(a.id, { symbol: o.symbol, side, qty, type, venue: 'tick', note: o.note, tif: 'day', fields: { limit: o.limit ? +o.limit : undefined, stop: o.stop ? +o.stop : undefined, tp: o.tp ? +o.tp : undefined, sl: o.sl ? +o.sl : undefined } });
      tickOwner.set(rec.id, a.id);
      try { const v = tmk.submit({ id: rec.id, side, qty, type, limit: o.limit, stop: o.stop, tp: o.tp, sl: o.sl, tag: o.note }); rec.latencyMs = v.latencyMs; }
      catch (e) { broker.externalFail(a.id, rec.id, 'rejected', e.message, 0); return { ...rec, status: 'rejected', reason: e.message }; }
      return rec;
    }
    if (o.symbol.startsWith('PUMP:')) {
      if (a.route === 'ibkr') return { status: 'rejected', reason: 'pump coins are paper-only', symbol: o.symbol };
      const eq = broker.summary(a.id, true).equity, side = String(o.side).toLowerCase();
      return pumpVenue().submit(a, o, { check: (qty, px) => checkOrder(a, { symbol: o.symbol, side, qty }, { position: a.positions[o.symbol]?.qty || 0, price: px, fx: hub.fx('SOL', a.base), equity: eq }) });
    }
    const sumLight = a.route === 'ibkr' ? null : broker.summary(a.id, true);
    const pos = a.route === 'ibkr' ? await ibPosition(a, o.symbol) : (a.positions[o.symbol]?.qty || 0);
    const px = quote ? (o.side === 'buy' ? quote.ask : quote.bid) : null, fx = quote ? hub.fx(quote.ccy, a.base) : 1;
    let qty = o.qty != null ? +o.qty : (o.notional != null && px ? +o.notional / (px * fx) : null);
    const equity = a.route === 'ibkr' ? (await ibSummary(a)).equity : sumLight.equity;
    const why = qty ? checkOrder(a, { symbol: o.symbol, side: String(o.side).toLowerCase(), qty }, { position: pos, price: px, fx, equity }) : null;
    if (why) { broker.dirty = true; return { status: 'rejected', reason: 'risk: ' + why, symbol: o.symbol, side: o.side, qty }; }
    if (a.route !== 'ibkr') return broker.place(a.id, o);
    const lock = ibkrRoutingLock(ibkr, a.ibAccount);
    if (lock) return { status: 'rejected', reason: lock, symbol: o.symbol };
    if (!qty) throw new FeedError('qty required for IBKR orders (or a quote to size notional)');
    const sym = o.symbol.replace(/^IB:/, '');
    return ibkr.placeOrder(a.ibAccount, { ...o, symbol: sym, side: String(o.side).toLowerCase(), qty: Math.floor(qty) || qty });
  }
  // Gateway order and trade lists are shared across accounts. Ignore untagged rows.
  function ibRows(a, rows) {
    return rows.filter((row) => {
      const ids = [row.acct, row.account, row.accountId, row.account_id, row.acctId, row.accountCode].filter((id) => id != null);
      return ids.length > 0 && ids.every((id) => id === a.ibAccount);
    });
  }
  const ibOrders = async (a) => ibRows(a, await ibkr.openOrders());
  async function ibSummary(a) {
    const [sum, pos, orders] = await Promise.all([ibkr.summary(a.ibAccount), ibkr.positions(a.ibAccount), ibOrders(a).catch(() => [])]);
    const amt = (k) => sum?.[k]?.amount ?? null;
    const positions = pos.map((p) => ({ symbol: 'IB:' + (p.ticker || p.contractDesc), conid: p.conid, qty: p.position, avg: p.avgCost, price: p.mktPrice, ccy: p.currency, value: p.mktValue, unrealized: p.unrealizedPnl, realized: p.realizedPnl, unrealizedPct: p.avgCost ? Math.round((p.mktPrice / p.avgCost - 1) * 10000) / 100 * Math.sign(p.position) : 0 }));
    const s = { id: a.id, name: a.name, route: 'ibkr', ibAccount: a.ibAccount, paper: isPaperAccount(a.ibAccount), base: sum?.netliquidation?.currency || a.base, equity: amt('netliquidation'), cash: amt('totalcashvalue'), unrealized: positions.reduce((x, p) => x + (p.unrealized || 0), 0), realized: positions.reduce((x, p) => x + (p.realized || 0), 0), positions, openOrders: orders.map((o) => ({ id: String(o.orderId), symbol: 'IB:' + o.ticker, side: String(o.side).toLowerCase(), qty: o.remainingQuantity ?? o.totalSize, type: String(o.orderType).toLowerCase(), limit: o.price ? +o.price : undefined, status: o.status })), limits: a.limits, killed: a.killed || null };
    a._lastEquity = s.equity; return s;
  }
  const ibPosition = async (a, sym) => { try { const conid = await ibkr.conid(sym.replace(/^IB:/, '')); const p = (await ibkr.positions(a.ibAccount)).find((x) => x.conid === conid); return p?.position || 0; } catch (e) { return 0; } };
  const ibFill = (t) => ({ id: t.execution_id, symbol: 'IB:' + t.symbol, side: String(t.side).toLowerCase().startsWith('b') ? 'buy' : 'sell', qty: +t.size, price: +t.price, fee: +(t.commission || 0), time: (t.trade_time_r || Date.now()) / 1000, broker: 'ibkr' });
  async function ibCancel(a, id) {
    const lock = ibkrRoutingLock(ibkr, a.ibAccount);
    if (lock) throw new FeedError(lock, 423);
    const list = id === 'all' ? (await ibOrders(a)).map((o) => String(o.orderId)) : [id];
    for (const x of list) await ibkr.cancel(a.ibAccount, x);
    return list.length;
  }
  async function ibClose(a, symbol) {
    const lock = ibkrRoutingLock(ibkr, a.ibAccount);
    if (lock) throw new FeedError(lock, 423);
    const s = await ibSummary(a), out = [];
    for (const p of s.positions) if (!symbol || p.symbol.endsWith(':' + String(symbol).replace(/^IB:/, '').toUpperCase())) out.push(await ibkr.placeOrder(a.ibAccount, { symbol: String(p.conid), side: p.qty > 0 ? 'sell' : 'buy', qty: Math.abs(p.qty), type: 'market' }));
    return out;
  }
  async function kill(a, reason) {
    a.killed = reason; broker.dirty = true;
    let canceled = 0, cancelFailed = false;
    try { canceled = a.route === 'ibkr' ? await ibCancel(a, 'all') : broker.cancel(a.id, 'all') + tickCancel(a, 'all'); }
    catch { cancelFailed = true; log('kill switch active, cancellation failed or locked'); }
    return { account: a.name, killed: reason, canceled, cancelFailed };
  }
  async function summaryOf(a) { if (a.route === 'ibkr') return ibSummary(a); return { ...broker.summary(a.id), route: 'sim', limits: a.limits || {}, killed: a.killed || null }; }
  // every simulated account competes for the top of the board, so each one raises the bar for an edge
  const simAccounts = () => Object.values(broker.accounts).filter((a) => a.route !== 'ibkr').length;
  const board = (tok, ctx) => broker.leaderboard({ tests: simAccounts() })
    .filter((x) => canRead(broker.accounts[x.id], tok, ctx))
    .map((x) => {
      const a = broker.accounts[x.id];
      return a.route === 'ibkr' ? { ...x, route: 'ibkr', ibAccount: a.ibAccount, equity: a._lastEquity ?? null, returnPct: null, edge: null } : { ...x, route: 'sim', killed: a.killed || null };
    });

  async function indicatorsFor(q) {
    const sym = q.get('symbol'), iv = q.get('interval') || '1h', last = Math.max(1, Math.min(500, +q.get('last') || 3));
    const specs = String(q.get('studies') || q.get('ind') || 'rsi,macd').split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
    const h = await hub.bars(sym, iv, { limit: Math.min(5000, +q.get('limit') || 1000) });
    const live = hub.quote(h.id); const bars = h.bars.slice();
    if (live && bars.length && live.time >= bars[bars.length - 1].time) { const b = bars[bars.length - 1]; bars[bars.length - 1] = { ...b, close: live.last, high: Math.max(b.high, live.last), low: Math.min(b.low, live.last) }; }
    const n = bars.length, A = (k) => Float64Array.from(bars, (b) => b[k]);
    const d = { t: A('time'), o: A('open'), h: A('high'), l: A('low'), c: A('close'), v: A('volume'), b: Float64Array.from(bars, (x) => x.buy ?? NaN), sec: IV_SEC[iv], weekly: IV_SEC[iv] >= 604800 };
    const studies = specs.map((spec) => {
      try {
        const { id, params } = parseSpec(spec); const r = run(id, d, params);
        const outputs = {}; for (const [k, arr] of Object.entries(r.outputs)) { const sh = r.shift[k] || 0; outputs[k] = Array.from({ length: last }, (_, j) => { const i = n - last + j - sh; return i >= 0 && i < arr.length && Number.isFinite(arr[i]) ? round(arr[i]) : null; }); }
        return { spec, id, name: BY_ID[id].name, params: Object.assign(defaults(id), params), outputs };
      } catch (e) { return { spec, error: e.message }; }
    });
    return { symbol: h.id, interval: iv, ccy: h.ccy, feed: h.feed, time: bars.slice(-last).map((b) => b.time), close: bars.slice(-last).map((b) => round(b.close)), studies };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      if (url.pathname.startsWith('/api/') && !allowedApiRequest(req, host)) return json(res, 403, { error: 'same-origin requests only' });
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(appHtml()); }
      if (req.method === 'GET' && url.pathname === '/api/stream') return openStream(req, res, url);
      const tok = accountToken(req);
      for (const [m, re, fn] of routes) {
        if (req.method !== m) continue; const match = url.pathname.match(re); if (!match) continue;
        const body = m === 'POST' ? await readBody(req) : {};
        const out = await fn(url.searchParams, body, match, tok, { owner: isOwner(req) });
        return json(res, 200, out);
      }
      json(res, 404, { error: 'not found', see: '/api/help' });
    } catch (e) {
      if (!e.status) log('request failed');
      json(res, e.status || 500, { error: e.status ? e.message : 'Request failed' });
    }
  });
  routes.push(['GET', /^\/api\/help$/, () => ({ docs: 'https://github.com/ckrickie/notenoughcharts#paper-trading-api', endpoints: routes.map(([m, re]) => m + ' ' + re.source.replace(/\\\//g, '/').replace(/^\^|\$$/g, '')) })]);

  function openStream(req, res, url) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    const symbols = new Set(), unsub = [];
    for (const s of String(url.searchParams.get('symbols') || '').split(',').filter(Boolean)) { try { const id = hub.resolve(s).id; symbols.add(id); unsub.push(hub.subscribe(id, () => {})); } catch (e) {} }
    const acc = url.searchParams.get('accounts');
    const c = { res, symbols, accounts: acc ? new Set(acc.split(',')) : null, sent: new Map(), pending: new Map(), minGap: 1000 / Math.max(1, Math.min(60, +url.searchParams.get('hz') || 20)), lastAcct: 0 };
    clients.add(c); send(c, 'hello', { symbols: [...symbols], version: VERSION });
    for (const s of symbols) { const q = hub.quote(s); if (q) send(c, 'tick', packTick(q)); }
    req.on('close', () => { clients.delete(c); unsub.forEach((f) => f()); });
  }

  await new Promise((resolve) => server.listen(port, host, resolve));
  const addr = server.address();
  log(`NotEnoughCharts ${VERSION} → http://${host === '0.0.0.0' ? 'localhost' : host}:${addr.port}`);
  log('Owner key: use NEC_OWNER_KEY if configured, otherwise see secrets.json in the data directory.');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) log('warning: listening beyond localhost. Simulated accounts are public. Use only on a trusted network.');
  const close = async () => { save(); clearInterval(saver); clearInterval(ibCheck); clearInterval(flush); clearInterval(hb); clearInterval(fxTimer); hub.close(); for (const c of clients) c.res.end(); await new Promise((r) => { server.close(r); server.closeAllConnections(); }); }; // keep-alive sockets (a page polling for the restart) must not hold the port
  return { server, hub, broker, port: addr.port, close, save, ownerKey: secrets.ownerKey, pumpVenue };
}

function parseSpec(spec) {
  // "rsi", "rsi:21", "ema:50", "bb:20:2.5", "macd(fast=8,slow=21)", "ema(length=200,source=hl2)"
  const m = spec.match(/^([a-z0-9]+)(?:\((.*)\)|:(.*))?$/i); if (!m) throw new Error('bad study spec ' + spec);
  const id = m[1].toLowerCase(), def = BY_ID[id]; if (!def) throw new Error(`unknown indicator "${id}" (see /api/indicators/list)`);
  const params = {};
  if (m[2]) for (const kv of m[2].split(',')) { const [k, v] = kv.split('='); if (k && v != null) params[k.trim()] = isNaN(+v) ? v.trim() : +v; }
  if (m[3]) { // positional: numbers fill numeric inputs in order, words fill source/select inputs in order
    const used = new Set();
    for (const v of m[3].split(':')) {
      if (v === '') continue; const num = !isNaN(+v);
      const inp = def.inputs.find((i) => !used.has(i.k) && (num ? i.t === 'int' || i.t === 'float' : i.t === 'source' || i.t === 'select' || i.t === 'bool'));
      if (inp) { used.add(inp.k); params[inp.k] = num ? +v : inp.t === 'bool' ? v === 'true' : v; }
    }
  }
  return { id, params };
}
const round = (x) => { const a = Math.abs(x); return a >= 1000 ? Math.round(x * 100) / 100 : a >= 1 ? Math.round(x * 1e4) / 1e4 : +x.toPrecision(6); };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const major = +process.versions.node.split('.')[0];
  if (major < 22) { console.error(`Node ${process.versions.node} found — NotEnoughCharts needs Node 22 or newer (built-in WebSocket).`); process.exit(1); }
  // After an update the server saves its state, frees the port and starts the new code in this console.
  const restart = async () => {
    await s.close();
    spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], { stdio: 'inherit', cwd: process.cwd(), env: process.env }).unref();
    process.exit(0);
  };
  const s = await createServer({ port: +arg('port', 8787), host: arg('host', '127.0.0.1'), dataDir: path.resolve(arg('data', path.join(ROOT, 'data'))), restart });
  const stop = async () => { await s.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
