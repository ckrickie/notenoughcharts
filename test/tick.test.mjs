// Quant replay: point-in-time tick engine, execution model, US fees, Alpaca data layer, server flow.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TickReplay, backtest, usRegFees } from '../src/tickreplay.js';
import { AlpacaTicks, nyTime, previousSession, parseNs } from '../server/ticks.mjs';
import { FeedHub } from '../server/feeds.mjs';
import { createServer } from '../server/server.mjs';
import { resample } from '../src/bars.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const T0 = nyTime('2026-12-02', '09:30');
const base = (over = {}) => ({ symbol: 'TEST', date: '2026-12-02', from: '09:30', to: '09:40', start: T0, end: T0 + 600000, trades: [], quotes: [], bars: [], news: [], ...over });
const mk = (data, opts = {}) => { const fills = [], events = []; const m = new TickReplay('REPLAY:TEST', data, { latencyMs: 0, jitterMs: 0, ...opts, onFill: (f) => fills.push(f), onOrder: (o, s, r) => events.push([o.id, s, r]) }); return { m, fills, events }; };

/** synthetic but plausible NY open: random-walk mid, 1-3 cent spread, quotes every ~4 ms, prints every ~15 ms */
function session(seed = 1, minutes = 10, start = T0) {
  let s = seed; const r = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const trades = [], quotes = []; let mid = 200, t = start;
  while (t < start + minutes * 60000) {
    t += 1 + r() * 7; mid *= 1 + (r() - 0.5) * 0.0002; const half = (1 + Math.floor(r() * 3)) / 200, bp = +(mid - half).toFixed(2), ap = +(mid + half).toFixed(2);
    quotes.push([t, bp, 100 * (1 + Math.floor(r() * 20)), ap, 100 * (1 + Math.floor(r() * 20))]);
    if (r() < 0.3) trades.push([t + 0.3, r() < 0.5 ? bp : ap, Math.ceil(r() * 300), 'Q', r() < 0.05 ? '@I' : '@']);
  }
  const bars = []; for (let k = 3 * 390; k > 0; k--) bars.push({ time: Math.floor((start - k * 60000 - 86400e3) / 1000), open: 199, high: 200, low: 198, close: 199.5, volume: 1000 });
  return base({ trades, quotes, bars, news: [{ time: start - 3600e3, headline: 'old news' }, { time: start + 120000, headline: 'news at 09:32' }], end: start + minutes * 60000, start });
}

test('time helpers: New York session times with DST, previous session, nanosecond timestamps', () => {
  assert.equal(new Date(nyTime('2026-12-02', '09:30')).toISOString(), '2026-12-02T14:30:00.000Z');
  assert.equal(new Date(nyTime('2026-07-01', '09:30')).toISOString(), '2026-07-01T13:30:00.000Z');
  assert.equal(previousSession(Date.parse('2026-12-07T15:00:00Z')), '2026-12-04', 'Monday → Friday');
  assert.ok(Math.abs(parseNs('2026-12-02T14:30:00.000123456Z') - (Date.parse('2026-12-02T14:30:00Z') + 0.123456)) < 1e-6);
});

test('fees by trade date: IBKR fixed + SEC Section 31 + FINRA TAF as they applied then', () => {
  assert.deepEqual(usRegFees('2026-12-02'), { sec: 20.6e-6, tafPerShare: 0, tafMax: 0 }, 'TAF paused Oct–Dec 2026');
  assert.equal(usRegFees('2026-06-01').tafPerShare, 0.000195); assert.equal(usRegFees('2025-08-01').sec, 0); assert.equal(usRegFees('2025-01-10').tafPerShare, 0.000166);
  const d = base({ quotes: [[T0 + 1, 199.99, 500, 200.01, 500]] }), { m, fills } = mk(d); m.advanceTo(T0 + 1);
  m.submit({ side: 'sell', qty: 100 }); const f = fills[0];
  assert.equal(f.price, 199.99); assert.equal(f.commission, 1, '100 × $0.005 = $0.50 → $1 minimum'); assert.ok(Math.abs(f.secFee - 100 * 199.99 * 20.6e-6) < 1e-9); assert.equal(f.taf, 0);
});

