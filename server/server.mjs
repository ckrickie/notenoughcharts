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

const VERSION = '0.2.0';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name, d) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : process.env['NEC_' + name.toUpperCase()] ?? d; };

export async function createServer({ port = 8787, host = '127.0.0.1', dataDir = path.join(ROOT, 'data'), hub: hubOpt, quiet = false } = {}) {
  const log = quiet ? () => {} : (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
  const hub = hubOpt || new FeedHub({ tdKey: process.env.TWELVEDATA_KEY || '', finnhubKey: process.env.FINNHUB_KEY || '', log });
  const clients = new Set();
  const broker = new PaperBroker({ fx: (c, b) => hub.fx(c, b), onEvent: (e) => broadcast(e) });

  // ---------------------------------------------------------------- persistence
  fs.mkdirSync(dataDir, { recursive: true });
  const stateFile = path.join(dataDir, 'paper-state.json');
  try { broker.load(JSON.parse(fs.readFileSync(stateFile, 'utf8'))); log(`loaded ${Object.keys(broker.accounts).length} account(s) from ${stateFile}`); } catch (e) { if (e.code !== 'ENOENT') log('could not read state:', e.message); }
  const save = () => { if (!broker.dirty) return; broker.dirty = false; const tmp = stateFile + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(broker)); fs.renameSync(tmp, stateFile); };
  const saver = setInterval(save, 2000); saver.unref?.();

  // keep quotes flowing for every symbol with a position or open order
  const keepAlive = () => { for (const a of Object.values(broker.accounts)) for (const s of new Set([...Object.keys(a.positions), ...a.orders.map((o) => o.symbol)])) { try { hub.keep(s); } catch (e) {} } };
  keepAlive();
  hub.onTick = (t) => { broker.onQuote(t); fanoutTick(t); };
  hub.refreshFx(); const fxTimer = setInterval(() => hub.refreshFx(), 6 * 3600e3); fxTimer.unref?.();

  // ---------------------------------------------------------------- SSE
  function broadcast(e) {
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
      if (now - last < c.minGap) { c.pending.set(t.symbol, t); continue; }
      c.sent.set(t.symbol, now); c.pending.delete(t.symbol); send(c, 'tick', packTick(t));
    }
  }
  const packTick = (t) => ({ s: t.symbol, t: t.time, p: t.last, b: t.bid, a: t.ask, v: t.size || 0 });
  function send(c, event, data) { try { c.res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); } catch (e) {} }
  const flush = setInterval(() => { // deliver coalesced ticks and account snapshots
    const now = Date.now();
    for (const c of clients) {
      for (const [s, t] of c.pending) if (now - (c.sent.get(s) || 0) >= c.minGap) { c.sent.set(s, now); c.pending.delete(s); send(c, 'tick', packTick(t)); }
      if (c.accounts && now - c.lastAcct > 1000) { c.lastAcct = now; for (const id of c.accounts) if (id !== '*' && broker.accounts[id]) send(c, 'account', broker.summary(id)); }
    }
  }, 25); flush.unref?.();
  const hb = setInterval(() => { for (const c of clients) try { c.res.write(': ping\n\n'); } catch (e) {} }, 15000); hb.unref?.();

  // ---------------------------------------------------------------- HTTP
  const json = (res, status, obj) => { const body = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(body); };
  const readBody = (req) => new Promise((resolve, reject) => {
    let d = ''; req.on('data', (c) => { d += c; if (d.length > 1e5) { reject(new FeedError('body too large', 413)); req.destroy(); } });
    req.on('end', () => { if (!d) return resolve({}); try { resolve(JSON.parse(d)); } catch (e) { reject(new FeedError('body must be JSON')); } });
  });
  const token = (req, url) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '') || req.headers['x-nec-token'] || url.searchParams.get('token') || '';
  let indexHtml = null;
  const appHtml = () => {
    if (!indexHtml || process.env.NEC_DEV) {
      const f = path.join(ROOT, 'docs', 'index.html');
      indexHtml = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').replace('<head>', '<head><script>window.NEC_SERVER=location.origin;</script>') : '<p>Run <code>npm run build</code> first.</p>';
    }
    return indexHtml;
  };

  const routes = [
    ['GET', /^\/api\/health$/, () => ({ ok: true, name: 'NotEnoughCharts', version: VERSION, time: Date.now() / 1000, feeds: { binance: true, stooq: true, twelvedata: !!hub.tdKey, finnhub: !!hub.finnhubKey, fx: hub.fxSource }, accounts: Object.keys(broker.accounts).length, markets: hub.listMarkets().length })],
    ['GET', /^\/api\/symbols$/, () => ({ sims: Object.entries(SIM_PRESETS).map(([id, p]) => ({ id, name: p.name, ticksPerSec: p.tps, vol: p.vol })), examples: ['BTCUSDT', 'ETHUSDT', 'SIM:FAST', 'AAPL', 'VOW3.DE', 'BABA', '4751.JP'], intervals: Object.keys(IV_SEC), markets: hub.listMarkets() })],
    ['GET', /^\/api\/search$/, async (q) => ({ results: await hub.search(q.get('q')) })],
    ['GET', /^\/api\/resolve$/, (q) => { const r = hub.resolve(q.get('symbol')); return { ...r, ccy: hub.ccyOf(r) }; }],
    ['GET', /^\/api\/quote$/, async (q) => { const syms = String(q.get('symbol') || q.get('symbols') || '').split(',').filter(Boolean); if (!syms.length) throw new FeedError('symbol required'); const out = await Promise.all(syms.map(async (s) => { try { const t = await hub.waitQuote(s); return t ? { symbol: t.symbol, last: t.last, bid: t.bid, ask: t.ask, time: t.time, ccy: t.ccy, delayed: !!t.delayed } : { symbol: hub.resolve(s).id, error: 'no quote yet' }; } catch (e) { return { symbol: s, error: e.message }; } })); return syms.length === 1 ? out[0] : { quotes: out }; }],
    ['GET', /^\/api\/bars$/, async (q) => { const r = await hub.bars(q.get('symbol'), q.get('interval') || '1h', { limit: q.get('limit'), before: q.get('before') ? +q.get('before') : undefined }); return { symbol: r.id, ccy: r.ccy, interval: q.get('interval') || '1h', bars: r.bars }; }],
    ['GET', /^\/api\/indicators\/list$/, () => ({ indicators: INDICATORS.filter((d) => d.special !== 'vpvr').map((d) => ({ id: d.id, name: d.name, overlay: !!d.overlay, inputs: d.inputs.map((i) => `${i.k}=${i.d}`), outputs: d.outputs.map((o) => o.k) })) })],
    ['GET', /^\/api\/indicators$/, async (q) => indicatorsFor(q)],
    ['POST', /^\/api\/accounts$/, async (q, b) => { const a = broker.createAccount(b); log(`account created: ${a.name}`); return { ...broker.summary(a.id), token: a.token, note: 'Keep the token: it is required to trade this account.' }; }],
    ['GET', /^\/api\/accounts$/, () => ({ accounts: broker.leaderboard() })],
    ['GET', /^\/api\/leaderboard$/, () => ({ leaderboard: broker.leaderboard() })],
    ['GET', /^\/api\/accounts\/([^/]+)$/, (q, b, m) => broker.summary(m[1])],
    ['DELETE', /^\/api\/accounts\/([^/]+)$/, (q, b, m, tok) => { broker.auth(m[1], tok); broker.deleteAccount(m[1]); return { ok: true }; }],
    ['POST', /^\/api\/accounts\/([^/]+)\/reset$/, (q, b, m, tok) => { broker.auth(m[1], tok); return broker.reset(m[1], b.cash); }],
    ['GET', /^\/api\/accounts\/([^/]+)\/orders$/, (q, b, m) => ({ orders: broker.orders(m[1], q.get('status') || 'open') })],
    ['GET', /^\/api\/accounts\/([^/]+)\/fills$/, (q, b, m) => ({ fills: broker.fills(m[1], Math.min(5000, +q.get('limit') || 50)) })],
    ['GET', /^\/api\/accounts\/([^/]+)\/equity$/, (q, b, m) => ({ equity: broker.equityCurve(m[1]) })],
    ['POST', /^\/api\/accounts\/([^/]+)\/orders$/, async (q, b, m, tok) => {
      const a = broker.auth(m[1], tok); const orders = Array.isArray(b.orders) ? b.orders : [b];
      const out = [];
      for (const o of orders) {
        const r = hub.resolve(o.symbol); hub.keep(r.id); const lq = await hub.waitQuote(r.id, 6000); if (lq && !broker.quote(r.id)) broker.onQuote({ ...lq, symbol: r.id });
        const placed = broker.place(a.id, { ...o, symbol: r.id }); out.push(placed);
        log(`${a.name}: ${placed.side} ${placed.qty} ${placed.symbol} ${placed.type} → ${placed.status}${placed.avgFill ? ' @ ' + placed.avgFill : ''}${placed.reason ? ' (' + placed.reason + ')' : ''}`);
      }
      return Array.isArray(b.orders) ? { orders: out } : out[0];
    }],
    ['DELETE', /^\/api\/accounts\/([^/]+)\/orders(?:\/([^/]+))?$/, (q, b, m, tok) => { broker.auth(m[1], tok); return { canceled: broker.cancel(m[1], m[2] || 'all') }; }],
    ['POST', /^\/api\/accounts\/([^/]+)\/close$/, async (q, b, m, tok) => { broker.auth(m[1], tok); const sym = b.symbol ? hub.resolve(b.symbol).id : 'all'; return { orders: broker.closePosition(m[1], sym) }; }],
    ['GET', /^\/api\/markets$/, () => ({ markets: hub.listMarkets() })],
    ['POST', /^\/api\/markets\/(.+)$/, (q, b, m) => hub.control(decodeURIComponent(m[1]), b)],
    ['POST', /^\/api\/replay$/, async (q, b) => hub.startReplay(b.symbol, b.interval || '1m', { bars: b.bars || 2000, speed: b.speed || 10, start: b.start || 200 })],
  ];

  async function indicatorsFor(q) {
    const sym = q.get('symbol'), iv = q.get('interval') || '1h', last = Math.max(1, Math.min(500, +q.get('last') || 3));
    const specs = String(q.get('studies') || q.get('ind') || 'rsi,macd').split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
    const h = await hub.bars(sym, iv, { limit: Math.min(5000, +q.get('limit') || 1000) });
    const live = hub.quote(h.id); const bars = h.bars.slice();
    if (live && bars.length && live.time >= bars[bars.length - 1].time) { const b = bars[bars.length - 1]; bars[bars.length - 1] = { ...b, close: live.last, high: Math.max(b.high, live.last), low: Math.min(b.low, live.last) }; }
    const n = bars.length, A = (k) => Float64Array.from(bars, (b) => b[k]);
    const d = { t: A('time'), o: A('open'), h: A('high'), l: A('low'), c: A('close'), v: A('volume'), sec: IV_SEC[iv], weekly: IV_SEC[iv] >= 604800 };
    const studies = specs.map((spec) => {
      try {
        const { id, params } = parseSpec(spec); const r = run(id, d, params);
        const outputs = {}; for (const [k, arr] of Object.entries(r.outputs)) { const sh = r.shift[k] || 0; outputs[k] = Array.from({ length: last }, (_, j) => { const i = n - last + j - sh; return i >= 0 && i < arr.length && Number.isFinite(arr[i]) ? round(arr[i]) : null; }); }
        return { spec, id, name: BY_ID[id].name, params: Object.assign(defaults(id), params), outputs };
      } catch (e) { return { spec, error: e.message }; }
    });
    return { symbol: h.id, interval: iv, ccy: h.ccy, time: bars.slice(-last).map((b) => b.time), close: bars.slice(-last).map((b) => round(b.close)), studies };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(appHtml()); }
      if (req.method === 'GET' && url.pathname === '/api/stream') return openStream(req, res, url);
      const tok = token(req, url);
      for (const [m, re, fn] of routes) {
        if (req.method !== m) continue; const match = url.pathname.match(re); if (!match) continue;
        const body = m === 'POST' ? await readBody(req) : {};
        const out = await fn(url.searchParams, body, match, tok);
        return json(res, 200, out);
      }
      json(res, 404, { error: 'not found', see: '/api/help' });
    } catch (e) { json(res, e.status || 500, { error: e.message }); if (!e.status) log('error', req.method, url.pathname, e.stack); }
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
  log(`NotEnoughCharts ${VERSION} → http://${host === '0.0.0.0' ? 'localhost' : host}:${addr.port}  (data: ${dataDir})`);
  if (host !== '127.0.0.1' && host !== 'localhost') log('warning: listening beyond localhost. Anyone on your network can read accounts; trading still needs the account token.');
  const close = async () => { save(); clearInterval(saver); clearInterval(flush); clearInterval(hb); clearInterval(fxTimer); hub.close(); for (const c of clients) c.res.end(); await new Promise((r) => server.close(r)); };
  return { server, hub, broker, port: addr.port, close, save };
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
  const s = await createServer({ port: +arg('port', 8787), host: arg('host', '127.0.0.1'), dataDir: path.resolve(arg('data', path.join(ROOT, 'data'))) });
  const stop = async () => { await s.close(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
