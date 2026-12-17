import test from 'node:test';
import assert from 'node:assert/strict';
import { PaperBroker } from '../src/paper.js';
import { SimMarket, ReplayMarket, SIM_PRESETS } from '../src/sim.js';
import { BarBuilder, resample, bucket } from '../src/bars.js';

const q = (symbol, last, spread = 0, extra = {}) => ({ symbol, last, bid: last - spread / 2, ask: last + spread / 2, time: extra.time ?? 1_700_000_000, ccy: extra.ccy ?? 'EUR' });
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test('account credentials survive a save and stay scoped to one account', () => {
  const broker = new PaperBroker();
  const first = broker.createAccount({ name: 'first' });
  const second = broker.createAccount({ name: 'second' });
  const restored = new PaperBroker().load(JSON.parse(JSON.stringify(broker)));
  assert.match(first.token, /^tok_[0-9a-f]{48}$/);
  assert.equal(restored.auth(first.id, first.token).name, 'first');
  assert.throws(() => restored.auth(first.id, second.token), { status: 401 });
  assert.throws(() => restored.auth(first.id, ''), { status: 401 });
  assert.equal('token' in restored.summary(first.id), false);
});

test('market buy and sell with fees and slippage', () => {
  const b = new PaperBroker({ now: () => 1_700_000_000 });
  const a = b.createAccount({ name: 'bot', cash: 10000, feeBps: 10, minFee: 1, slippageBps: 0 });
  b.onQuote(q('X', 100, 0.2));
  const o = b.place(a.id, { symbol: 'X', side: 'buy', qty: 10 });
  assert.equal(o.status, 'filled'); near(o.avgFill, 100.1);
  near(a.cash, 10000 - 1001 - 1.0); // fee = max(1, 1001*0.001=1.001) -> 1.00 rounded
  b.onQuote(q('X', 110, 0.2));
  const s = b.place(a.id, { symbol: 'X', side: 'sell', qty: 10 });
  near(s.avgFill, 109.9);
  const sum = b.summary(a.id);
  near(sum.realized, 98); // (109.9-100.1)*10
  assert.equal(sum.positions.length, 0);
  near(sum.equity, 10000 + 98 - sum.fees, 1e-6);
});

test('limit, stop, stop-limit and price improvement', () => {
  const b = new PaperBroker(); const a = b.createAccount({ name: 'l', cash: 1e6, slippageBps: 0, feeBps: 0, minFee: 0 });
  b.onQuote(q('Y', 50));
  const lim = b.place(a.id, { symbol: 'Y', side: 'buy', qty: 1, limit: 45 }); assert.equal(lim.status, 'open');
  const stp = b.place(a.id, { symbol: 'Y', side: 'buy', qty: 1, stop: 55 }); assert.equal(stp.type, 'stop');
  const sl = b.place(a.id, { symbol: 'Y', side: 'sell', qty: 1, stop: 48, limit: 47.5 });
  assert.equal(sl.type, 'stop_limit');
  let f = b.onQuote(q('Y', 44)); // limit fills at 44 (improvement), stop-limit triggers (bid 44 <= 48) but limit 47.5 > bid -> waits
  assert.equal(f.length, 1); near(f[0].price, 44);
  f = b.onQuote(q('Y', 47.6)); assert.equal(f.length, 1); near(f[0].price, 47.6); // stop-limit sells at bid >= 47.5
  f = b.onQuote(q('Y', 56)); assert.equal(f.length, 1); near(f[0].price, 56); // buy stop
  assert.equal(b.summary(a.id).openOrders.length, 0);
});

test('bracket order creates OCO take-profit and stop-loss', () => {
  const b = new PaperBroker(); const a = b.createAccount({ name: 'br', cash: 1e5, slippageBps: 0, feeBps: 0, minFee: 0 });
  b.onQuote(q('Z', 100));
  b.place(a.id, { symbol: 'Z', side: 'buy', qty: 5, tp: 110, sl: 95 });
  assert.equal(b.summary(a.id).openOrders.length, 2);
  const f = b.onQuote(q('Z', 111));
  assert.equal(f.length, 1); assert.equal(f[0].note, 'take profit');
  assert.equal(b.summary(a.id).openOrders.length, 0, 'stop loss canceled by OCO');
  near(b.summary(a.id).realized, 55);
});

