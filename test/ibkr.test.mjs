// IBKR integration against a mock Client Portal Gateway (no real IBKR account involved).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createServer } from '../server/server.mjs';
import { FeedHub } from '../server/feeds.mjs';
import { IbkrClient } from '../server/ibkr.mjs';

const gw = { authenticated: true, placed: [], canceled: [], positions: [] };
const mock = http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => (body += c)); req.on('end', () => {
    const u = new URL(req.url, 'http://x'), p = u.pathname.replace('/v1/api', ''), send = (o, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (p === '/iserver/auth/status') return send({ authenticated: gw.authenticated, connected: true, competing: false });
    if (p === '/tickle') return send({ session: 'x' });
    if (!gw.authenticated) return send({ error: 'not authenticated' }, 401);
    if (p === '/iserver/accounts') return send({ accounts: ['DU123', 'U999'], selectedAccount: 'DU123' });
    if (p === '/trsrv/stocks') { const s = u.searchParams.get('symbols'); return send({ [s]: [{ name: s + ' AG', contracts: [{ conid: s === 'VOW3' ? 14121 : 265598, exchange: s === 'VOW3' ? 'IBIS' : 'NASDAQ', isUS: s !== 'VOW3' }] }] }); }
    if (p === '/iserver/marketdata/snapshot') return send(u.searchParams.get('conids').split(',').map((c) => ({ conid: +c, 31: c === '14121' ? '91.50' : 'C190.10', 84: c === '14121' ? '91.45' : '190.05', 86: c === '14121' ? '91.55' : '190.15', 6509: 'DPB' })));
    if (p === '/iserver/marketdata/history') return send({ data: Array.from({ length: 50 }, (_, i) => ({ t: (1.79e9 + i * 86400) * 1000, o: 90 + i * 0.1, h: 91 + i * 0.1, l: 89 + i * 0.1, c: 90.5 + i * 0.1, v: 1000 })), volumeFactor: 1 });
    if (p === '/iserver/account/DU123/orders' && req.method === 'POST') { const b = JSON.parse(body); gw.pending = b; return send([{ id: 'reply-1', message: ['You are about to submit an order outside trading hours'] }]); }
    if (p === '/iserver/reply/reply-1') { gw.placed.push(gw.pending); gw.positions = [{ conid: 14121, contractDesc: 'VOW3', ticker: 'VOW3', position: gw.pending.orders[0].quantity, avgCost: 91.55, mktPrice: 91.5, mktValue: 91.5 * gw.pending.orders[0].quantity, unrealizedPnl: -0.25, realizedPnl: 0, currency: 'EUR' }]; return send([{ order_id: '777', order_status: 'Submitted' }]); }
    if (p === '/iserver/account/orders') return send({ orders: [{ orderId: 888, acct: 'DU123', ticker: 'VOW3', side: 'BUY', remainingQuantity: 1, orderType: 'LMT', price: '80', status: 'Submitted' },
      { orderId: 889, acct: 'U999' }, { orderId: 890 }] });
    if (p.startsWith('/iserver/account/DU123/order/') && req.method === 'DELETE') { gw.canceled.push(p.split('/').pop()); return send({ msg: 'Request was submitted' }); }
    if (p === '/portfolio/DU123/positions/0') return send(gw.positions);
    if (p === '/portfolio/DU123/summary') return send({ netliquidation: { amount: 1000000, currency: 'EUR' }, totalcashvalue: { amount: 999500 } });
    if (p === '/iserver/account/trades') return send([{ execution_id: 'e1', account: 'DU123', symbol: 'VOW3', side: 'B', size: '5', price: '91.55', commission: '1.25', trade_time_r: 1.79e12 },
      { execution_id: 'e2', account: 'U999' }, { execution_id: 'e3' }]);
    send({ error: 'mock: no route ' + p }, 404);
  });
});
let srv, base, ib;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const call = (m, p, b, tok) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
test.before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  ib = new IbkrClient({ base: `http://127.0.0.1:${mock.address().port}` });
  const fetchStub = async () => ({ ok: false, status: 404, text: async () => '' });
  srv = await createServer({ port: 0, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nec-ib-')), hub: new FeedHub({ fetch: fetchStub, ibkr: ib }), ibkr: ib, quiet: true });
  base = `http://127.0.0.1:${srv.port}`;
});
const own = (m, p, b) => fetch(base + p, { method: m, headers: { 'content-type': 'application/json', 'x-nec-owner': srv.ownerKey }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
test.after(async () => { await srv.close(); mock.close(); delete process.env.NEC_IBKR_TRADING; });

test('data modes: delayed by default, live unlocks only with a logged-in gateway', async () => {
  let m = (await call('GET', '/api/mode')).body; assert.equal(m.mode, 'delayed'); assert.equal(m.live.locked, false);
  gw.authenticated = false; await srv.hub.checkIbkr();
  const locked = await own('POST', '/api/mode', { mode: 'live' }); assert.equal(locked.status, 423); assert.match(locked.body.error, /not logged in/);
  gw.authenticated = true; await srv.hub.checkIbkr();
  m = (await own('POST', '/api/mode', { mode: 'live' })).body; assert.equal(m.mode, 'live');
  await own('POST', '/api/mode', { mode: 'delayed' });
});

test('IBKR market data: symbol mapping, delayed flag, history', async () => {
  assert.equal((await call('GET', '/api/resolve?symbol=VOW3.DE')).body.id, 'IB:VOW3.DE');
  assert.equal((await call('GET', '/api/resolve?symbol=VOW3.DE')).body.ccy, 'EUR');
  const q = (await call('GET', '/api/quote?symbol=VOW3.DE')).body;
  assert.equal(q.last, 91.5); assert.equal(q.bid, 91.45); assert.equal(q.feed, 'delayed');
  const aapl = (await call('GET', '/api/quote?symbol=AAPL')).body; assert.equal(aapl.last, 190.1, 'strips the C (closing) prefix');
  const b = (await call('GET', '/api/bars?symbol=VOW3.DE&interval=1d&limit=20')).body; assert.equal(b.bars.length, 20);
});

test('IBKR trading is locked by default, paper-only when unlocked for paper', async () => {
  delete process.env.NEC_IBKR_TRADING;
  assert.equal((await own('POST', '/api/accounts', { name: 'ib-bot', route: 'ibkr' })).status, 423);
  process.env.NEC_IBKR_TRADING = 'paper';
  const real = await own('POST', '/api/accounts', { name: 'ib-real', route: 'ibkr', ibAccount: 'U999' }); assert.equal(real.status, 423); assert.match(real.body.error, /real-money/);
  const a = (await own('POST', '/api/accounts', { name: 'ib-bot', route: 'ibkr', ibAccount: 'DU123' })).body;
  assert.equal(a.paper, true); assert.equal(a.limits.maxOrderEUR, 1000, 'safe default limits');

  const big = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: 'VOW3.DE', side: 'buy', qty: 50 }, a.token)).body;
  assert.equal(big.status, 'rejected'); assert.match(big.reason, /maxOrderEUR/);
  const o = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: 'VOW3.DE', side: 'buy', qty: 5, tp: 100, sl: 85 }, a.token)).body;
  assert.equal(o.id, '777'); assert.equal(o.broker, 'ibkr');
  const sent = gw.placed[0].orders; assert.equal(sent.length, 3, 'bracket = parent + TP + SL'); assert.equal(sent[0].conid, 14121); assert.equal(sent[1].parentId, sent[0].cOID);

  const s = (await call('GET', '/api/accounts/' + a.id, null, a.token)).body; assert.equal(s.equity, 1000000); assert.equal(s.positions[0].qty, 5); assert.equal(s.openOrders.length, 1);
  const fills = (await own('GET', '/api/accounts/' + a.id + '/fills')).body.fills;
  assert.deepEqual(fills.map((f) => f.id), ['e1']);
  assert.equal(fills[0].price, 91.55);
  const orders = (await call('GET', '/api/accounts/' + a.id + '/orders', null, a.token)).body.orders;
  assert.deepEqual(orders.map((o) => o.orderId), [888]);

  const k = (await call('POST', `/api/accounts/${a.id}/kill`, {}, a.token)).body; assert.equal(k.canceled, 1); assert.deepEqual(gw.canceled, ['888']);
  const blocked = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: 'VOW3.DE', side: 'buy', qty: 1 }, a.token)).body; assert.match(blocked.reason, /kill switch/);
  const closing = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: 'VOW3.DE', side: 'sell', qty: 5 }, a.token)).body; assert.equal(closing.id, '777', 'closing still allowed');
  assert.equal((await call('POST', `/api/accounts/${a.id}/unkill`, {}, a.token)).status, 403, 'an agent cannot release its own kill switch');
  assert.equal((await call('POST', `/api/accounts/${a.id}/limits`, { maxOrderEUR: 1e9 }, a.token)).status, 403, 'nor raise its limits');
  process.env.NEC_IBKR_TRADING = 'off';
  assert.match((await call('POST', `/api/accounts/${a.id}/orders`, { symbol: 'VOW3.DE', side: 'sell', qty: 1 }, a.token)).body.reason, /locked/);
});