test('latency: a market order fills at the book that exists when it ARRIVES', () => {
  const d = base({ quotes: [[T0 + 1000, 100.0, 500, 100.01, 500], [T0 + 1100, 100.05, 500, 100.06, 500]] });
  const { m, fills } = mk(d, { latencyMs: 150 }); m.advanceTo(T0 + 1050);
  const o = m.submit({ side: 'buy', qty: 100 }); assert.equal(fills.length, 0, 'still in flight');
  m.advanceTo(T0 + 2000); assert.equal(fills[0].price, 100.06); assert.equal(fills[0].time, T0 + 1200); assert.ok(fills[0].slippageBps > 0); assert.equal(o.latencyMs, 150);
});

test('displayed size: big market orders fill in pieces as liquidity shows up', () => {
  const d = base({ quotes: [[T0 + 1000, 99.99, 300, 100.0, 200], [T0 + 1010, 99.99, 300, 100.01, 200], [T0 + 1020, 99.99, 300, 100.02, 400]] });
  const { m, fills } = mk(d); m.advanceTo(T0 + 1000); m.submit({ side: 'buy', qty: 500 }); m.advanceTo(T0 + 2000);
  assert.deepEqual(fills.map((f) => [f.qty, f.price]), [[200, 100.0], [200, 100.01], [100, 100.02]]);
  assert.equal(fills.at(-1).done, true); assert.equal(fills.reduce((s, f) => s + f.commission, 0), 2.5, 'commission per order: 500 × $0.005');
});

test('queue position: joining the bid fills only after the shares ahead of you trade', () => {
  const d = base({ quotes: [[T0 + 1000, 100.0, 1000, 100.02, 500]], trades: [[T0 + 1100, 100.0, 600, 'Q', '@'], [T0 + 1200, 100.0, 500, 'Q', '@'], [T0 + 1300, 99.99, 50, 'Q', '@']] });
  const { m, fills } = mk(d); m.advanceTo(T0 + 1000); const o = m.submit({ side: 'buy', qty: 150, limit: 100.0 });
  assert.equal(o.queueAhead, 1000); m.advanceTo(T0 + 1150); assert.equal(fills.length, 0, '600 of 1000 ahead traded');
  m.advanceTo(T0 + 1250); assert.equal(fills[0].qty, 100, '1100 traded at 100.00 → 100 of ours'); assert.equal(fills[0].liquidity, 'maker');
  m.advanceTo(T0 + 1350); assert.equal(fills[1].qty, 50, 'print through our price fills the rest'); assert.equal(fills[1].price, 100.0);
});

test('behind the best bid: only a trade-through fills; cancels take latency too', () => {
  const d = base({ quotes: [[T0 + 1000, 100.0, 1000, 100.02, 500]], trades: [[T0 + 1100, 99.98, 300, 'Q', '@'], [T0 + 1180, 99.97, 40, 'Q', '@']] });
  const { m, fills, events } = mk(d, { latencyMs: 100 }); m.advanceTo(T0 + 1000);
  const o = m.submit({ side: 'buy', qty: 100, limit: 99.98 }); m.advanceTo(T0 + 1150); assert.equal(o.queueAhead, null); assert.equal(fills.length, 0, 'print AT our price with unknown depth ahead');
  m.cancel(o.id); m.advanceTo(T0 + 1300);
  assert.equal(fills[0].qty, 40, 'filled while the cancel was in flight'); assert.equal(events.at(-1)[1], 'canceled'); assert.match(events.at(-1)[2], /partly filled/);
});

