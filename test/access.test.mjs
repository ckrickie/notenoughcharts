// Local HTTP tests. Only synthetic records and read-only gateway stubs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FeedHub } from '../server/feeds.mjs';
import { createServer } from '../server/server.mjs';
import { ibkrRoutingLock } from '../server/guard.mjs';
import { PaperBroker } from '../src/paper.js';

const gateway = {
  status: async () => ({ reachable: true, authenticated: true }),
  tickle() {},
  accounts: async () => ({ accounts: ['DU101', 'DU102'] }),
  summary: async () => ({ netliquidation: { amount: 500 } }),
  positions: async () => [],
  openOrders: async () => [{ acct: 'DU101', orderId: 1 }, { acct: 'DU102', orderId: 2 }],
  trades: async () => [],
};

let srv, base, dir, sim, first, second, owner;
const get = async (route, headers = {}) => {
  const res = await fetch(base + route, { headers });
  return { status: res.status, body: await res.json() };
};

test.before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nec-access-'));
  const saved = new PaperBroker();
  sim = saved.createAccount({ name: 'Public' });
  first = Object.assign(saved.createAccount({ name: 'First' }), { route: 'ibkr', ibAccount: 'DU101' });
  second = Object.assign(saved.createAccount({ name: 'Second' }), { route: 'ibkr', ibAccount: 'DU102' });
  fs.writeFileSync(path.join(dir, 'paper-state.json'), JSON.stringify(saved), { mode: 0o600 });
  const hub = new FeedHub({ fetch: async () => ({ ok: false, status: 404 }), WebSocket: null });
  const logs = [];
  const logger = test.mock.method(console, 'log', (...args) => logs.push(args.join(' ')));
  try { srv = await createServer({ port: 0, dataDir: dir, ownerKey: 'local-test-owner', ibkr: gateway, hub }); }
  finally { logger.mock.restore(); }
  base = 'http://127.0.0.1:' + srv.port;
  owner = { 'x-nec-owner': srv.ownerKey };
  for (const value of [srv.ownerKey, first.token, first.ibAccount, dir]) assert.ok(!logs.join(' ').includes(value));
});

test.after(async () => {
  await srv?.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

test('same-origin browser and local CLI requests use header credentials', async () => {
  assert.equal((await get('/api/whoami', { ...owner, origin: base })).body.owner, true);
  assert.equal((await get('/api/whoami', { authorization: 'Bearer ' + srv.ownerKey })).body.owner, true);
  assert.equal((await get('/api/whoami?owner=' + srv.ownerKey)).body.owner, false);
  assert.equal((await get('/api/health', { origin: 'https://example.org' })).status, 403);
  assert.equal((await get('/api/ibkr')).status, 403);
  assert.equal((await get('/api/ibkr', { 'x-nec-token': first.token })).status, 403);
  assert.equal((await get('/api/ibkr', owner)).body.accounts.length, 2);
  const health = (await get('/api/health')).body;
  assert.equal(health.accounts, 1);
  assert.equal(health.feeds.ibkr, undefined);
  assert.equal(health.data.ibkr, undefined);
  assert.equal((await get('/api/mode')).body.ibkr, undefined);
});

test('simulated reads are public and routed account reads require matching credentials', async () => {
  const routed = '/api/accounts/' + first.id;
  for (const suffix of ['', '/orders', '/orders/1', '/fills', '/equity']) {
    assert.equal((await get(routed + suffix)).status, 401);
    assert.equal((await get(routed + suffix, { 'x-nec-token': second.token })).status, 401);
    assert.equal((await get(routed + suffix, { authorization: 'Bearer ' + first.token })).status, 200);
    assert.equal((await get(routed + suffix, owner)).status, 200);
    if (suffix !== '/orders/1') assert.equal((await get('/api/accounts/' + sim.id + suffix)).status, 200);
  }
  assert.equal((await get(routed + '/report')).status, 401, 'routed reports stay private');
  assert.equal((await get(routed + '/report', owner)).status, 400, 'reports cover simulated accounts only');
  assert.equal((await get('/api/accounts/' + sim.id + '/report')).body.edge.verdict, 'no-trades');
  assert.equal((await get(routed + '?token=' + first.token)).status, 401);
  assert.equal((await get(routed + '/orders/2', owner)).status, 404);
  assert.equal((await get(routed, { 'x-nec-token': first.token })).body.equity, 500);
});

test('board views include only accounts visible to the caller', async () => {
  for (const key of ['accounts', 'leaderboard']) {
    const ids = async (headers) => (await get('/api/' + key, headers)).body[key].map((r) => r.id).sort();
    assert.deepEqual(await ids(), [sim.id]);
    assert.deepEqual(await ids({ 'x-nec-token': first.token }), [sim.id, first.id].sort());
    assert.deepEqual(await ids(owner), [sim.id, first.id, second.id].sort());
  }
  const rows = (await get('/api/leaderboard', owner)).body.leaderboard;
  assert.equal(rows.find((r) => r.id === first.id).edge, null, 'no verdict for routed accounts');
  assert.equal(rows.find((r) => r.id === sim.id).edge.tNeeded, 2, 'only the one simulated account competes');
});

test('the public event stream sends only simulated account snapshots and events', async () => {
  const res = await fetch(base + '/api/stream?accounts=' + first.id + ',' + sim.id, { signal: AbortSignal.timeout(3000) });
  assert.equal(res.status, 200);
  srv.broker.onEvent({ type: 'account', action: 'reset', account: first.id });
  srv.broker.onEvent({ type: 'account', action: 'reset', account: sim.id });
  let data = '';
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    data += chunk;
    if (data.includes(sim.name) && data.includes('reset')) break;
  }
  assert.ok(data.includes(sim.id) && data.includes(sim.name) && data.includes('reset'));
  assert.ok(!data.includes(first.id));
});

test('saved account routing follows the current process policy', (t) => {
  const before = process.env.NEC_IBKR_TRADING;
  t.after(() => {
    if (before === undefined) delete process.env.NEC_IBKR_TRADING;
    else process.env.NEC_IBKR_TRADING = before;
  });
  delete process.env.NEC_IBKR_TRADING;
  assert.match(ibkrRoutingLock(gateway, first.ibAccount), /locked/);
  process.env.NEC_IBKR_TRADING = 'paper';
  assert.equal(ibkrRoutingLock(gateway, first.ibAccount), null);
  assert.match(ibkrRoutingLock(gateway, 'U999'), /locked/);
  assert.match(ibkrRoutingLock(null, first.ibAccount), /locked/);
});
