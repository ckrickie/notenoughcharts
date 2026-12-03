// Order book helpers: AMM depth ladder and level grouping.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ammLadder, groupLevels } from '../src/book.js';
import { CURVE, tokensForSol } from '../src/pump.js';

test('AMM ladder: cost to move a constant-product pool matches swap math', () => {
  const Q = 100, B = 1e6, l = ammLadder(Q, B, 0); // price 1e-4
  assert.ok(Math.abs(l.mid - 1e-4) < 1e-15);
  const up1 = l.asks[3]; assert.ok(Math.abs(up1[0] - 1.01e-4) < 1e-12, '+1 % level');
  const cum = l.asks.slice(0, 4).reduce((s, x) => s + x[2], 0); assert.ok(Math.abs(cum - Q * (Math.sqrt(1.01) - 1)) < 1e-9, 'quote needed to push price +1 %');
  // same on the pump.fun curve: virtual reserves are a constant-product pool
  const s = { vS: 40, vT: CURVE.K / 40 }, lc = ammLadder(s.vS, s.vT, 0), sol = lc.asks.slice(0, 4).reduce((a, x) => a + x[2], 0), tok = lc.asks.slice(0, 4).reduce((a, x) => a + x[1], 0);
  assert.ok(Math.abs(tokensForSol(s, sol, 0) - tok) / tok < 1e-9, 'ladder tokens = curve tokens for that SOL');
  assert.ok(ammLadder(Q, B, 0.01).asks[0][2] > l.asks[0][2], 'fee makes it more expensive');
});

test('grouping L2 levels: bids floor, asks ceil, sizes add up', () => {
  const bids = groupLevels([[100.4, 1], [100.1, 2], [99.9, 3]], 1, 'bid'); assert.deepEqual(bids, [[100, 3], [99, 3]]);
  const asks = groupLevels([[100.6, 1], [100.9, 2], [101.2, 3]], 1, 'ask'); assert.deepEqual(asks, [[101, 3], [102, 3]]);
  assert.equal(groupLevels([[1, 1]], 0, 'bid').length, 1);
});
