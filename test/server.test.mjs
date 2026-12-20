// Integration test: real server + feed hub with mocked network (fetch/WebSocket), plus the agent CLI.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from '../server/server.mjs';
import { FeedHub } from '../server/feeds.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const T0 = Math.floor(Date.now() / 1000 / 60) * 60;
const kl = (n, sec, end = T0) => Array.from({ length: n }, (_, i) => { const t = (end - (n - i) * sec) * 1000, p = 60000 + Math.sin(i / 7) * 500 + i; return [t, p, p + 80, p - 80, p + 10, 12.5]; });
const mockFetch = async (url) => {
  const u = String(url); let body;
  if (u.includes('/klines')) { const q = new URL(u).searchParams, lim = +q.get('limit'), end = q.get('endTime') ? Math.floor((+q.get('endTime') + 1) / 1000) : T0; body = JSON.stringify(kl(lim, 3600, end)); }
  else if (u.includes('bookTicker')) body = JSON.stringify({ symbol: 'BTCUSDT', bidPrice: '60100.00', askPrice: '60101.00' });
  else if (u.includes('ticker/price')) body = JSON.stringify([{ symbol: 'BTCUSDT' }, { symbol: 'ETHUSDT' }, { symbol: 'ETHBTC' }]);
  else if (u.includes('stooq.com/q/d/l')) body = 'Date,Open,High,Low,Close,Volume\n' + Array.from({ length: 300 }, (_, i) => `${new Date(Date.UTC(2025, 0, 1) + i * 86400e3).toISOString().slice(0, 10)},${100 + i * 0.1},${101 + i * 0.1},${99 + i * 0.1},${100.5 + i * 0.1},1000`).join('\n');
  else if (u.includes('stooq.com/q/l')) body = 'Symbol,Date,Time,Open,High,Low,Close,Volume\nVOW3.DE,2026-12-01,17:35:00,90,92,89,91.5,123456';
  else if (u.includes('ecb.europa.eu')) body = "<Cube time='2026-12-01'><Cube currency='USD' rate='1.10'/><Cube currency='JPY' rate='160'/></Cube>";
  else return { ok: false, status: 404, text: async () => 'nope', json: async () => ({}) };
  return { ok: true, status: 200, text: async () => body, json: async () => JSON.parse(body) };
};
class MockWS { // emits Binance-style trades every 20 ms
  constructor(url) { this.url = url; this.readyState = 1; setTimeout(() => this.onopen?.(), 5); this.t = setInterval(() => { const p = 60100 + Math.random() * 10; this.onmessage?.({ data: JSON.stringify({ stream: 'btcusdt@trade', data: { e: 'trade', p: String(p), q: '0.01', T: Date.now() } }) }); }, 20); }
  send() {} close() { clearInterval(this.t); this.onclose = null; }
}

let srv, base, dir;
test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nec-'));
  const hub = new FeedHub({ fetch: mockFetch, WebSocket: MockWS });
  srv = await createServer({ port: 0, dataDir: dir, hub, quiet: true });
  base = `http://127.0.0.1:${srv.port}`;
});
test.after(async () => { await srv.close(); });
const get = (p) => fetch(base + p).then(async (r) => ({ status: r.status, body: await r.json() }));
const post = (p, b, tok, method = 'POST') => fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));

test('health, app html and symbol resolution', async () => {
  assert.equal((await get('/api/health')).body.ok, true);
  const html = await fetch(base + '/').then((r) => r.text()); assert.match(html, /NEC_SERVER/);
  assert.equal((await get('/api/resolve?symbol=btcusdt')).body.id, 'BINANCE:BTCUSDT');
  assert.equal((await get('/api/resolve?symbol=vow3.de')).body.ccy, 'EUR');
  assert.equal((await get('/api/resolve?symbol=AAPL')).body.id, 'STOOQ:AAPL.US');
  assert.equal((await get('/api/resolve?symbol=fast')).body.id, 'SIM:FAST');
});

