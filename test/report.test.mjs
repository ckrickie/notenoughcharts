// Trade report: closed-trade reconstruction checked against the broker's own books,
// statistics checked by hand, and the verdict ladder exercised one rung at a time.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PaperBroker } from '../src/paper.js';
import { buildReport, closedTrades, normInv, tBar, MIN_TRADES } from '../src/report.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);
const q = (symbol, last, time = 1_700_000_000) => ({ symbol, last, bid: last, ask: last, time, ccy: 'EUR' });
// one fill pair per P&L value: buy 1 at 100, sell 1 at 100 + pnl
const roundTrips = (pnls, symbol = 'X') => pnls.flatMap((p, i) => [
  { symbol, side: 'buy', qty: 1, price: 100, fee: 0, realized: 0, fx: 1, positionAfter: 1, time: 1000 * i },
  { symbol, side: 'sell', qty: 1, price: 100 + p, fee: 0, realized: p, fx: 1, positionAfter: 0, time: 1000 * i + 60 },
]);
const summary = (extra = {}) => ({ name: 't', base: 'EUR', initial: 10000, equity: 10000, returnPct: 0, maxDrawdownPct: 0, unrealized: 0, fees: 0, positions: [], ...extra });
const rep = (pnls, o = {}) => buildReport({ fills: roundTrips(pnls), summary: summary(o.summary), tests: o.tests ?? 1 });

test('inverse normal and the bar for competing accounts', () => {
  near(normInv(0.5), 0, 1e-9);
  near(normInv(0.95), 1.6448536, 1e-6);
  near(normInv(0.975), 1.9599640, 1e-6);
  near(normInv(0.9975), 2.8070338, 1e-6);
  near(normInv(0.01), -2.3263479, 1e-6);
  assert.equal(tBar(1), 2, 'a single account still needs t ≥ 2');
  near(tBar(10), 2.5758293, 1e-6);
  near(tBar(100), 3.2905267, 1e-6);
  assert.ok(tBar(20) > tBar(10), 'more accounts, higher bar');
});

test('a trade runs from flat to flat and carries every fee of its fills', () => {
  const b = new PaperBroker(); const a = b.createAccount({ name: 'r', cash: 1e5, feeBps: 0, minFee: 1, slippageBps: 0 });
  b.onQuote(q('X', 100)); b.place(a.id, { symbol: 'X', side: 'buy', qty: 10 });
  b.onQuote(q('X', 110, 1_700_000_600)); b.place(a.id, { symbol: 'X', side: 'sell', qty: 4 }); b.place(a.id, { symbol: 'X', side: 'sell', qty: 6 });
  const { closed, open } = closedTrades(a.fills);
  assert.equal(closed.length, 1); assert.equal(open.length, 0);
  const [t] = closed;
  assert.equal(t.side, 'long'); assert.equal(t.fills, 3); near(t.realized, 100); near(t.fees, 3); near(t.pnl, 97); near(t.entryNotional, 1000);
  assert.equal(t.closed - t.opened, 600);
});

test('a flip closes one trade and opens the next, splitting the fee by quantity', () => {
  const b = new PaperBroker(); const a = b.createAccount({ name: 'f', cash: 1e5, feeBps: 0, minFee: 1, slippageBps: 0 });
  b.onQuote(q('X', 100)); b.place(a.id, { symbol: 'X', side: 'buy', qty: 5 });
  b.onQuote(q('X', 90)); b.place(a.id, { symbol: 'X', side: 'sell', qty: 8 }); // closes 5 long, opens 3 short
  b.onQuote(q('X', 80)); b.place(a.id, { symbol: 'X', side: 'buy', qty: 3 });
  const { closed } = closedTrades(a.fills);
  assert.deepEqual(closed.map((t) => t.side), ['long', 'short']);
  near(closed[0].fees, 1 + 5 / 8); near(closed[0].pnl, -50 - 1.625);
  near(closed[1].fees, 3 / 8 + 1); near(closed[1].pnl, 30 - 1.375);
  near(closed[1].entryNotional, 270);
  const s = b.summary(a.id); near(closed[0].pnl + closed[1].pnl, s.realized - s.fees, 1e-9);
});

