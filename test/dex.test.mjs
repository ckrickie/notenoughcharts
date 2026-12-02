// Real meme coins: DEX client, fee/cost model, security flags, and server trading on real-pool snapshots.
// Network is mocked with responses captured from GeckoTerminal / DexScreener / GoPlus on 2026-12-02.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DexClient, parseDexId, poolFee, roundTrip, normSecurity, quoteFromPair, normPair } from '../src/dex.js';
import { FeedHub } from '../server/feeds.mjs';
import { createServer } from '../server/server.mjs';

const FX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'dex');
const load = (f) => JSON.parse(fs.readFileSync(path.join(FX, f), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const POOL = 'Fe7bpDYCs74GqiCUF14HwgUMToPKV1d9mDYVX5BTohFr', ID = 'DEX:solana:' + POOL;
const HP = '0x00000000000000000000000000000000000ba0ba', HP_TOKEN = '0x000000000000000000000000000000000000bad1';
const NOW = Math.floor(Date.now() / 60000) * 60;

const resp = (obj, status = 200) => ({ ok: status < 400, status, text: async () => (typeof obj === 'string' ? obj : JSON.stringify(obj)), json: async () => obj });
function ohlcvRows(u) { // synthetic GeckoTerminal OHLCV, newest first, honours limit/before_timestamp
  const q = new URL(u).searchParams, lim = +q.get('limit') || 100, step = u.includes('/minute') ? 60 * (+q.get('aggregate') || 1) : u.includes('/hour') ? 3600 * (+q.get('aggregate') || 1) : 86400;
  let end = q.get('before_timestamp') ? Math.floor(+q.get('before_timestamp') / step) * step : Math.floor(NOW / step) * step; const rows = [];
  for (let i = 0; i < lim && end > NOW - 86400 * 3; i++, end -= step) { const p = 0.015 + Math.sin(end / 3000) * 0.001; rows.push([end, p, p * 1.01, p * 0.99, p * 1.002, 1000]); }
  return { data: { attributes: { ohlcv_list: rows } } };
}
const dsPair = load('ds_pair.json').pairs[0];
const hpPair = { ...dsPair, chainId: 'ethereum', dexId: 'uniswap', labels: ['v2'], pairAddress: HP, baseToken: { address: HP_TOKEN, name: 'Bait', symbol: 'BAIT' }, quoteToken: { address: '0xc02a', name: 'Wrapped Ether', symbol: 'WETH' }, priceUsd: '0.001', priceNative: '0.0000006', liquidity: { usd: 50000 }, marketCap: 200000 };
let gtCalls = 0, fail429 = 0;
async function mockFetch(url) {
  const u = String(url);
  if (u.includes('geckoterminal.com') || u.includes('coingecko.com')) {
    gtCalls++; if (fail429 > 0) { fail429--; return resp({ status: { error_code: 429, error_message: 'rate limit' } }, 429); }
    if (u.includes('/trending_pools') || u.includes('/new_pools')) return resp(load('gt_trending.json'));
    if (u.includes('/ohlcv/')) return resp(ohlcvRows(u));
    if (u.includes('/search/pools')) return resp({ data: [], included: [] });
  }
  if (u.includes('api.dexscreener.com/latest/dex/pairs/')) { const addrs = u.split('/').pop().split(','); return resp({ pairs: [dsPair, hpPair].filter((p) => addrs.some((a) => a.toLowerCase() === p.pairAddress.toLowerCase())) }); }
  if (u.includes('api.dexscreener.com/latest/dex/search')) return resp({ pairs: [dsPair] });
  if (u.includes('gopluslabs.io/api/v1/solana/')) return resp(load('goplus_sol.json'));
  if (u.includes('gopluslabs.io/api/v1/token_security/1')) return resp({ code: 1, result: { [HP_TOKEN]: { is_honeypot: '1', buy_tax: '0.05', sell_tax: '1', cannot_sell_all: '1', is_open_source: '0', lp_holders: [{ address: '0xdev', percent: '0.9', is_locked: 0, is_contract: 0 }] } } });
  if (u.includes('ticker/price?symbols=')) return resp([{ symbol: 'SOLUSDT', price: '72.4' }, { symbol: 'ETHUSDT', price: '1675' }, { symbol: 'BNBUSDT', price: '600' }]);
  if (u.includes('ticker/24hr?symbols=')) return resp([{ symbol: 'PEPEUSDT', lastPrice: '0.00000346', priceChangePercent: '-5.4', quoteVolume: '30000000' }, { symbol: 'WIFUSDT', lastPrice: '0.1375', priceChangePercent: '1.2', quoteVolume: '9000000' }]);
  if (u.includes('bookTicker?symbols=')) return resp([{ symbol: 'PEPEUSDT', bidPrice: '0.00000345', askPrice: '0.00000346' }, { symbol: 'WIFUSDT', bidPrice: '0.1375', askPrice: '0.1376' }]);
  if (u.includes('ecb.europa.eu')) return resp("<Cube time='2026-12-01'><Cube currency='USD' rate='1.10'/></Cube>");
  return resp('nope', 404);
}

// ------------------------------------------------------------------ pure functions
test('DEX ids keep Solana case, lower-case EVM addresses', () => {
  assert.equal(parseDexId('dex:SOLANA:' + POOL).id, ID);
  assert.equal(parseDexId('DEX:eth:0xA43fe16908251ee70ef74718545e4fe6c5ccec9f').address, '0xa43fe16908251ee70ef74718545e4fe6c5ccec9f');
  assert.equal(parseDexId('BTCUSDT'), null);
});

test('pool fee model: pump.fun curve, PumpSwap tiers, named tiers, GoPlus pool fee', () => {
  assert.equal(poolFee({ dex: 'pump-fun' }).bps, 125);
  assert.equal(poolFee({ dex: 'pumpswap', mcapUsd: 1e5 }).bps, 125, 'fresh graduate');
  assert.equal(poolFee({ dex: 'pumpswap', mcapUsd: 14e6 }).bps, 40);
  assert.equal(poolFee({ dex: 'pumpswap', mcapUsd: 5e8 }).bps, 30, 'floor');
  assert.equal(poolFee({ dex: 'uniswap_v3', name: 'PEPE / WETH 1%' }).bps, 100);
  assert.equal(poolFee({ dex: 'raydium' }).bps, 25);
  assert.equal(poolFee({ dex: 'raydium', goplusFeeRate: 0.01 }).bps, 100);
});

test('security: EVM honeypot is unsellable, Solana freeze authority is flagged', () => {
  const hp = normSecurity('eth', { is_honeypot: '1', buy_tax: '0.05', sell_tax: '1', lp_holders: [{ percent: '0.9', is_locked: 0, is_contract: 0, address: '0xdev' }] });
  assert.equal(hp.canSell, false); assert.equal(hp.taxBuy, 0.05); assert.ok(hp.flags.some((f) => /HONEYPOT/.test(f))); assert.ok(hp.flags.some((f) => /unlocked wallets/.test(f)));
  const ok = normSecurity('eth', { is_honeypot: '0', buy_tax: '0', sell_tax: '0', lp_holders: [{ percent: '0.99', is_locked: 0, is_contract: 1, address: '0xtoken' }] });
  assert.equal(ok.canSell, true); assert.equal(ok.flags.length, 0, 'LP held by a contract is not a rug flag');
  const sol = normSecurity('solana', { freezable: { status: '1' }, mintable: { status: '0' }, holders: [] });
  assert.match(sol.flags[0], /freeze/);
  const real = normSecurity('solana', Object.values(load('goplus_sol.json').result)[0]);
  assert.equal(real.canSell, true); assert.equal(real.source, 'GoPlus (Solana beta)');
});

test('quote and round-trip cost from a real pool snapshot', () => {
  const pair = normPair(dsPair), q = quoteFromPair(pair, { nativeUsd: 72.4 });
  assert.equal(q.amm, true); assert.equal(q.feeBps, 40, 'PumpSwap at ~14M mcap'); assert.equal(q.liquidity, 597937 / 2);
  assert.ok(Math.abs(q.netFee - 0.0724) < 1e-3, '0.001 SOL priority+base fee');
  const rt = roundTrip(q, 1000); assert.ok(Math.abs(rt.parts.impact - 2 * 1000 / (597937 / 2) * 100) < 0.01); assert.equal(rt.parts.swapFees, 0.8);
  assert.equal(roundTrip({ ...q, canSell: false }, 100).pct, 100, 'honeypot = total loss');
});

// ------------------------------------------------------------------ client
test('GeckoTerminal calls are spaced, cached, retried after 429, and OHLCV pages + resamples', async () => {
  const c = new DexClient({ fetch: mockFetch, gtGapMs: 40, retryMs: 50 });
  gtCalls = 0; const t0 = Date.now();
  await Promise.all([c.trending('solana'), c.trending('solana'), c.newPools('solana')]);
  assert.equal(gtCalls, 2, 'identical request served from cache'); assert.ok(Date.now() - t0 >= 40, 'second call waited for the gap');
  fail429 = 1; const t = await c.newPools('eth'); assert.equal(t.length, 6, 'retried after 429');
  const b1 = await c.ohlcv(ID, 60, { limit: 1500 }); assert.equal(b1.length, 1500, 'paged beyond 1000');
  assert.ok(b1.every((b, i) => !i || b.time - b1[i - 1].time === 60));
  const b30 = await c.ohlcv(ID, 1800, { limit: 50 }); assert.equal(b30.length, 50); assert.equal(b30[1].time - b30[0].time, 1800, '30m resampled from 15m');
  await assert.rejects(c.ohlcv(ID, 5, {}), /1-minute/);
});

// ------------------------------------------------------------------ server
let srv, base;
test.before(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nec-dex-'));
  const hub = new FeedHub({ fetch: mockFetch, WebSocket: null, dexPollSec: 0.15, dex: new DexClient({ fetch: mockFetch, gtGapMs: 5, retryMs: 10 }) });
  srv = await createServer({ port: 0, dataDir: dir, hub, quiet: true }); base = `http://127.0.0.1:${srv.port}`;
});
test.after(async () => { await srv.close(); });
const get = (p) => fetch(base + p).then(async (r) => ({ status: r.status, body: await r.json() }));
const post = (p, b, tok) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...(tok ? { authorization: 'Bearer ' + tok } : {}) }, body: JSON.stringify(b || {}) }).then(async (r) => ({ status: r.status, body: await r.json() }));

