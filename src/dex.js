// Real on-chain DEX data (meme coins) for NotEnoughCharts — works in the browser and in Node.
//   history  : GeckoTerminal pool OHLCV (free, keyless ≈10 calls/min → queued + cached; 1m candles and up)
//   quotes   : DexScreener pairs (free, 300 req/min, batched up to 30 pools per call)
//   security : GoPlus token security (honeypot, buy/sell tax, freeze/mint authority)
// Symbol ids: DEX:<network>:<poolAddress>   e.g. DEX:solana:Fe7bpDYCs74GqiCUF14HwgUMToPKV1d9mDYVX5BTohFr
// Network ids follow GeckoTerminal (solana, eth, base, bsc, arbitrum, polygon_pos, avax, ...).
// Prices are in USD. Fills on these symbols are modelled as swaps against the pool, see quoteFromPair().
import { resample } from './bars.js';

const GT = 'https://api.geckoterminal.com/api/v2';
const CG_ONCHAIN = 'https://api.coingecko.com/api/v3/onchain';
const DS = 'https://api.dexscreener.com/latest/dex';
const GP = 'https://api.gopluslabs.io/api/v1';

export const NETWORKS = {
  solana: { name: 'Solana', ds: 'solana', gp: 'solana', native: 'SOL', gasNative: 0.001, nativeUsd: 100 },
  eth: { name: 'Ethereum', ds: 'ethereum', gp: '1', native: 'ETH', gasUsd: 1.5 },
  base: { name: 'Base', ds: 'base', gp: '8453', native: 'ETH', gasUsd: 0.02 },
  bsc: { name: 'BNB Chain', ds: 'bsc', gp: '56', native: 'BNB', gasUsd: 0.05 },
  arbitrum: { name: 'Arbitrum', ds: 'arbitrum', gp: '42161', native: 'ETH', gasUsd: 0.03 },
  polygon_pos: { name: 'Polygon', ds: 'polygon', gp: '137', native: 'POL', gasUsd: 0.01 },
  avax: { name: 'Avalanche', ds: 'avalanche', gp: '43114', native: 'AVAX', gasUsd: 0.05 },
  sui: { name: 'Sui', ds: 'sui', native: 'SUI', gasUsd: 0.01 },
  ton: { name: 'TON', ds: 'ton', native: 'TON', gasUsd: 0.05 },
  tron: { name: 'Tron', ds: 'tron', gp: 'tron', native: 'TRX', gasUsd: 0.5 },
};
const DS2GT = Object.fromEntries(Object.entries(NETWORKS).map(([k, v]) => [v.ds, k]));
export const gtNetwork = (dsChain) => DS2GT[dsChain] || dsChain;

// GeckoTerminal supports minute 1/5/15, hour 1/4/12, day 1 (seconds are paid-only); everything else is resampled.
const GT_TF = { 60: ['minute', 1], 300: ['minute', 5], 900: ['minute', 15], 3600: ['hour', 1], 14400: ['hour', 4], 43200: ['hour', 12], 86400: ['day', 1] };
const nativeOf = (sec) => GT_TF[sec] ? sec : [86400, 43200, 14400, 3600, 900, 300, 60].find((s) => sec % s === 0 && sec >= s) || 60;