test('closed trades add up to the broker books on a random walk', () => {
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const b = new PaperBroker(); const a = b.createAccount({ name: 'w', cash: 1e7, feeBps: 7, minFee: 0.5, slippageBps: 3, leverage: 4 });
  const px = { A: 100, B: 2500 }; let flats = 0;
  for (let i = 0; i < 600; i++) {
    const s = rnd() < 0.5 ? 'A' : 'B'; px[s] *= 1 + (rnd() - 0.5) * 0.02; b.onQuote(q(s, px[s], 1_700_000_000 + i));
    const before = a.positions[s]?.qty || 0, qty = Math.ceil(rnd() * 20) / (s === 'B' ? 10 : 1);
    b.place(a.id, { symbol: s, side: rnd() < 0.5 ? 'buy' : 'sell', qty });
    const after = a.positions[s]?.qty || 0; if (before && (!after || Math.sign(after) !== Math.sign(before))) flats++;
  }
  b.closePosition(a.id); flats += a.fills.filter((f) => f.note === 'close').length;
  const { closed, open } = closedTrades(a.fills), s = b.summary(a.id);
  assert.equal(open.length, 0); assert.equal(closed.length, flats, 'one trade per return to flat or flip');
  near(closed.reduce((x, t) => x + t.pnl, 0), s.realized - s.fees, 0.02 * a.fills.length); // fees and P&L are rounded to cents per fill
});

test('statistics by hand', () => {
  const r = rep([10, -5, 20, -5]);
  assert.equal(r.trades.closed, 4); assert.equal(r.trades.wins, 2); assert.equal(r.trades.winRatePct, 50);
  assert.equal(r.trades.avgWin, 15); assert.equal(r.trades.avgLoss, -5); assert.equal(r.trades.payoff, 3);
  assert.equal(r.trades.profitFactor, 3); assert.equal(r.trades.expectancy, 5); assert.equal(r.trades.net, 20);
  assert.equal(r.trades.largestWin, 20); assert.equal(r.trades.largestLoss, -5); assert.equal(r.trades.avgHoldSec, 60);
  near(r.edge.sd, Math.sqrt(450 / 3), 0.01); near(r.edge.tStat, 5 / (Math.sqrt(150) / 2), 0.01);
  assert.equal(r.edge.verdict, 'too-few');
  assert.deepEqual(r.bySymbol, [{ symbol: 'X', trades: 4, winRatePct: 50, pnl: 20 }]);
});

test('the verdict ladder', () => {
  assert.equal(rep([]).edge.verdict, 'no-trades');
  assert.equal(rep(Array(MIN_TRADES - 1).fill(50)).edge.verdict, 'too-few', 'a perfect record is still too short');
  assert.equal(rep(Array.from({ length: 40 }, (_, i) => (i % 2 ? 10 : -12))).edge.verdict, 'losing');
  const coin = rep(Array.from({ length: 40 }, (_, i) => (i % 2 ? 10 : -9)));
  assert.equal(coin.edge.verdict, 'unproven'); assert.ok(coin.edge.tradesNeeded > 1000, 'a thin edge needs many trades to show');
  const good = rep(Array.from({ length: 40 }, (_, i) => (i % 2 ? 10 : 12)));
  assert.equal(good.edge.verdict, 'likely-edge'); assert.match(good.edge.summary, /confirm on fresh data/);
});

test('competing accounts raise the bar', () => {
  const pnls = Array.from({ length: 36 }, (_, i) => (i % 2 ? 10 : -4.2)); // t ≈ 2.42
  const one = rep(pnls, { tests: 1 }), many = rep(pnls, { tests: 20 });
  assert.ok(one.edge.tStat > 2.4 && one.edge.tStat < 2.45, String(one.edge.tStat));
  assert.equal(one.edge.verdict, 'likely-edge');
  assert.equal(many.edge.verdict, 'unproven'); assert.equal(many.edge.tNeeded, 2.81); assert.equal(many.edge.tests, 20);
});

