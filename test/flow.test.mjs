// Order flow: footprint aggregation and imbalances, local book sequencing, implied-vol term structure,
// Monte Carlo variance, Lee-Ready classification in the tick replay, delta/CVD indicators, bar plumbing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { TradeStore, Footprint, footprintStats, niceRow, LocalBook, atmTermStructure, volAt, deribitExpiry, deribitBook, mcLogPaths, lognQuantile, probAbove, realizedVol } from '../src/flow.js';
import { TickReplay } from '../src/tickreplay.js';
import { nyTime } from '../server/ticks.mjs';
import { run, barDelta } from '../src/indicators.js';
import { BarBuilder, resample } from '../src/bars.js';

const near = (a, b, tol, msg) => assert.ok(Math.abs(a - b) <= tol, `${msg || ''} ${a} vs ${b} (±${tol})`);

test('trade store: appends, prepends older pages, repairs slightly out-of-order arrivals', () => {
  const st = new TradeStore();
  st.push(100, 10, 1, 1); st.push(101, 11, 1, -1); st.push(100.5, 12, 1, 1);
  assert.deepEqual([...st.t.subarray(0, st.n)], [100, 100.5, 101]);
  st.prepend([[90, 9, 2, -1], [95, 9.5, 3, 1]]);
  assert.deepEqual([...st.t.subarray(0, st.n)], [90, 95, 100, 100.5, 101]);
  assert.equal(st.lower(100), 2); assert.equal(st.first, 90); assert.equal(st.last, 101);
  const small = new TradeStore(8); for (let i = 0; i < 20; i++) small.push(i, 1, 1, 1);
  assert.ok(small.n <= 8 && small.last === 19 && small.dropped > 0, 'bounded: drops the oldest');
});

test('footprint: per-bar bid/ask volume, delta, POC; incremental feed equals a rebuild', () => {
  const st = new TradeStore(), trades = [];
  for (let i = 0; i < 600; i++) { const t = 1000 * 60 + i * 0.37, p = 100 + Math.round(Math.sin(i / 17) * 40) / 100, q = 1 + (i % 7), s = i % 3 ? 1 : -1; trades.push([t, p, q, s]); }
  const F = new Footprint(60, 0.05);
  trades.slice(0, 300).forEach((x) => st.push(...x)); F.feed(st);
  trades.slice(300).forEach((x) => st.push(...x)); F.feed(st);
  const G = new Footprint(60, 0.05).feed(st);
  for (const [t] of G.bars) assert.deepEqual(F.get(t).stats.rows.map((r) => [r.k, r.bid, r.ask]), G.get(t).stats.rows.map((r) => [r.k, r.bid, r.ask]));
  // totals match the raw trades
  let buy = 0, sell = 0; for (const [, , q, s] of trades) s > 0 ? (buy += q) : (sell += q);
  let fb = 0, fs = 0; for (const [t] of F.bars) { const b = F.get(t); fb += b.buy; fs += b.sell; assert.equal(b.stats.delta, b.buy - b.sell); }
  assert.equal(fb, buy); assert.equal(fs, sell);
  // POC is the row with the most volume
  const b = F.get([...F.bars.keys()][0]), max = Math.max(...b.stats.rows.map((r) => r.bid + r.ask));
  assert.equal(b.stats.poc.bid + b.stats.poc.ask, max);
});

test('footprint: diagonal imbalances and stacked zones', () => {
  // rows k=0..4; ask at k compares with bid at k-1, bid at k with ask at k+1
  const rows = new Map([[0, [10, 0]], [1, [2, 40]], [2, [1, 30]], [3, [0, 25]], [4, [1, 1.5]]]);
  const b = { rows, buy: 96.5, sell: 14 }, s = footprintStats(b, 1, 3);
  const by = Object.fromEntries(s.rows.map((r) => [r.k, r]));
  assert.equal(by[1].buyImb, true, '40 vs 10 below');
  assert.equal(by[2].buyImb, true, '30 vs 2 below'); assert.equal(by[3].buyImb, true, '25 vs 1 below');
  assert.equal(by[4].buyImb, false, '1.5 vs 0 below but under 5 % of the largest cell');
  assert.equal(by[0].buyImb, false, 'lowest row has no diagonal partner');
  assert.equal(by[0].sellImb, false, '10 vs 40 above');
  assert.deepEqual(s.stackedBuy, [[1, 4]], 'three consecutive buy imbalances = one stacked zone');
  assert.equal(s.delta, 82.5); assert.equal(s.poc.k, 1);
  const s2 = footprintStats(b, 1, 5); assert.equal(Object.fromEntries(s2.rows.map((r) => [r.k, r]))[1].buyImb, false, '40 < 5 × 10');
});