test('stop triggers on a regular print; bracket children are OCO', () => {
  const d = base({ quotes: [[T0 + 1000, 99.99, 500, 100.0, 500], [T0 + 2890, 98.9, 500, 98.92, 500]], trades: [[T0 + 2000, 101, 100, 'Q', '@W'], [T0 + 2900, 98.95, 100, 'Q', '@']] });
  const { m, fills, events } = mk(d); m.advanceTo(T0 + 1000); m.submit({ side: 'buy', qty: 100, tp: 102, sl: 99 });
  m.advanceTo(T0 + 2500); assert.equal(fills.length, 1, 'average-price print (W) does not count'); assert.equal(m.orders.size, 2, 'tp + sl live');
  m.advanceTo(T0 + 4000); assert.equal(fills.length, 2); assert.equal(fills[1].order.tag, 'stop loss'); assert.equal(fills[1].price, 98.9, 'stop became a market sell into the bid');
  assert.ok(events.some(([, s, r]) => s === 'canceled' && /OCO/.test(r))); assert.equal(m.orders.size, 0);
});

test('saved one-second bars keep their point-in-time values as the same candle develops', () => {
  const { m } = mk(base({ trades: [[T0 + 100, 10, 2, 'Q', '@'], [T0 + 550, 11, 5, 'Q', '@']] }));
  m.advanceTo(T0 + 200);
  const earlier = m.bars(1, 1).at(-1);
  assert.equal(earlier.close, 10);
  assert.equal(earlier.volume, 2);
  m.advanceTo(T0 + 600);
  const latest = m.bars(1, 1).at(-1);
  assert.equal(latest.time, earlier.time);
  assert.equal(latest.close, 11);
  assert.equal(latest.volume, 7);
  assert.equal(earlier.close, 10);
  assert.equal(earlier.high, 10);
  assert.equal(earlier.volume, 2);
});

test('no lookahead: everything visible at time T equals the data truncated at T', () => {
  const d = session(7, 6), { m } = mk(d);
  for (const frac of [0.13, 0.41, 0.77, 0.99]) {
    const T = d.start + frac * (d.end - d.start); m.advanceTo(T);
    const cut = d.trades.filter((t) => t[0] <= T), regular = cut.filter((t) => !/[WZ479PCNRHMQVBG]/.test(t[4]));
    const secBars = []; for (const [t, p, s] of regular) { const b = secBars.at(-1), k = Math.floor(t / 1000); if (b && b.time === k) { b.high = Math.max(b.high, p); b.low = Math.min(b.low, p); b.close = p; b.volume += s; } else secBars.push({ time: k, open: p, high: p, low: p, close: p, volume: s }); }
    const got = m.bars(5, 1e6).filter((b) => b.time >= d.start / 1000);
    assert.deepEqual(got.map(({ buy, ...b }) => b), resample(secBars, 5), 'bars at ' + frac);
    assert.ok(got.every((b) => b.buy >= 0 && b.buy <= b.volume), 'aggressor-buy volume within the bar volume');
    assert.ok(m.bars(60, 1e6).every((b) => b.time <= T / 1000));
    const lastQ = d.quotes.filter((q) => q[0] <= T).at(-1); assert.equal(m.quote.bid, lastQ[1]); assert.equal(m.quote.ask, lastQ[3]);
    assert.equal(m.tape(1)[0].t, cut.at(-1)[0] / 1000); assert.ok(m.news().every((n) => n.time <= T));
  }
  assert.equal(m.news().length, 2);
});