test('risk limits on simulated accounts and rug-pull meme coins', async () => {
  assert.equal((await call('POST', '/api/accounts', { name: 'sneaky', limits: { maxOrderEUR: 1e9 } })).status, 403, 'agents cannot pick their own limits');
  const a = (await own('POST', '/api/accounts', { name: 'degen-bot', cash: 1000, limits: { maxOrderEUR: 200, maxOrdersPerMin: 3 } })).body;
  const memes = (await call('GET', '/api/memes')).body.coins; assert.ok(memes.length >= 5);
  const alive = memes.find((c) => c.status !== 'dead' && c.liquidityEUR > 1000) || memes[0];
  const r1 = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: alive.symbol, side: 'buy', notional: 500 }, a.token)).body; assert.match(String(r1.reason), /maxOrderEUR/, JSON.stringify(r1));
  const before = (await call('GET', '/api/quote?symbol=' + alive.symbol)).body;
  const r2 = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: alive.symbol, side: 'buy', notional: 150 }, a.token)).body;
  assert.equal(r2.status, 'filled'); assert.ok(r2.avgFill > before.ask, 'AMM price impact makes the fill worse than the quote');
  const after = (await call('GET', '/api/quote?symbol=' + alive.symbol)).body; assert.ok(after.last >= before.last * 0.97, 'our buy pushed the pool price');
  const short = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: alive.symbol, side: 'sell', qty: r2.qty * 10 }, a.token)).body;
  assert.equal(short.status, 'rejected');
  const rl = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: alive.symbol, side: 'buy', notional: 10 }, a.token)).body;
  await call('POST', `/api/accounts/${a.id}/orders`, { symbol: alive.symbol, side: 'buy', notional: 10 }, a.token);
  const rl3 = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: alive.symbol, side: 'buy', notional: 10 }, a.token)).body; assert.match(String(rl3.reason), /rate limit/, JSON.stringify(rl3));
});