test('bars and indicators for crypto, stocks and sims', async () => {
  const b = await get('/api/bars?symbol=BTCUSDT&interval=1h&limit=1500'); assert.equal(b.body.bars.length, 1500, 'pages Binance beyond 1000');
  const s = await get('/api/bars?symbol=VOW3.DE&interval=1d&limit=50'); assert.equal(s.body.bars.length, 50); assert.equal(s.body.ccy, 'EUR');
  assert.equal((await get('/api/bars?symbol=VOW3.DE&interval=5m')).status, 400, 'no intraday from Stooq');
  const sim = await get('/api/bars?symbol=SIM:FAST&interval=5m&limit=100'); assert.equal(sim.body.bars.length, 100);
  const ind = await get('/api/indicators?symbol=BTCUSDT&interval=1h&studies=rsi,macd(fast=8),ema:50,bb:20:2.5,nope&last=2');
  assert.equal(ind.body.studies.length, 5); assert.equal(ind.body.studies[0].outputs.rsi.length, 2);
  assert.equal(ind.body.studies[1].params.fast, 8); assert.equal(ind.body.studies[3].params.mult, 2.5); assert.match(ind.body.studies[4].error, /unknown/);
  assert.ok((await get('/api/indicators/list')).body.indicators.length >= 70);
});

test('agents trade: accounts, auth, market/limit/bracket orders on a high-speed sim', async () => {
  const a = (await post('/api/accounts', { name: 'qwen-1', cash: 10000, base: 'EUR' })).body; assert.ok(a.token);
  const b = (await post('/api/accounts', { name: 'gpt-1', cash: 10000 })).body;
  assert.equal((await post('/api/accounts', { name: 'qwen-1' })).status, 400, 'duplicate name');
  assert.equal((await post(`/api/accounts/${a.id}/orders`, { symbol: 'SIM:FAST', side: 'buy', qty: 1 }, 'wrong')).status, 401);
  const o = (await post(`/api/accounts/${a.id}/orders`, { symbol: 'SIM:FAST', side: 'buy', qty: 5 }, a.token)).body;
  assert.equal(o.status, 'filled'); assert.equal(o.symbol, 'SIM:FAST');
  const q = (await get('/api/quote?symbol=SIM:FAST')).body;
  const lim = (await post(`/api/accounts/${a.id}/orders`, { symbol: 'SIM:FAST', side: 'buy', qty: 1, limit: q.bid * 0.5 }, a.token)).body; assert.equal(lim.status, 'open');
  const br = (await post(`/api/accounts/${b.id}/orders`, { symbol: 'SIM:FAST', side: 'buy', notional: 1000, tp: q.ask * 1.002, sl: q.bid * 0.998 }, b.token)).body;
  assert.equal(br.status, 'filled');
  await post('/api/markets/SIM%3AFAST', { speed: 600 }); // 10 minutes of market per second → bracket resolves quickly
  let st; for (let i = 0; i < 60; i++) { await sleep(100); st = (await get('/api/accounts/' + b.id)).body; if (!st.openOrders.length) break; }
  assert.equal(st.openOrders.length, 0, 'TP or SL filled and OCO canceled the other'); assert.equal(st.positions.length, 0);
  const fills = (await get(`/api/accounts/${b.id}/fills`)).body.fills; assert.equal(fills.length, 2); assert.match(fills[1].note, /take profit|stop loss/);
  assert.equal((await post(`/api/accounts/${a.id}/orders`, null, a.token, 'DELETE')).body.canceled, 1);
  const cl = (await post(`/api/accounts/${a.id}/close`, {}, a.token)).body; assert.equal(cl.orders[0].status, 'filled');
  const board = (await get('/api/leaderboard')).body.leaderboard; assert.equal(board.length, 2);
  const r = (await get(`/api/accounts/${b.id}/report?trades=10`)).body;
  assert.equal(r.trades.closed, 1); assert.equal(r.recent.length, 1); assert.equal(r.edge.verdict, 'too-few'); assert.equal(r.edge.tests, 2);
  assert.ok(Math.abs(r.recent[0].pnl - (fills[1].realized - fills[0].fee - fills[1].fee)) < 0.011, 'trade P&L is realized minus both fees');
  assert.equal(board.find((x) => x.id === b.id).edge.closedTrades, 1);
  await post('/api/markets/SIM%3AFAST', { speed: 1 });
});