test('backtest: full speed, deterministic, strategies only ever see the past', () => {
  const d = session(3, 10); let peeked = 0;
  const strat = { barSec: 60,
    onBar(bar, ctx) { if (bar.time + 60 > ctx.now / 1000 + 1e-9) peeked++; const b = ctx.bars(60, 5); if (b.at(-1).time * 1000 > ctx.now) peeked++;
      const pos = ctx.position; if (pos === 0 && bar.close > bar.open) ctx.buy(100); else if (pos > 0) ctx.sell(pos); } };
  const r1 = backtest(d, strat, { latencyMs: 120 }), r2 = backtest(d, strat, { latencyMs: 120 });
  assert.equal(peeked, 0); assert.equal(r1.pnl, r2.pnl, 'same seed, same result'); assert.ok(r1.fills.length > 2); assert.ok(r1.fees > 0);
  assert.ok(r1.eventsPerSec > 100000, `throughput ${r1.eventsPerSec}/s`); assert.equal(r1.events, d.trades.length + d.quotes.length);
});

// ------------------------------------------------------------------ Alpaca data layer + server
const SYN = session(11, 5, nyTime('2026-12-02', '09:30'));
const ns = (ms) => new Date(Math.floor(ms)).toISOString().replace('Z', '') + String(Math.round((ms % 1) * 1e6)).padStart(6, '0') + 'Z';
let calls = [];
async function alpacaMock(url) {
  const u = new URL(String(url)); calls.push(u.pathname + u.search);
  const json = (o, st = 200) => ({ ok: st < 400, status: st, text: async () => JSON.stringify(o), json: async () => o });
  if (u.hostname === 'data.alpaca.markets') {
    const kind = u.pathname.split('/').pop(), lim = +u.searchParams.get('limit'), off = +(u.searchParams.get('page_token') || 0), sym = u.searchParams.get('symbols');
    if (kind === 'news') return json({ news: [{ created_at: new Date(SYN.start + 60000).toISOString(), headline: 'Test headline', source: 'benzinga', url: 'x' }] });
    const s0 = Date.parse(u.searchParams.get('start')), e0 = Date.parse(u.searchParams.get('end'));
    let rows = kind === 'trades' ? SYN.trades.filter((t) => t[0] >= s0 && t[0] <= e0).map((t) => ({ t: ns(t[0]), p: t[1], s: t[2], x: t[3], c: [...t[4]] }))
      : kind === 'quotes' ? SYN.quotes.filter((q) => q[0] >= s0 && q[0] <= e0).map((q) => ({ t: ns(q[0]), bp: q[1], bs: u.searchParams.get('start') < '2025-11-03' ? q[2] / 100 : q[2], ap: q[3], as: q[4] }))
      : SYN.bars.slice(-200).map((b) => ({ t: new Date(b.time * 1000).toISOString(), o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume }));
    const page = rows.slice(off, off + Math.min(lim, 3000)); // small pages to exercise paging
    return json({ [kind]: { [sym]: page }, next_page_token: off + page.length < rows.length ? String(off + page.length) : null });
  }
  if (u.hostname.includes('ecb.europa.eu')) return { ok: true, status: 200, text: async () => "<Cube currency='USD' rate='1.10'/>" };
  return json({}, 404);
}

test('Alpaca layer: SIP + raw bars, paging, disk cache, 15-minute rule, missing keys', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nec-ticks-'));
  const t = new AlpacaTicks({ key: 'k', secret: 's', fetch: alpacaMock, cacheDir: dir, gapMs: 0, now: () => Date.parse('2026-12-03T13:00:00Z') });
  calls = []; const w = await t.window('test', '2026-12-02', { from: '09:30', to: '09:35' });
  const inWin = (x) => x[0] >= w.start && x[0] <= w.end; assert.equal(w.trades.length, SYN.trades.filter(inWin).length); assert.equal(w.quotes.length, SYN.quotes.filter(inWin).length); assert.ok(calls.filter((c) => c.includes('/quotes')).length > 1, 'paged');
  assert.ok(calls.every((c) => !/\/(trades|quotes|bars)\?/.test(c) || c.includes('feed=sip'))); assert.ok(calls.some((c) => c.includes('/bars?') && c.includes('adjustment=raw')), 'raw prices: no adjustments known only later');
  assert.ok(Math.abs(w.trades[0][0] - SYN.trades[0][0]) < 1e-3, 'nanosecond timestamps survive');
  calls = []; await t.window('TEST', '2026-12-02', { from: '09:30', to: '09:35' }); assert.equal(calls.length, 0, 'served from disk cache');
  await assert.rejects(t.window('TEST', '2026-12-03', { from: '07:50', to: '08:00' }), /15 minutes/);
  await assert.rejects(new AlpacaTicks({}).window('TEST', '2026-12-02'), /ALPACA_KEY_ID/);
});