test('shorting, flipping and short-disabled accounts', () => {
  const b = new PaperBroker(); const a = b.createAccount({ name: 's', cash: 10000, slippageBps: 0, feeBps: 0, minFee: 0 });
  b.onQuote(q('S', 100));
  b.place(a.id, { symbol: 'S', side: 'sell', qty: 10 }); near(a.cash, 11000);
  b.onQuote(q('S', 90)); near(b.summary(a.id).unrealized, 100);
  b.place(a.id, { symbol: 'S', side: 'buy', qty: 15 }); // cover 10 (+100) and go long 5
  const s = b.summary(a.id); near(s.realized, 100); assert.equal(s.positions[0].qty, 5); near(s.positions[0].avg, 90);
  const nb = b.createAccount({ name: 'noshort', cash: 1000, allowShort: false });
  const r = b.place(nb.id, { symbol: 'S', side: 'sell', qty: 1 }); assert.equal(r.status, 'rejected');
});

test('buying power is enforced, leverage allows more', () => {
  const b = new PaperBroker(); const a = b.createAccount({ name: 'bp', cash: 1000, slippageBps: 0, feeBps: 0, minFee: 0 });
  b.onQuote(q('B', 100));
  assert.equal(b.place(a.id, { symbol: 'B', side: 'buy', qty: 20 }).status, 'rejected');
  assert.equal(b.place(a.id, { symbol: 'B', side: 'buy', qty: 10 }).status, 'filled');
  const l = b.createAccount({ name: 'lev', cash: 1000, leverage: 3, slippageBps: 0, feeBps: 0, minFee: 0 });
  assert.equal(b.place(l.id, { symbol: 'B', side: 'buy', qty: 25 }).status, 'filled');
  assert.equal(b.place(l.id, { symbol: 'B', side: 'buy', qty: 10 }).status, 'rejected');
});

test('multi-currency: USD stock in EUR account', () => {
  const b = new PaperBroker({ fx: (c, base) => (c === 'USD' && base === 'EUR' ? 0.9 : 1) });
  const a = b.createAccount({ name: 'fx', cash: 10000, base: 'EUR', slippageBps: 0, feeBps: 0, minFee: 0 });
  b.onQuote(q('AAPL', 200, 0, { ccy: 'USD' }));
  b.place(a.id, { symbol: 'AAPL', side: 'buy', qty: 10 }); near(a.cash, 10000 - 1800);
  b.onQuote(q('AAPL', 220, 0, { ccy: 'USD' })); near(b.summary(a.id).equity, 8200 + 1980);
  const n = b.place(a.id, { symbol: 'AAPL', side: 'buy', notional: 990 }); near(n.qty, 5);
});

test('reduce-only, IOC, cancel, day expiry, notional, errors', () => {
  let now = 1_700_000_000; const b = new PaperBroker({ now: () => now }); const a = b.createAccount({ name: 'm', cash: 1e5 });
  assert.throws(() => b.place(a.id, { symbol: 'Q', side: 'hold', qty: 1 }), /side/);
  assert.throws(() => b.createAccount({ name: 'm' }), /exists/);
  b.onQuote(q('Q', 10, 0, { time: now }));
  assert.equal(b.place(a.id, { symbol: 'Q', side: 'sell', qty: 1, reduceOnly: true }).status, 'rejected');
  assert.equal(b.place(a.id, { symbol: 'Q', side: 'buy', qty: 1, limit: 5, tif: 'ioc' }).status, 'canceled');
  const d = b.place(a.id, { symbol: 'Q', side: 'buy', qty: 1, limit: 5, tif: 'day' });
  now += 86400; b.onQuote(q('Q', 10, 0, { time: now })); assert.equal(d.status, 'expired');
  const g = b.place(a.id, { symbol: 'Q', side: 'buy', qty: 1, limit: 5 }); assert.equal(b.cancel(a.id, g.id), 1); assert.equal(g.status, 'canceled');
  assert.throws(() => b.auth(a.id, 'nope'), /token/);
  const json = JSON.parse(JSON.stringify(b)); const b2 = new PaperBroker().load(json); assert.equal(b2.summary('m').name, 'm');
});