test('binance live stream fills orders and USD→EUR conversion uses ECB rates', async () => {
  const a = (await post('/api/accounts', { name: 'crypto-bot', cash: 100000, base: 'EUR', feeBps: 0, minFee: 0, slippageBps: 0, venueFees: false })).body;
  const o = (await post(`/api/accounts/${a.id}/orders`, { symbol: 'BTCUSDT', side: 'buy', qty: 1 }, a.token)).body;
  assert.equal(o.status, 'filled'); assert.equal(o.symbol, 'BINANCE:BTCUSDT');
  const s = (await get('/api/accounts/' + a.id)).body;
  assert.ok(Math.abs((100000 - s.cash) - o.avgFill / 1.10) < 1, 'cash debited in EUR at 1/1.10');
  // default accounts pay Binance's real taker fee (0.10%, no minimum) instead of the generic account fee
  const v = (await post('/api/accounts', { name: 'venue-bot', cash: 100000, slippageBps: 0 })).body;
  await post(`/api/accounts/${v.id}/orders`, { symbol: 'BTCUSDT', side: 'buy', qty: 0.5 }, v.token);
  const f = (await get(`/api/accounts/${v.id}/fills`)).body.fills[0];
  assert.equal(f.costs.feeBps, 10); assert.ok(Math.abs(f.fee - f.qty * f.price / 1.10 * 0.001) < 0.02, 'fee = 0.10% of EUR notional');
});

test('SSE stream delivers high-frequency ticks and fills', async () => {
  const ctrl = new AbortController(); const res = await fetch(base + '/api/stream?symbols=SIM:FAST&hz=50&accounts=*', { signal: ctrl.signal });
  const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '', ticks = 0; const t0 = Date.now();
  while (Date.now() - t0 < 1000) { const { value } = await reader.read(); buf += dec.decode(value); ticks = (buf.match(/event: tick/g) || []).length; }
  ctrl.abort(); assert.ok(ticks >= 12, 'got ' + ticks + ' ticks in 1s');
});

test('replay a real history at high speed', async () => {
  const r = (await post('/api/replay', { symbol: 'BTCUSDT', interval: '1h', bars: 600, speed: 100 })).body;
  assert.match(r.id, /^REPLAY:/); await sleep(300);
  const m = (await get('/api/markets')).body.markets.find((x) => x.symbol === r.id); assert.ok(m.progress > 200 / 600);
});

test('state survives a restart', async () => {
  srv.save(); const f = JSON.parse(fs.readFileSync(path.join(dir, 'paper-state.json'), 'utf8')); assert.ok(f.accounts && Object.keys(f.accounts).length >= 3);
});

test('agent CLI end to end', async () => {
  const run = (...args) => promisify(execFile)('node', ['bin/nec.mjs', ...args], { env: { ...process.env, NEC_URL: base, NEC_HOME: path.join(dir, 'cli') } }).then((r) => r.stdout.trim());
  assert.match(await run('account', 'create', 'openclaw-qwen', '--cash', '5000'), /created openclaw-qwen/);
  assert.match(await run('quote', 'SIM:CALM', 'BTCUSDT'), /SIM:CALM .*bid .*ask[\s\S]*BINANCE:BTCUSDT/);
  assert.match(await run('buy', 'SIM:CALM', '€1000', '--note', 'test entry'), /BUY .* SIM:CALM market → filled @/);
  assert.match(await run('sell', 'SIM:CALM', '1', '--limit', '999999'), /SELL 1 SIM:CALM limit lim .* → open/);
  const st = await run('status'); assert.match(st, /openclaw-qwen \[EUR\] equity/); assert.match(st, /POS SIM:CALM/); assert.match(st, /ORD /);
  assert.match(await run('ind', 'SIM:CALM', '5m', 'rsi', 'macd', 'bb:20:2'), /rsi=.*\n.*macd=/);
  assert.match(await run('cancel', 'all'), /canceled 1/);
  assert.match(await run('close'), /filled/);
  const rep = await run('report', '--trades', '5');
  assert.match(rep, /^openclaw-qwen \[EUR\] equity/); assert.match(rep, /1 closed trades · net [+-]/); assert.match(rep, /VERDICT too-few: 1 closed trade\./); assert.match(rep, /LONG +SIM:CALM .* held .* pnl [+-]/);
  const rj = JSON.parse(await run('report', '--json')); assert.equal(rj.trades.closed, 1); assert.equal(rj.recent, undefined);
  assert.match(await run('board'), /openclaw-qwen .* · too-few/);
  assert.match(await run('bars', 'BTCUSDT', '1h', '3'), /BINANCE:BTCUSDT 1h/);
  const j = JSON.parse(await run('status', '--json')); assert.equal(j.positions.length, 0);
});