test('server: replay a session, trade it with latency, everything point in time', async () => {
  const hub = new FeedHub({ fetch: alpacaMock, WebSocket: null, alpacaKey: 'k', alpacaSecret: 's' }); hub.ticks.gapMs = 0; hub.ticks.now = () => Date.parse('2026-12-03T13:00:00Z');
  const srv = await createServer({ port: 0, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nec-q-')), hub, quiet: true }), B = `http://127.0.0.1:${srv.port}`;
  const call = (m, p, b, tok) => fetch(B + p, { method: m, headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    const rp = (await call('POST', '/api/quant/replay', { symbol: 'TEST', date: '2026-12-02', from: '09:30', to: '09:35', paused: true, latencyMs: 200, jitterMs: 0 })).body;
    assert.equal(rp.id, 'REPLAY:TEST_20261202_0930T'); assert.equal(rp.nyTime, '09:30:00');
    const market = srv.hub.markets.get(rp.id); market.advanceTo(SYN.start + 30000);
    const bars = (await call('GET', `/api/bars?symbol=${rp.id}&interval=1m&limit=5000`)).body.bars; assert.ok(bars.at(-1).time * 1000 <= market.clock, 'no bar from the future');
    assert.equal((await call('GET', `/api/quant/news?symbol=${rp.id}`)).body.news.length, 0, 'headline at 09:31 not visible at 09:30:30');
    // order flow for agents: footprint from Lee-Ready sides, only up to the replay clock; delta indicator agrees
    const fp = (await call('GET', `/api/footprint?symbol=${rp.id}&interval=1m&n=5&row=0.05`)).body;
    assert.ok(fp.bars.length >= 1 && fp.bars.every((b) => b.time * 1000 <= market.clock), 'footprint has no future bar');
    const vol = fp.bars.reduce((s, b) => s + b.rows.reduce((t, r) => t + r[1] + r[2], 0), 0); assert.ok(vol > 0 && fp.method.startsWith('Lee-Ready'));
    const dl = (await call('GET', `/api/indicators?symbol=${rp.id}&interval=1m&studies=delta&last=1`)).body.studies[0].outputs.v[0];
    assert.ok(Math.abs(dl - fp.bars.at(-1).delta) < 1e-6, `delta indicator ${dl} = footprint delta ${fp.bars.at(-1).delta}`);
    const cone = (await call('GET', `/api/cone?symbol=${rp.id}&interval=1m&horizon=10`)).body; assert.match(cone.source, /realized/); assert.ok(cone.cone.at(-1).plus1 > cone.cone.at(-1).minus1);
    const a = (await call('POST', '/api/accounts', { name: 'quant', cash: 100000 })).body;
    const o = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: rp.id, side: 'buy', qty: 50 }, a.token)).body; assert.equal(o.status, 'submitted');
    market.advanceTo(market.clock + 150); assert.equal((await call('GET', `/api/accounts/${a.id}/orders/${o.id}`)).body.status, 'submitted', 'still in flight after 150 ms');
    market.advanceTo(market.clock + 2000); const f = (await call('GET', `/api/accounts/${a.id}/fills`)).body.fills;
    assert.equal(f.reduce((s, x) => s + x.qty, 0), 50); assert.equal(f[0].ccy, 'USD'); assert.equal(f[0].costs.liquidity, 'taker'); assert.equal(f[0].costs.latencyMs, 200);
    const lim = (await call('POST', `/api/accounts/${a.id}/orders`, { symbol: rp.id, side: 'sell', qty: 50, type: 'limit', limit: 999 }, a.token)).body; market.advanceTo(market.clock + 500);
    assert.equal((await call('GET', `/api/accounts/${a.id}/orders/${lim.id}`)).body.status, 'open');
    const c = (await call('DELETE', `/api/accounts/${a.id}/orders/${lim.id}`, null, a.token)).body; assert.equal(c.cancelRequested, 1);
    assert.equal((await call('GET', `/api/accounts/${a.id}/orders/${lim.id}`)).body.status, 'open', 'cancel in flight'); market.advanceTo(market.clock + 500);
    assert.equal((await call('GET', `/api/accounts/${a.id}/orders/${lim.id}`)).body.status, 'canceled');
    const s = (await call('GET', '/api/accounts/' + a.id)).body; assert.equal(s.positions[0].qty, 50); assert.ok(s.fees > 0);
    // headless backtest through the CLI, data via the server (cached)
    const { stdout } = await promisify(execFile)(process.execPath, ['bin/nec.mjs', 'quant', 'run', 'examples/opening-range.mjs', 'TEST', '--date', '2026-12-02', '--from', '09:30', '--to', '09:35', '--json'], { env: { ...process.env, NEC_URL: B, NEC_HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'nec-cli-')) } });
    const r = JSON.parse(stdout); assert.equal(r.symbol, 'TEST'); assert.ok(r.events > 1000); assert.equal(r.assumptions.secFeePerMillion, 20.6);
  } finally { await srv.close(); }
});