test('server: DEX resolve, bars, trending, info, Binance memes', async () => {
  assert.equal((await get('/api/resolve?symbol=' + encodeURIComponent('dex:solana:' + POOL))).body.id, ID);
  const b = (await get(`/api/bars?symbol=${encodeURIComponent(ID)}&interval=5m&limit=100`)).body; assert.equal(b.bars.length, 100); assert.equal(b.ccy, 'USD'); assert.equal(b.feed, 'live');
  assert.equal((await get('/api/dex/trending?network=solana')).body.pools.length, 6);
  const info = (await get('/api/dex/info?symbol=' + encodeURIComponent(ID))).body;
  assert.equal(info.fee.swapBps, 40); assert.equal(info.security.canSell, true); assert.ok(info.roundTrip100.pct > 0.8);
  const bm = (await get('/api/memes/binance')).body.coins; assert.equal(bm[0].id, 'BINANCE:PEPEUSDT'); assert.ok(bm[0].spreadBps > 25, 'PEPE 1-tick spread is ~29 bp');
  const s = (await get('/api/search?q=claudia')).body.results; assert.ok(s.some((r) => r.id === ID));
});

test('server: paper swap on a real pool pays swap fee, network fee and price impact', async () => {
  const a = (await post('/api/accounts', { name: 'degen', cash: 10000, slippageBps: 0 })).body;
  const buy = (await post(`/api/accounts/${a.id}/orders`, { symbol: ID, side: 'buy', notional: 1000 }, a.token)).body;
  assert.equal(buy.status, 'filled'); assert.equal(buy.symbol, ID, 'case preserved through the order path');
  const f = (await get(`/api/accounts/${a.id}/fills`)).body.fills[0];
  assert.equal(f.costs.feeBps, 40); assert.ok(Math.abs(f.costs.network - 0.0724 / 1.10) < 0.01, 'network fee in EUR');
  const usd = f.qty * 0.01492; assert.ok(Math.abs(f.costs.impactBps - usd / (597937 / 2) * 1e4) < 1, 'impact = order / pool depth');
  assert.ok(f.price > 0.01492, 'bought above pool price');
  const sell = (await post(`/api/accounts/${a.id}/orders`, { symbol: ID, side: 'sell', qty: f.qty }, a.token)).body; assert.equal(sell.status, 'filled');
  const s = (await get('/api/accounts/' + a.id)).body; const loss = 10000 - s.equity;
  assert.ok(loss > 1000 * 0.008 && loss < 1000 * 0.03, `round trip cost ${loss.toFixed(2)} € on 1000 €`);
  assert.equal((await post(`/api/accounts/${a.id}/orders`, { symbol: ID, side: 'sell', qty: 1 }, a.token)).body.status, 'rejected', 'cannot short an AMM token');
});