test('sim markets emit ticks at the configured rate and build bars', () => {
  const m = new SimMarket('SIM:FAST', { now: 1_700_000_000, historyMinutes: 600 });
  assert.ok(Math.abs(m.bars(60).length - 600) <= 1);
  let n = 0; m.onTick(() => n++);
  for (let i = 0; i < 10; i++) m.step(0.1); // 1 real second at 20 tps
  assert.equal(n, 20);
  m.set({ speed: 60 }); m.step(1); // 20 ticks, each 3 sim seconds
  assert.ok(m.bars(1).length >= 20);
  const q1 = m.quote; assert.ok(q1.ask > q1.bid);
  for (const s of Object.keys(SIM_PRESETS)) { const x = new SimMarket(s, { historyMinutes: 3000 }); const b = x.bars(60); assert.ok(b.every((k) => k.high >= k.low && k.close > 0), s); }
});

test('replay replays bars exactly', () => {
  const src = Array.from({ length: 300 }, (_, i) => ({ time: 1e9 + i * 60, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 10 }));
  const r = new ReplayMarket('REPLAY:T', src, { barsPerSec: 10, ticksPerBar: 4, startIndex: 200 });
  r.step(1); // 10 bars
  const b = r.bars(60); const last = b[b.length - 1];
  assert.equal(b.length, 210); assert.deepEqual([last.open, last.high, last.low, last.close], [309, 311, 308, 310]);
});

test('bar builder and resampling', () => {
  const bb = new BarBuilder(60);
  bb.add(120, 10, 1); bb.add(150, 12, 1); bb.add(179, 9, 1); bb.add(180, 11, 2);
  assert.deepEqual(bb.bars.map((x) => [x.time, x.open, x.high, x.low, x.close, x.volume]), [[120, 10, 12, 9, 9, 3], [180, 11, 11, 11, 11, 2]]);
  const w = bucket(Date.UTC(2026, 11, 3) / 1000, 604800); assert.equal(new Date(w * 1000).getUTCDay(), 1);
  assert.equal(resample(bb.bars, 300).length, 1);
});

test('meme coins: fates play out, honeypots cannot be sold, taxes and price impact', async () => {
  const { MemeCoin, Launchpad } = await import('../src/memes.js');
  const rug = new MemeCoin('MEME:RUGME', { seed: 1, now: 0, fate: 'rug', age: 0 });
  rug.eventAt = rug.clock + 120; rug.fastForward(600);
  assert.equal(rug.info().status, 'dead'); assert.equal(rug.info().revealed, 'rug'); assert.ok(rug.info().liquidityEUR < 500, 'liquidity pulled');
  const hp = new MemeCoin('MEME:HONEY', { seed: 2, now: 0, fate: 'honeypot' });
  const b = new PaperBroker(); const a = b.createAccount({ name: 'degen', cash: 1000, feeBps: 0, minFee: 0, slippageBps: 0 });
  b.onQuote(hp.quote);
  const buy = b.place(a.id, { symbol: 'MEME:HONEY', side: 'buy', notional: 100 }); assert.equal(buy.status, 'filled');
  assert.ok(buy.avgFill > hp.quote.ask, 'price impact on the pool');
  const sell = b.place(a.id, { symbol: 'MEME:HONEY', side: 'sell', qty: buy.qty }); assert.equal(sell.status, 'rejected'); assert.match(sell.reason, /honeypot/);
  const taxed = new MemeCoin('MEME:TAX', { seed: 3, now: 0, fate: 'bleed' }); taxed.taxBuy = 0.05;
  b.onQuote(taxed.quote); const t = b.place(a.id, { symbol: 'MEME:TAX', side: 'buy', notional: 100 });
  const fill = b.fills(a.id).at(-1); assert.ok(fill.tax > 4 && fill.tax < 6, 'about 5% buy tax');
  const lp = new Launchpad({ seed: 9, now: 1e9, everyMin: 1 }); const n = lp.coins.size; lp.step(61, 1); assert.equal(lp.coins.size, n + 1, 'new coin launched');
});