test('live stocks: Alpaca IEX websocket (one shared connection, auth → subscribe → real-time prints)', async () => {
  class WS { static all = []; constructor(url) { this.url = url; this.sent = []; this.readyState = 1; WS.all.push(this); setTimeout(() => this.onmessage?.({ data: JSON.stringify([{ T: 'success', msg: 'connected' }]) }), 5); }
    send(m) { const x = JSON.parse(m); this.sent.push(x); if (x.action === 'auth') setTimeout(() => this.onmessage?.({ data: JSON.stringify([{ T: 'success', msg: 'authenticated' }]) }), 5);
      if (x.action === 'subscribe') setTimeout(() => this.onmessage?.({ data: JSON.stringify(x.trades.flatMap((S) => [{ T: 'q', S, bp: 100.0, bs: 300, ap: 100.02, as: 200, t: '2026-12-03T15:00:00.000000001Z' }, { T: 't', S, p: 100.01, s: 50, t: '2026-12-03T15:00:00.100000000Z' }])) }), 5); }
    close() { this.readyState = 3; this.onclose?.(); } }
  const hub = new FeedHub({ fetch: async () => ({ ok: false, status: 500, text: async () => '{}', json: async () => ({}) }), WebSocket: WS, alpacaKey: 'k', alpacaSecret: 's' });
  const got = []; const offA = hub.subscribe('ALP:AAPL', (t) => got.push(t)), offM = hub.subscribe('ALP:MSFT', (t) => got.push(t));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(WS.all.length, 1, 'one websocket for all symbols (free plan limit)'); assert.equal(WS.all[0].url, 'wss://stream.data.alpaca.markets/v2/iex');
  assert.deepEqual(WS.all[0].sent[0], { action: 'auth', key: 'k', secret: 's' });
  const a = got.filter((t) => t.symbol === 'ALP:AAPL'); assert.equal(a.at(-1).last, 100.01); assert.equal(a.at(-1).bid, 100); assert.equal(a.at(-1).size, 50); assert.equal(a.at(-1).feed, 'iex');
  assert.ok(got.some((t) => t.symbol === 'ALP:MSFT')); assert.equal(hub.feedOf(hub.resolve('ALP:AAPL')), 'iex');
  offA(); offM(); hub.close?.();
});