test('flags: one lucky trade, open risk, costs outside trades and trimmed history', () => {
  const lucky = rep([...Array(35).fill(1), 200]);
  assert.equal(lucky.edge.verdict, 'unproven'); assert.match(lucky.edge.flags.find((f) => f.code === 'concentrated').message, /best trade made 85%/);
  const solid = Array.from({ length: 40 }, (_, i) => (i % 2 ? 10 : 12));
  const open = rep(solid, { summary: { unrealized: -900, positions: [{ symbol: 'X' }] } });
  assert.equal(open.edge.verdict, 'fragile'); assert.ok(open.edge.flags.some((f) => f.code === 'open'));
  const failed = rep(solid, { summary: { fees: 50 } }); // e.g. network fees of failed swaps, charged to the account but not to any trade
  assert.equal(failed.costs.other, 50); assert.equal(failed.edge.expectancy, 11 - 50 / 40); assert.ok(failed.edge.flags.some((f) => f.code === 'other-costs'));
  const trimmed = buildReport({ fills: [{ symbol: 'X', side: 'sell', qty: 1, price: 105, fee: 0, realized: 5, positionAfter: 0, time: 1 }, ...roundTrips([3])], summary: summary(), historyFull: false });
  assert.equal(trimmed.trades.closed, 1, 'the trade without a known start is left out'); assert.equal(trimmed.costs.other, null);
  assert.match(trimmed.edge.flags.find((f) => f.code === 'history').message, /1 trade without a known start/);
});

test('broker report and leaderboard carry the verdict', () => {
  const b = new PaperBroker(); const a = b.createAccount({ name: 'lb', cash: 1e5, feeBps: 0, minFee: 0, slippageBps: 0 }); b.createAccount({ name: 'idle' });
  for (let i = 0; i < 3; i++) { b.onQuote(q('X', 100)); b.place(a.id, { symbol: 'X', side: 'buy', qty: 1 }); b.onQuote(q('X', 101)); b.place(a.id, { symbol: 'X', side: 'sell', qty: 1 }); }
  const r = b.report(a.id, { trades: 2 });
  assert.equal(r.trades.closed, 3); assert.equal(r.edge.tests, 2); assert.equal(r.recent.length, 2); assert.equal(r.recent[1].pnl, 1);
  const board = b.leaderboard();
  assert.deepEqual(board[0].edge, { verdict: 'too-few', closedTrades: 3, tStat: null, tNeeded: 2 }); // two accounts: Bonferroni gives 1.96, the floor of 2 applies
  assert.equal(board[1].edge.verdict, 'no-trades');
});

test('the summary win rate charges the entry fee too', () => {
  const b = new PaperBroker(); const a = b.createAccount({ name: 'w', cash: 1e5, feeBps: 0, minFee: 1, slippageBps: 0 });
  b.onQuote(q('X', 100)); b.place(a.id, { symbol: 'X', side: 'buy', qty: 1 });
  b.onQuote(q('X', 101.5)); b.place(a.id, { symbol: 'X', side: 'sell', qty: 1 }); // +1.50 covers the exit fee, not both
  const s = b.summary(a.id); assert.equal(s.roundTrips, 1); assert.equal(s.winRatePct, 0);
  b.onQuote(q('X', 100)); b.place(a.id, { symbol: 'X', side: 'buy', qty: 2 });
  b.onQuote(q('X', 103)); b.place(a.id, { symbol: 'X', side: 'sell', qty: 1 }); b.place(a.id, { symbol: 'X', side: 'sell', qty: 1 }); // two partial exits, one trade
  const t = b.summary(a.id); assert.equal(t.roundTrips, 2); assert.equal(t.winRatePct, 50);
});