test('server: honeypot can be bought but not sold; DEX replay keeps fees and depth', async () => {
  const HID = 'DEX:eth:' + HP;
  const a = (await post('/api/accounts', { name: 'victim', cash: 1000 })).body;
  await get('/api/quote?symbol=' + encodeURIComponent(HID)); await sleep(400); // security check arrives with the stream
  const buy = (await post(`/api/accounts/${a.id}/orders`, { symbol: HID, side: 'buy', notional: 100 }, a.token)).body; assert.equal(buy.status, 'filled');
  const f = (await get(`/api/accounts/${a.id}/fills`)).body.fills[0]; assert.ok(f.tax > 4, '5% buy tax charged'); assert.ok(f.costs.network > 1, 'Ethereum gas');
  const sell = (await post(`/api/accounts/${a.id}/orders`, { symbol: HID, side: 'sell', qty: f.qty }, a.token)).body;
  assert.equal(sell.status, 'rejected'); assert.match(sell.reason, /honeypot/);
  const r = (await post('/api/replay', { symbol: ID, interval: '1m', bars: 600, speed: 50 })).body; assert.match(r.id, /^REPLAY:CLAUDIA_/);
  const q = (await get('/api/quote?symbol=' + r.id)).body; assert.equal(q.feeBps, 40); assert.ok(q.liquidity > 1000);
});