test('niceRow snaps to 1-2-2.5-5 steps and respects the tick', () => {
  assert.equal(niceRow(7.3), 10); assert.equal(niceRow(0.0031), 0.005); assert.equal(niceRow(1.9), 2); assert.equal(niceRow(2.2), 2.5);
  assert.equal(niceRow(0.0004, 0.01), 0.01);
});

test('local book: snapshot + diff sequencing (stale, first straddle, gap, deletes)', () => {
  const B = new LocalBook();
  assert.equal(B.diff({ U: 98, u: 101, b: [['99', '5']], a: [] }), 'buffered', 'events before the snapshot are buffered');
  assert.equal(B.snapshot({ lastUpdateId: 100, bids: [['99', '1'], ['98', '2']], asks: [['101', '3']] }), 'ok');
  assert.equal(B.bids.get(99), 5, 'buffered event straddling lastUpdateId+1 applied');
  assert.equal(B.diff({ U: 90, u: 95, b: [['99', '7']], a: [] }), 'stale'); assert.equal(B.bids.get(99), 5);
  assert.equal(B.diff({ U: 102, u: 104, b: [['98', '0']], a: [['101', '0'], ['102', '4']] }), 'ok');
  assert.equal(B.bids.has(98), false); assert.deepEqual(B.best(), [99, 102]);
  assert.equal(B.diff({ U: 106, u: 107, b: [], a: [] }), 'gap', 'missing 105 → resync');
  assert.equal(B.ready, false);
  const C = new LocalBook(); C.snapshot({ lastUpdateId: 10, bids: [], asks: [] });
  assert.equal(C.diff({ U: 15, u: 16, b: [], a: [] }), 'gap', 'first event must cover lastUpdateId + 1');
  const D = new LocalBook(); D.snapshot({ lastUpdateId: 1, bids: [['10.04', '1'], ['10.01', '2']], asks: [['10.12', '3']] });
  assert.deepEqual([...D.rows(0.05, 200, 3)], [3, 0, 3], 'grouped into 0.05 rows from k0 = 200');
});

test('implied vol: Deribit expiry parsing, ATM interpolation, total-variance term structure', () => {
  assert.equal(new Date(deribitExpiry('9DEC26')).toISOString(), '2026-12-09T08:00:00.000Z');
  assert.deepEqual(deribitBook('sol'), { currency: 'USDC', prefix: 'SOL_USDC-' }); assert.equal(deribitBook('DOGE'), null);
  const now = Date.UTC(2026, 11, 8, 8);
  const mk = (name, iv, F) => ({ instrument_name: name, mark_iv: iv, underlying_price: F });
  const summary = [
    mk('BTC-9DEC26-47000-C', 60, 47500), mk('BTC-9DEC26-47000-P', 62, 47500), mk('BTC-9DEC26-48000-C', 58, 47500), mk('BTC-9DEC26-48000-P', 58, 47500), mk('BTC-9DEC26-30000-P', 150, 47500),
    mk('BTC-8JAN27-47000-C', 50, 47600), mk('BTC-8JAN27-48000-P', 50, 47600),
    mk('ETH-9DEC26-1500-C', 99, 1450),
  ];
  const c = atmTermStructure(summary, 'BTC-', now);
  assert.equal(c.length, 2);
  near(c[0].T * 365, 1, 1e-9); near(c[0].iv, 0.61 * 0.5 + 0.58 * 0.5, 1e-12, 'halfway between 47k (61 %) and 48k (58 %)');
  near(c[1].iv, 0.5, 1e-12);
  near(volAt(c, c[0].T / 2), c[0].iv, 1e-12, 'flat before the first expiry');
  const T = (c[0].T + c[1].T) / 2, w = (c[0].iv ** 2 * c[0].T + c[1].iv ** 2 * c[1].T) / 2;
  near(volAt(c, T), Math.sqrt(w / T), 1e-12, 'linear in total variance');
  near(volAt(c, 5), 0.5, 1e-12, 'flat after the last');
  assert.equal(atmTermStructure(summary, 'BTC-', Date.UTC(2026, 11, 9, 7)).length, 1, 'expiries within 2 h are dropped');
});