const EVM = /^0x[0-9a-fA-F]{40}$/;
/** parse "DEX:solana:Addr" (case of the address is preserved — Solana addresses are case-sensitive) */
export function parseDexId(s) {
  const m = String(s || '').trim().match(/^DEX:([a-z0-9_-]+):([^\s/?#]+)$/i); if (!m) return null;
  const network = m[1].toLowerCase(), address = EVM.test(m[2]) ? m[2].toLowerCase() : m[2];
  return { id: `DEX:${network}:${address}`, network, address };
}
export const dexId = (network, address) => parseDexId(`DEX:${network}:${address}`)?.id || `DEX:${network}:${address}`;

/** Swap fee of a pool in basis points. Many pools publish no fee via free APIs, so `source` says how sure we are. */
export function poolFee({ dex = '', labels = [], name = '', mcapUsd = 0, goplusFeeRate } = {}) {
  const d = String(dex).toLowerCase(), L = (labels || []).map((x) => String(x).toLowerCase());
  if (goplusFeeRate > 0) return { bps: +(goplusFeeRate * 1e4).toFixed(2), source: 'pool (GoPlus)' };
  const named = String(name).match(/(\d+(?:\.\d+)?)%\s*$/); // GeckoTerminal names v3/v4 pools "PEPE / WETH 0.3%"
  if (named) return { bps: +named[1] * 100, source: 'pool fee tier' };
  if (/^pump-?fun/.test(d) || d === 'pumpfun') return { bps: 125, source: 'pump.fun bonding curve (flat 1.25%)' };
  if (/pumpswap/.test(d)) { // tiered by market cap (1.25% just after graduation → 0.30% floor); thresholds are SOL-based, this is an approximation
    const t = [[3e5, 125], [6e5, 105], [1e6, 95], [2e6, 80], [4e6, 65], [8e6, 50], [15e6, 40], [30e6, 35]].find(([cap]) => mcapUsd < cap);
    return { bps: t ? t[1] : 30, source: 'PumpSwap market-cap tier (approx.)' };
  }
  if (/raydium/.test(d)) return L.includes('clmm') || /clmm/.test(d) ? { bps: 25, source: 'Raydium CLMM (assumed 0.25%, varies per pool)' } : L.includes('cpmm') || /cpmm/.test(d) ? { bps: 25, source: 'Raydium CPMM (assumed 0.25%, varies)' } : { bps: 25, source: 'Raydium AMM v4 (0.25%)' };
  if (/meteora/.test(d)) return { bps: 100, source: 'Meteora (dynamic per pool, assumed 1%)' };
  if (/orca|whirlpool/.test(d)) return { bps: 30, source: 'Orca (assumed 0.30%, varies per pool)' };
  if (/pancake/.test(d) && (L.includes('v2') || /v2/.test(d))) return { bps: 25, source: 'PancakeSwap v2 (0.25%)' };
  if (/uniswap|sushi|quickswap|camelot|traderjoe|aerodrome|velodrome/.test(d) && (L.includes('v2') || /v2/.test(d))) return { bps: 30, source: 'v2 AMM (0.30%)' };
  return { bps: 30, source: 'unknown pool type (assumed 0.30%)' };
}
const CONCENTRATED = (dex, labels) => /clmm|whirlpool|orca|meteora(?!-dbc)|v3|v4|dlmm/.test(String(dex).toLowerCase()) || (labels || []).some((x) => /clmm|dlmm|v3|v4/i.test(x));

/** USD depth of the quote side used for price impact (constant-product approximation). */
export function impactLiquidity({ dex, liquidityUsd, nativeUsd }) {
  let L = (liquidityUsd || 0) / 2;
  if (/^pump-?fun|pumpfun/.test(String(dex).toLowerCase())) L += 30 * (nativeUsd || 100); // pump.fun curve has 30 SOL of virtual reserves
  return L;
}
export function networkFeeUsd(network, nativeUsd) {
  const n = NETWORKS[network] || {}; if (n.gasNative) return n.gasNative * (nativeUsd || n.nativeUsd || 100);
  return n.gasUsd ?? 0.1;
}

/** GoPlus result → { canSell, taxBuy, taxSell, honeypot, flags[], feeRates{poolId:rate} } */
export function normSecurity(network, raw) {
  if (!raw) return null;
  const flags = [], b = (x) => x === '1' || x === 1 || x === true;
  if (network === 'solana') {
    const st = (o) => b(o?.status);
    if (st(raw.freezable)) flags.push('freeze authority (dev can freeze your tokens → you may not be able to sell)');
    if (st(raw.mintable)) flags.push('mint authority (dev can print more supply)');
    if (st(raw.balance_mutable_authority)) flags.push('balance mutable authority');
    if (st(raw.closable)) flags.push('closable token accounts');
    if (raw.transfer_hook?.length) flags.push('transfer hook');
    if (st(raw.metadata_mutable)) flags.push('metadata mutable');
    if (b(raw.non_transferable)) flags.push('non-transferable');
    const tf = raw.transfer_fee?.current_fee_rate?.fee_rate ?? raw.transfer_fee?.fee_rate; const tax = tf ? +tf / (tf > 1 ? 1e4 : 1) : 0;
    if (tax) flags.push('transfer fee ' + (tax * 100).toFixed(2) + '%');
    const top10 = (raw.holders || []).slice(0, 10).reduce((s, h) => s + (+h.percent || 0), 0);
    if (top10 > 0.3) flags.push(`top 10 holders own ${(top10 * 100).toFixed(0)}%`);
    const feeRates = {}; for (const d of raw.dex || []) if (d.id && +d.fee_rate > 0) feeRates[d.id] = +d.fee_rate;
    const frozen = st(raw.freezable) || b(raw.non_transferable);
    return { canSell: !b(raw.non_transferable), honeypot: frozen ? 'possible (freeze authority)' : false, taxBuy: tax, taxSell: tax, flags, feeRates, holders: +raw.holder_count || null, source: 'GoPlus (Solana beta)' };
  }
  const tax = (x) => (x === '' || x == null ? 0 : Math.min(1, +x || 0));
  const honeypot = b(raw.is_honeypot) || b(raw.cannot_sell_all) || tax(raw.sell_tax) >= 0.99;
  if (b(raw.is_honeypot)) flags.push('HONEYPOT'); if (b(raw.cannot_sell_all)) flags.push('cannot sell all');
  if (b(raw.is_mintable)) flags.push('mintable'); if (b(raw.hidden_owner)) flags.push('hidden owner'); if (b(raw.can_take_back_ownership)) flags.push('can take back ownership');
  if (b(raw.slippage_modifiable)) flags.push('tax modifiable'); if (b(raw.is_blacklisted)) flags.push('blacklist'); if (b(raw.transfer_pausable)) flags.push('transfers pausable');
  if (b(raw.trading_cooldown)) flags.push('trading cooldown'); if (raw.is_open_source === '0') flags.push('contract not verified');
  // rug risk = LP tokens sitting in ordinary wallets (not locked, not burned, not held by a contract such as a locker or the token itself)
  const lp = raw.lp_holders || []; const loose = lp.reduce((s, h) => s + (!b(h.is_locked) && !b(h.is_contract) && !/^0x0{36}dead$|^0x0{40}$/i.test(h.address || '') ? +h.percent || 0 : 0), 0);
  if (loose > 0.2) flags.push(`${(loose * 100).toFixed(0)}% of the LP sits in unlocked wallets (can be pulled = rug)`);
  return { canSell: !honeypot, honeypot, taxBuy: tax(raw.buy_tax), taxSell: tax(raw.sell_tax), flags, feeRates: {}, holders: +raw.holder_count || null, source: 'GoPlus' };
}

/** GeckoTerminal pool resource → flat object */
export function normPool(p, included = []) {
  const a = p.attributes, rel = p.relationships || {}, inc = new Map(included.map((x) => [x.id, x]));
  const network = p.id.slice(0, p.id.indexOf('_')), tok = (r) => { const id = r?.data?.id; const t = inc.get(id)?.attributes; return { address: id ? id.slice(id.indexOf('_') + 1) : '', symbol: t?.symbol || '', name: t?.name || '' }; };
  const [bn, qn] = String(a.name).split(' / ');
  const base = tok(rel.base_token), quote = tok(rel.quote_token); base.symbol ||= bn; quote.symbol ||= (qn || '').replace(/\s+\d.*%$/, '');
  const n = (x) => (x == null ? null : +x);
  return {
    id: dexId(network, a.address), network, address: a.address, name: a.name, dex: rel.dex?.data?.id || '', base, quote,
    priceUsd: n(a.base_token_price_usd), quoteUsd: n(a.quote_token_price_usd), liquidityUsd: n(a.reserve_in_usd), fdv: n(a.fdv_usd), mcap: n(a.market_cap_usd) || n(a.fdv_usd),
    vol: { m5: n(a.volume_usd?.m5), h1: n(a.volume_usd?.h1), h6: n(a.volume_usd?.h6), h24: n(a.volume_usd?.h24) },
    chg: { m5: n(a.price_change_percentage?.m5), h1: n(a.price_change_percentage?.h1), h6: n(a.price_change_percentage?.h6), h24: n(a.price_change_percentage?.h24) },
    txns24: a.transactions?.h24 ? a.transactions.h24.buys + a.transactions.h24.sells : null, created: a.pool_created_at ? Date.parse(a.pool_created_at) / 1000 : null,
  };
}
/** DexScreener pair → flat object (same field names as normPool where they overlap) */
export function normPair(p) {
  const network = gtNetwork(p.chainId), n = (x) => (x == null ? null : +x);
  const quoteIsNative = /^W?(SOL|ETH|BNB|AVAX|POL|MATIC|TRX|SUI|TON)$/i.test(p.quoteToken?.symbol || '');
  return {
    id: dexId(network, p.pairAddress), network, address: p.pairAddress, name: `${p.baseToken?.symbol} / ${p.quoteToken?.symbol}`, dex: p.dexId, labels: p.labels || [],
    base: { address: p.baseToken?.address, symbol: p.baseToken?.symbol, name: p.baseToken?.name }, quote: { address: p.quoteToken?.address, symbol: p.quoteToken?.symbol, name: p.quoteToken?.name },
    priceUsd: n(p.priceUsd), priceNative: n(p.priceNative), nativeUsd: quoteIsNative && +p.priceNative ? +p.priceUsd / +p.priceNative : null,
    liquidityUsd: n(p.liquidity?.usd), fdv: n(p.fdv), mcap: n(p.marketCap) || n(p.fdv), vol: { m5: n(p.volume?.m5), h1: n(p.volume?.h1), h6: n(p.volume?.h6), h24: n(p.volume?.h24) },
    chg: { m5: n(p.priceChange?.m5), h1: n(p.priceChange?.h1), h6: n(p.priceChange?.h6), h24: n(p.priceChange?.h24) },
    txns24: p.txns?.h24 ? p.txns.h24.buys + p.txns.h24.sells : null, created: p.pairCreatedAt ? p.pairCreatedAt / 1000 : null, url: p.url,
  };
}

/**
 * Build a tradeable quote from a pool snapshot. An AMM has no order book: bid = ask = pool price and the
 * real costs are the swap fee (feeBps), the network fee (netFee, USD per swap), token taxes and the price
 * impact of the order against the pool's depth (liquidity, USD on the quote side) — PaperBroker applies all of them.
 */
export function quoteFromPair(pair, { security, nativeUsd, time = Date.now() / 1000, size = 0 } = {}) {
  const goplusFeeRate = security?.feeRates?.[pair.address];
  const fee = poolFee({ dex: pair.dex, labels: pair.labels, name: pair.name, mcapUsd: pair.mcap || 0, goplusFeeRate });
  const nat = pair.nativeUsd || nativeUsd;
  return {
    symbol: pair.id, time, last: pair.priceUsd, bid: pair.priceUsd, ask: pair.priceUsd, ccy: 'USD', size, feed: 'live', amm: true,
    liquidity: impactLiquidity({ dex: pair.dex, liquidityUsd: pair.liquidityUsd, nativeUsd: nat }),
    feeBps: fee.bps, netFee: +networkFeeUsd(pair.network, nat).toFixed(4), taxBuy: security?.taxBuy || 0, taxSell: security?.taxSell || 0,
    canSell: security ? security.canSell !== false : true,
    venue: { dex: pair.dex, feeSource: fee.source, concentrated: CONCENTRATED(pair.dex, pair.labels), network: pair.network },
    name: pair.name, mcap: pair.mcap, liquidityUsd: pair.liquidityUsd,
  };
}

/** Rough cost of buying and selling back `usd` right away: swap fees ×2, impact ×2, network ×2, taxes. */
export function roundTrip(q, usd = 100) {
  const imp = q.liquidity > 0 ? usd / q.liquidity : 0, fees = 2 * (q.feeBps || 0) / 1e4, tax = (q.taxBuy || 0) + (q.taxSell || 0), net = 2 * (q.netFee || 0) / usd;
  const total = q.canSell === false || !(q.liquidity > 0) ? 1 : Math.min(1, fees + 2 * imp + tax + net);
  return { usd, pct: +(total * 100).toFixed(2), parts: { swapFees: +(fees * 100).toFixed(2), impact: +(2 * imp * 100).toFixed(2), taxes: +(tax * 100).toFixed(2), network: +(net * 100).toFixed(3) } };
}

// Meme coins listed on Binance spot: real order book and bid/ask, Binance taker fee 0.10%
export const BN_MEMES = ['DOGE', 'SHIB', 'PEPE', 'WIF', 'BONK', 'FLOKI', 'TRUMP', 'PENGU', 'PNUT', 'BOME', 'NEIRO', 'MEME', 'TURBO', 'PEOPLE', '1000SATS'].map((s) => s + 'USDT');
export const BN_TAKER_BPS = 10;
/** Binance 24h tickers + book tickers → meme board rows (prices in USDT ≈ USD) */
export function binanceMemeRows(t, b, usdToEur = 1) {
  const book = new Map((Array.isArray(b) ? b : []).map((x) => [x.symbol, x]));
  return t.map((x) => { const bk = book.get(x.symbol), bid = +(bk?.bidPrice || 0), ask = +(bk?.askPrice || 0), sp = bid > 0 ? (ask - bid) / ((ask + bid) / 2) : null;
    return { id: 'BINANCE:' + x.symbol, name: x.symbol.replace(/USDT$/, '') + ' / USDT', last: +x.lastPrice, chg24: +x.priceChangePercent, volEUR24: Math.round(+x.quoteVolume * usdToEur), bid, ask, spreadBps: sp == null ? null : +(sp * 1e4).toFixed(1), feeBps: BN_TAKER_BPS, roundTripPct: sp == null ? null : +((sp + 2 * BN_TAKER_BPS / 1e4) * 100).toFixed(3) }; })
    .sort((a, b) => b.volEUR24 - a.volEUR24);
}

export class DexError extends Error { constructor(msg, status = 502) { super(msg); this.status = status; } }

export class DexClient {
  /** cgKey: optional CoinGecko demo/pro key (higher GeckoTerminal rate limit). gtGapMs: spacing between keyless GT calls. */
  constructor({ fetch = globalThis.fetch?.bind(globalThis), cgKey = '', cgPro = false, log = () => {}, gtGapMs, retryMs = 20000, now = () => Date.now() } = {}) {
    Object.assign(this, { fetch, cgKey, cgPro, log, now, retryMs });
    this.gtGap = gtGapMs ?? (cgKey ? 2100 : 6200); this.gtNext = 0; this.gtChain = Promise.resolve();
    this.cache = new Map(); this.native = {}; // network -> USD price of native coin (learned from pools quoted in it)
  }
  async _get(url, opts) {
    let res; try { res = await this.fetch(url, opts); } catch (e) { throw new DexError('network error reaching ' + new URL(url).host + ': ' + e.message); }
    const txt = await res.text(); let j; try { j = JSON.parse(txt); } catch (e) { throw new DexError(new URL(url).host + ' answered ' + res.status, res.status === 429 ? 429 : 502); }
    if (res.status === 429 || j?.status?.error_code === 429) { const e = new DexError('rate limited by ' + new URL(url).host, 429); e.retry = true; throw e; }
    if (j?.errors?.length) throw new DexError(new URL(url).host + ': ' + (j.errors[0].title || j.errors[0].detail || 'error'), +j.errors[0].status || 502);
    return j;
  }
  _cached(key, ttlMs, fn) {
    const c = this.cache.get(key), t = this.now();
    if (c && (c.p || t - c.t < ttlMs)) return c.p || Promise.resolve(c.v);
    const p = fn().then((v) => { this.cache.set(key, { t: this.now(), v }); if (this.cache.size > 500) this.cache.delete(this.cache.keys().next().value); return v; }, (e) => { if (c) this.cache.set(key, c); else this.cache.delete(key); throw e; });
    this.cache.set(key, { ...(c || {}), p }); return p;
  }
  /** GeckoTerminal call, serialized and spaced to stay inside the free rate limit; one retry after a 429. */
  gt(path, ttlMs = 60000) {
    return this._cached('gt' + path, ttlMs, () => {
      const run = async (attempt) => {
        const wait = Math.max(0, this.gtNext - this.now()); if (wait) await new Promise((r) => setTimeout(r, wait));
        this.gtNext = this.now() + this.gtGap;
        const url = this.cgKey ? `${this.cgPro ? 'https://pro-api.coingecko.com/api/v3/onchain' : CG_ONCHAIN}${path}` : GT + path;
        const headers = { accept: 'application/json', ...(this.cgKey ? { [this.cgPro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key']: this.cgKey } : {}) };
        try { return await this._get(url, { headers }); } catch (e) { if (e.retry && attempt < 1) { this.gtNext = this.now() + this.retryMs; this.log(`GeckoTerminal rate limit — waiting ${this.retryMs / 1000} s`); return run(attempt + 1); } throw e; }
      };
      const p = this.gtChain.then(() => run(0)); this.gtChain = p.catch(() => {}); return p;
    });
  }
  _learn(list) { for (const p of list) if (p.nativeUsd > 0) this.native[p.network] = p.nativeUsd; else if (p.quoteUsd > 0 && /^W?SOL$/.test(p.quote?.symbol)) this.native[p.network] = p.quoteUsd; return list; }
  nativeUsd(network) { return this.native[network] || NETWORKS[network]?.nativeUsd; }

  // ---------------------------------------------------------------- discovery
  async trending(network = 'solana', { duration = '1h' } = {}) {
    const net = network === 'all' ? '' : `/networks/${network}`;
    const d = await this.gt(`${net}/trending_pools?include=base_token,quote_token,dex&duration=${duration}`, 60000);
    return this._learn((d.data || []).map((p) => normPool(p, d.included)));
  }
  async newPools(network = 'solana') {
    const d = await this.gt(`${network === 'all' ? '' : `/networks/${network}`}/new_pools?include=base_token,quote_token,dex`, 45000);
    return this._learn((d.data || []).map((p) => normPool(p, d.included)));
  }
  /** search by name/symbol/address via DexScreener (fast, generous limit), deepest pools first */
  async search(q, { network, limit = 20, deep = false } = {}) {
    q = String(q || '').trim(); if (!q) return [];
    const d = await this._cached('dss' + q, 30000, () => this._get(`${DS}/search?q=${encodeURIComponent(q)}`));
    let list = (d.pairs || []).map(normPair).filter((p) => p.priceUsd > 0);
    if (deep) try { // GeckoTerminal search finds the big pools DexScreener's 30-result search can miss
      const g = await this.gt(`/search/pools?query=${encodeURIComponent(q)}${network ? '&network=' + network : ''}&include=base_token,quote_token,dex`, 120000);
      const have = new Set(list.map((p) => p.id.toLowerCase()));
      for (const p of (g.data || []).map((x) => normPool(x, g.included))) if (!have.has(p.id.toLowerCase()) && p.priceUsd > 0) list.push(p);
    } catch (e) { this.log('gt search', e.message); }
    if (network) list = list.filter((p) => p.network === network);
    return this._learn(list).sort((a, b) => (b.liquidityUsd || 0) - (a.liquidityUsd || 0)).slice(0, limit);
  }
  /** pool snapshot(s) from DexScreener; pairs is a list of {network,address} — batched 30 per call per chain */
  async pairs(list, ttlMs = 2500) {
    const by = new Map(); for (const x of list) { const n = NETWORKS[x.network]?.ds || x.network; if (!by.has(n)) by.set(n, []); by.get(n).push(x.address); }
    const out = new Map();
    await Promise.all([...by].flatMap(([chain, addrs]) => { const chunks = []; for (let i = 0; i < addrs.length; i += 30) chunks.push(addrs.slice(i, i + 30)); return chunks.map(async (c) => {
      const d = await this._cached(`dsp${chain}/${c.join(',')}`, ttlMs, () => this._get(`${DS}/pairs/${chain}/${c.join(',')}`));
      for (const p of d.pairs || (d.pair ? [d.pair] : [])) { const n = normPair(p); out.set(n.id.toLowerCase(), n); }
    }); }));
    this._learn([...out.values()]);
    return list.map((x) => out.get(dexId(x.network, x.address).toLowerCase()) || null);
  }
  async pair(network, address) { const [p] = await this.pairs([{ network, address }]); if (!p) throw new DexError(`pool ${address} not found on ${network} (DexScreener)`, 404); return p; }
  async security(network, token) {
    const n = NETWORKS[network]; if (!n?.gp || !token) return null;
    const path = n.gp === 'solana' ? `/solana/token_security?contract_addresses=${token}` : `/token_security/${n.gp}?contract_addresses=${token}`;
    try {
      const d = await this._cached('gp' + path, 15 * 60000, () => this._get(GP + path));
      const raw = d?.result && (d.result[token] || d.result[token.toLowerCase()] || Object.values(d.result)[0]);
      return normSecurity(network, raw);
    } catch (e) { this.log('goplus', e.message); return null; }
  }
  /** everything about one pool: snapshot, security, fee model, a tradeable quote and the round-trip cost of 100 USD */
  async info(id) {
    const r = parseDexId(id); if (!r) throw new DexError('expected DEX:<network>:<pool address>', 400);
    const pair = await this.pair(r.network, r.address); const security = await this.security(r.network, pair.base.address);
    const quote = quoteFromPair(pair, { security, nativeUsd: this.nativeUsd(r.network) });
    return { ...pair, security, quote, fee: { swapBps: quote.feeBps, source: quote.venue.feeSource, networkUsd: quote.netFee, concentrated: quote.venue.concentrated }, roundTrip100: roundTrip(quote, 100), roundTrip1000: roundTrip(quote, 1000) };
  }

  /** last swaps of a pool (GeckoTerminal, up to 300 in 24 h): [{t, p (USD), q (tokens), side, usd}] */
  async trades(id) {
    const r = parseDexId(id); if (!r) throw new DexError('expected DEX:<network>:<pool address>', 400);
    const d = await this.gt(`/networks/${r.network}/pools/${r.address}/trades`, 15000);
    return (d.data || []).map((x) => { const a = x.attributes, buy = a.kind === 'buy';
      return { t: Date.parse(a.block_timestamp) / 1000, side: buy ? 'buy' : 'sell', p: +(buy ? a.price_to_in_usd : a.price_from_in_usd), q: +(buy ? a.to_token_amount : a.from_token_amount), usd: +a.volume_in_usd }; })
      .filter((x) => x.p > 0 && x.q > 0).sort((a, b) => b.t - a.t);
  }
  // ---------------------------------------------------------------- history
  /** OHLCV in USD of the pool's base token. Volume is USD volume. Gaps = minutes without trades. */
  async ohlcv(id, sec, { limit = 1000, before } = {}) {
    const r = parseDexId(id); if (!r) throw new DexError('expected DEX:<network>:<pool address>', 400);
    if (sec < 60) throw new DexError('free DEX history starts at 1-minute candles (seconds are a paid CoinGecko feature); 1s/5s/15s bars build live from now on', 400);
    const nat = nativeOf(sec), [tf, agg] = GT_TF[nat], want = Math.ceil(limit * sec / nat) + 2;
    let end = before ? Math.floor(before) - 1 : null, out = [], pages = 0;
    const ttl = nat <= 300 ? 20000 : 120000;
    while (out.length < want && pages < 5) {
      const n = Math.min(1000, want - out.length);
      const d = await this.gt(`/networks/${r.network}/pools/${r.address}/ohlcv/${tf}?aggregate=${agg}&limit=${n}&currency=usd&token=base${end ? '&before_timestamp=' + end : ''}`, ttl);
      const rows = d.data?.attributes?.ohlcv_list || []; pages++;
      if (!rows.length) break;
      out = rows.map((k) => ({ time: k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] })).concat(out);
      end = Math.min(...rows.map((k) => k[0])) - 1; if (rows.length < n) break;
    }
    const seen = new Map(); for (const b of out) if (b.close > 0) seen.set(b.time, b);
    let bars = [...seen.values()].sort((a, b) => a.time - b.time);
    if (nat !== sec) bars = resample(bars, sec);
    return bars.slice(-limit);
  }
}