test('cone math and Monte Carlo agree with the lognormal model', () => {
  const s = 0.8, T = 1 / 365, S0 = 100;
  near(probAbove(S0, lognQuantile(S0, s, T, 1), s, T), 1 - 0.8413, 2e-4, '+1σ quantile ↔ 15.9 % above');
  near(probAbove(S0, lognQuantile(S0, s, T, 0), s, T), 0.5, 2e-4);
  const curve = [{ T: 1 / 365, iv: 0.9 }, { T: 30 / 365, iv: 0.6 }], steps = 48, n = 4000, dt = (2 / 365) / steps;
  const P = mcLogPaths((t) => volAt(curve, t), dt, steps, n, 1);
  let m = 0, v = 0, mean = 0; for (let p = 0; p < n; p++) { const x = P[p * (steps + 1) + steps]; m += x; v += x * x; mean += Math.exp(x); }
  const sd = Math.sqrt(v / n - (m / n) ** 2), want = volAt(curve, 2 / 365) * Math.sqrt(2 / 365);
  near(sd, want, want * 0.04, 'terminal log sd = σ(T)·√T');
  near(mean / n, 1, 0.006, 'martingale: E[S_T] = S0');
  assert.deepEqual(mcLogPaths(() => 0.5, dt, 4, 3, 9), mcLogPaths(() => 0.5, dt, 4, 3, 9), 'seeded');
  // realized vol: constant ±1 % hourly moves ≈ 1 % × √(24·365)
  const closes = [100]; for (let i = 0; i < 400; i++) closes.push(closes[i] * (i % 2 ? 1.01 : 1 / 1.01));
  near(realizedVol(closes, 3600), Math.log(1.01) * Math.sqrt(24 * 365), 0.01);
});

test('tick replay: Lee-Ready sides, footprint and buy volume, all point in time', () => {
  const T0 = nyTime('2026-12-02', '09:30');
  const data = { symbol: 'TEST', date: '2026-12-02', from: '09:30', to: '09:40', start: T0, end: T0 + 600000, bars: [], news: [],
    quotes: [[T0 + 100, 100.0, 500, 100.02, 500], [T0 + 2000, 100.04, 500, 100.06, 500]],
    trades: [
      [T0 + 200, 100.02, 100, 'Q', '@'], // at ask → buy
      [T0 + 300, 100.0, 200, 'Q', '@'], // at bid → sell
      [T0 + 400, 100.01, 50, 'Q', '@'], // midpoint, downtick from 100.02? last was 100.00 → uptick → buy
      [T0 + 500, 100.01, 70, 'Q', '@'], // midpoint, zero tick → keeps last direction (buy)
      [T0 + 600, 100.5, 900, 'D', '@4'], // derivatively priced: not classified, not in bars
      [T0 + 61000, 100.04, 300, 'Q', '@'], // new bar, at the new bid → sell
    ] };
  const m = new TickReplay('REPLAY:TEST', data, { latencyMs: 0, jitterMs: 0 });
  m.advanceTo(T0 + 1000);
  assert.deepEqual([...m.sides.subarray(0, 5)], [1, -1, 1, 1, 0]);
  const fp = m.footprint(60, 0.01, 10);
  assert.equal(fp.bars.length, 1, 'nothing after the clock');
  assert.deepEqual(fp.bars[0].rows, [[100, 200, 0], [100.01, 0, 120], [100.02, 0, 100]]);
  const b1 = m.bars(60, 5).at(-1); assert.equal(b1.volume, 420); assert.equal(b1.buy, 220);
  m.advanceTo(T0 + 70000);
  const bars = m.bars(60, 5); assert.equal(bars.length, 2); assert.equal(bars[1].buy, 0); assert.equal(bars[1].volume, 300);
  // the hub tick carries the aggressor split of the step
  const m2 = new TickReplay('REPLAY:TEST', data, { latencyMs: 0, jitterMs: 0, speed: 1 }); const ticks = []; m2.onTick((q) => ticks.push(q));
  m2.step(1); assert.equal(ticks.at(-1).buyVol, 220); assert.equal(ticks.at(-1).size, 1320);
});

test('delta / CVD indicators and buy-volume plumbing through bars', () => {
  const B = new BarBuilder(60, 100);
  B.add(0, 10, 5, 5); B.add(10, 11, 3, 0); B.add(61, 11, 2); // last trade: side unknown
  assert.equal(B.list[0].buy, 5); assert.equal(B.list[1].buy, undefined);
  const r = resample([{ time: 0, open: 1, high: 1, low: 1, close: 1, volume: 4, buy: 3 }, { time: 60, open: 1, high: 1, low: 1, close: 1, volume: 6, buy: 1 }], 300);
  assert.equal(r[0].volume, 10); assert.equal(r[0].buy, 4);
  const D = { t: Float64Array.from([0, 60, 86400]), o: Float64Array.from([1, 1, 1]), h: Float64Array.from([2, 2, 2]), l: Float64Array.from([0, 0, 0]), c: Float64Array.from([2, 1, 1]), v: Float64Array.from([10, 10, 10]), b: Float64Array.from([7, NaN, 2]) };
  assert.deepEqual([...run('delta', D, {}).outputs.v].map((x) => (Number.isNaN(x) ? null : x)), [4, null, -6]);
  assert.deepEqual([...barDelta(D, true)], [4, 0, -6], 'estimate fills the unknown bar from the close location');
  assert.deepEqual([...run('cvd', D, { reset: 'none', estimate: true }).outputs.v], [4, 4, -2]);
  assert.deepEqual([...run('cvd', D, { reset: 'day', estimate: true }).outputs.v], [4, 4, -6]);
});
