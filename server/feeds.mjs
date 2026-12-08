// Market data hub for the NotEnoughCharts server.
// Symbol ids are "SOURCE:SYMBOL": BINANCE:BTCUSDT, STOOQ:VOW3.DE, TD:AAPL, FH:AAPL, SIM:FAST, REPLAY:...
// Every source produces the same tick shape: {symbol, time, last, bid, ask, ccy, size}.
import { SimMarket, ReplayMarket, SIM_PRESETS } from '../src/sim.js';
import { Launchpad } from '../src/memes.js';
import { IB_EXCHANGES } from './ibkr.mjs';
import { resample } from '../src/bars.js';
import { PumpFeed } from './pump.mjs';
import { AlpacaTicks, previousSession, parseNs } from './ticks.mjs';
import { TickReplay } from '../src/tickreplay.js';
import { TradeStore, Footprint, niceRow, atmTermStructure, volAt, realizedVol, lognQuantile, probAbove, deribitBook } from '../src/flow.js';
import { DexClient, parseDexId, quoteFromPair, NETWORKS as DEX_NETWORKS, BN_MEMES, BN_TAKER_BPS, binanceMemeRows } from '../src/dex.js';

export const IV_SEC = { '1s': 1, '5s': 5, '15s': 15, '1m': 60, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '2h': 7200, '4h': 14400, '1d': 86400, '1w': 604800, '1M': 2592000 };
const BN_REST = 'https://data-api.binance.vision/api/v3/';
const BN_WS = 'wss://data-stream.binance.vision/stream?streams=';
const QUOTES = ['USDT', 'USDC', 'FDUSD', 'EUR', 'BTC', 'ETH', 'BNB', 'TRY', 'BRL', 'JPY'];
const STOOQ_CCY = { us: 'USD', de: 'EUR', f: 'EUR', jp: 'JPY', hk: 'HKD', uk: 'GBP', pl: 'PLN', hu: 'HUF' };
const IB_CCY = { IBIS: 'EUR', FWB: 'EUR', TGATE: 'EUR', SBF: 'EUR', AEB: 'EUR', BVME: 'EUR', TSEJ: 'JPY', SEHK: 'HKD', LSE: 'GBP', EBS: 'CHF', TSE: 'CAD', ASX: 'AUD' };
const ALP_TF = { '1m': '1Min', '5m': '5Min', '15m': '15Min', '30m': '30Min', '1h': '1Hour', '2h': '2Hour', '4h': '4Hour', '1d': '1Day', '1w': '1Week', '1M': '1Month' };
const FX_FALLBACK = { USD: 1.08, JPY: 163, HKD: 8.4, GBP: 0.85, CHF: 0.95, PLN: 4.3, HUF: 395, CNY: 7.8, TRY: 37, BRL: 6.2 }; // units per EUR, rough

export class FeedError extends Error { constructor(msg, status = 400) { super(msg); this.status = status; } }

export class FeedHub {
  constructor({ tdKey = '', finnhubKey = '', alpacaKey = '', alpacaSecret = '', cgKey = '', pumpKey = '', pump = null, ibkr = null, mode = 'delayed', fetch = globalThis.fetch, WebSocket = globalThis.WebSocket, log = () => {}, tdPollSec = 60, stooqPollSec = 30, alpPollSec = 15, dexPollSec = 3, dex } = {}) {
    Object.assign(this, { tdKey, finnhubKey, alpacaKey, alpacaSecret, ibkr, fetch, WS: WebSocket, log, tdPollSec, stooqPollSec, alpPollSec, dexPollSec });
    this.dex = dex || new DexClient({ fetch: (u, o) => this.fetch(u, o), cgKey, log });
    this.ticks = new AlpacaTicks({ key: alpacaKey, secret: alpacaSecret, fetch: (u, o) => this.fetch(u, o), log });
    this.pumpKey = pumpKey; this._pump = pump; this.pumpView = { delayMs: 0, netOf: () => 0 }; this.aliasSecret = null;
    this.mode = 'delayed'; this.ib = { reachable: false, authenticated: false }; this.wantMode = mode;
    this.subs = new Map(); // id -> {listeners:Set, stop:fn, quote}
    this.markets = new Map(); // SIM / REPLAY markets
    this.fxRates = { ...FX_FALLBACK }; this.fxSource = 'fallback';
    this.timer = null; this.lastStep = 0; this.fh = null;
  }

  // ------------------------------------------------------------------ symbols
  resolve(input) {
    const dx = parseDexId(input); if (dx) return { id: dx.id, src: 'DEX', sym: dx.network + ':' + dx.address, network: dx.network, address: dx.address };
    const pm = String(input || '').trim().match(/^PUMP:([A-Z0-9]{6})$/i); if (pm) return { id: 'PUMP:' + pm[1].toUpperCase(), src: 'PUMP', sym: pm[1].toUpperCase() };
    let s = String(input || '').trim().toUpperCase(); if (!s) throw new FeedError('symbol required');
    const m = s.match(/^(BINANCE|BN|STOOQ|TD|FH|SIM|REPLAY|MEME|ALP|IB):(.+)$/);
    if (m) { const src = m[1] === 'BN' ? 'BINANCE' : m[1]; return { id: src + ':' + m[2], src, sym: m[2] }; }
    if (SIM_PRESETS['SIM:' + s]) return { id: 'SIM:' + s, src: 'SIM', sym: s };
    if (!s.includes('.') && s.length > 5 && QUOTES.some((q) => s.endsWith(q))) return { id: 'BINANCE:' + s, src: 'BINANCE', sym: s };
    const ib = this.ib.authenticated;
    if (s.includes('.')) return ib ? { id: 'IB:' + s, src: 'IB', sym: s } : { id: 'STOOQ:' + s, src: 'STOOQ', sym: s };
    if (ib) return { id: 'IB:' + s, src: 'IB', sym: s };
    if (this.mode === 'delayed' && this.alpacaKey) return { id: 'ALP:' + s, src: 'ALP', sym: s };
    if (this.finnhubKey) return { id: 'FH:' + s, src: 'FH', sym: s };
    if (this.tdKey) return { id: 'TD:' + s, src: 'TD', sym: s };
    return { id: 'STOOQ:' + s + '.US', src: 'STOOQ', sym: s + '.US' };
  }
  ccyOf(r) {
    if (r.src === 'BINANCE') { const q = QUOTES.find((x) => r.sym.endsWith(x)); return /USD/.test(q) ? 'USD' : q; }
    if (r.src === 'STOOQ') return STOOQ_CCY[r.sym.split('.').pop().toLowerCase()] || 'USD';
    if (r.src === 'IB') { const ex = r.sym.includes('@') ? r.sym.split('@')[1] : r.sym.includes('.') ? IB_EXCHANGES[r.sym.split('.').pop()] : null; return IB_CCY[ex] || 'USD'; }
    if (r.src === 'ALP' || r.src === 'DEX') return 'USD';
    if (r.src === 'PUMP') return 'SOL';
    if (r.src === 'SIM' || r.src === 'REPLAY' || r.src === 'MEME') return this.markets.get(r.id)?.ccy || 'EUR';
    return r.ccy || 'USD';
  }

  /** How fresh a source's prices are: live | delayed | simulated | eod */
  feedOf(r) {
    if (r.src === 'ALP' && this._alpLive) return 'iex';
    if (r.src === 'REPLAY' && this.markets.get(r.id)?.kind === 'tick') return 'replay';
    return { BINANCE: 'live', DEX: 'live', PUMP: 'live', FH: 'live', TD: 'live', STOOQ: 'delayed', ALP: 'delayed', SIM: 'simulated', MEME: 'simulated', REPLAY: 'simulated' }[r.src] || (r.src === 'IB' ? (this.subs.get(r.id)?.quote?.feed || (this.mode === 'live' ? 'live' : 'delayed')) : 'delayed');
  }
  // ------------------------------------------------------------------ data mode (live is locked until IBKR is connected)
  liveLock() {
    if (!this.ibkr) return 'Live stock data needs Interactive Brokers: set IBKR_GATEWAY and log in to the Client Portal Gateway.';
    if (!this.ib.reachable) return 'IBKR gateway not reachable at ' + this.ibkr.base.replace('/v1/api', '') + '.';
    if (!this.ib.authenticated) return 'IBKR gateway reachable but not logged in — open it in your browser and log in.';
    return null;
  }
  setMode(m) {
    if (m !== 'live' && m !== 'delayed') throw new FeedError('mode must be delayed or live');
    if (m === 'live') { const why = this.liveLock(); if (why) throw new FeedError('Live mode is locked: ' + why, 423); }
    this.mode = m; this.log('data mode:', m); return this.modeInfo();
  }
  modeInfo() { const why = this.liveLock(); return { mode: this.mode, live: { locked: !!why, reason: why }, ibkr: this.ib, crypto: 'Binance is real-time in both modes (free)' }; }
  async checkIbkr() {
    if (!this.ibkr) return;
    this.ib = await this.ibkr.status();
    if (this.ib.authenticated) this.ibkr.tickle();
    if (this.wantMode === 'live' && this.mode !== 'live' && !this.liveLock()) this.setMode('live');
    if (this.mode === 'live' && this.liveLock()) { this.mode = 'delayed'; this.log('IBKR lost — back to delayed mode'); }
  }

  // ------------------------------------------------------------------ history
  async bars(input, iv = '1h', { limit = 1000, before } = {}) {
    const r = this.resolve(input), sec = IV_SEC[iv]; if (!sec) throw new FeedError('unknown interval ' + iv + ' (use ' + Object.keys(IV_SEC).join(', ') + ')');
    limit = Math.max(1, Math.min(5000, +limit || 1000));
    let bars;
    if (r.src === 'SIM' || r.src === 'REPLAY' || r.src === 'MEME') { const mk = this.market(r.id); bars = mk.bars(sec, limit + (before ? 100000 : 0)); }
    else if (r.src === 'BINANCE') bars = await this._binanceBars(r.sym, iv, limit, before);
    else if (r.src === 'PUMP') bars = this.pumpFeed().bars(r.id, sec, { limit, delayMs: this.pumpView.delayMs });
    else if (r.src === 'DEX') { try { bars = await this.dex.ohlcv(r.id, sec, { limit, before }); } catch (e) { throw new FeedError(e.message, e.status || 502); } }
    else if (r.src === 'STOOQ' || r.src === 'FH') bars = await this._stooqBars(r.src === 'FH' ? r.sym + '.US' : r.sym, sec);
    else if (r.src === 'TD') bars = await this._tdBars(r.sym, iv, limit, before);
    else if (r.src === 'ALP') bars = await this._alpBars(r.sym, iv, limit);
    else if (r.src === 'IB') { if (!this.ibkr) throw new FeedError('IB: symbols need the IBKR gateway (IBKR_GATEWAY)'); bars = await this.ibkr.history(await this.ibkr.conid(r.sym), iv); }
    if (before) bars = bars.filter((b) => b.time < before);
    const name = r.src === 'DEX' ? (await this.dex.pair(r.network, r.address).catch(() => null))?.name : undefined;
    return { id: r.id, ccy: this.ccyOf(r), feed: this.feedOf(r), bars: bars.slice(-limit), ...(name ? { name } : {}) };
  }
  // ---------------------------------------------------------------- order flow for agents
  /**
   * Footprint of the last n bars: Binance from REST aggregate trades (exact aggressor side), tick replays from the
   * Lee-Ready classified tape. Per bar: delta, volume, POC, diagonal imbalances, stacked imbalance zones, rows.
   */
  async footprint(input, iv = '1m', { n = 10, row = 0, ratio = 3, rows = true } = {}) {
    const r = this.resolve(input), sec = IV_SEC[iv]; if (!sec) throw new FeedError('unknown interval ' + iv);
    if (sec > 4 * 3600) throw new FeedError('footprint: use an interval of 4h or less');
    n = Math.max(1, Math.min(r.src === 'BINANCE' ? 60 : 300, +n || 10));
    let F, method, px;
    if (r.src === 'REPLAY') {
      const mk = this.market(r.id); if (mk.kind !== 'tick') throw new FeedError('footprint needs a tick replay (REPLAY:SYM_YYYYMMDD_HHMMT) or a Binance pair');
      px = mk.quote.last; row = +row || niceRow(px * 0.0002, 0.01);
      const j = mk.footprint(sec, row, n); F = new Footprint(sec, row, ratio).load(j.bars); F.from = -Infinity; method = j.method;
    } else if (r.src === 'BINANCE') {
      const end = Date.now(), start = (Math.floor(end / 1000 / sec) - n + 1) * sec * 1000, st = new TradeStore(); let from = null, reqs = 0;
      const first = await this._json(BN_REST + `aggTrades?symbol=${r.sym}&startTime=${start}&endTime=${Math.min(end, start + 3600e3 - 1)}&limit=1000`); reqs++;
      if (!Array.isArray(first)) throw new FeedError('Binance: ' + (first.msg || 'no trades'), 502);
      let page = first;
      for (;;) {
        for (const x of page) if (from == null || x.a >= from) st.push(x.T / 1000, +x.p, +x.q, x.m ? -1 : 1);
        if (page.length < 1000) break; from = page[page.length - 1].a + 1;
        if (reqs >= 80) throw new FeedError(`footprint: more than 80k trades in ${n} bars — use fewer bars`, 413);
        page = await this._json(BN_REST + `aggTrades?symbol=${r.sym}&fromId=${from}&limit=1000`); reqs++; if (!Array.isArray(page)) break;
      }
      px = st.n ? st.p[st.n - 1] : 0; row = +row || niceRow(px * 0.0002); F = new Footprint(sec, row, ratio).feed(st); F.from = start / 1000; method = 'Binance aggregate trades, exact aggressor side (m = buyer is maker → sell)';
    } else throw new FeedError('footprint needs trade-level data with aggressor side: a Binance pair (BINANCE:BTCUSDT) or a tick replay', 400);
    const out = [...F.bars.keys()].sort((a, b) => a - b).slice(-n).map((t) => { const b = F.get(t), s = b.stats, R = (x) => +x.toPrecision(8);
      return { time: t, complete: t + sec <= Date.now() / 1000 || r.src === 'REPLAY', delta: R(s.delta), volume: R(s.volume), poc: R(s.poc.price), buyImbalances: s.rows.filter((x) => x.buyImb).map((x) => R(x.price)), sellImbalances: s.rows.filter((x) => x.sellImb).map((x) => R(x.price)),
        stackedBuy: s.stackedBuy, stackedSell: s.stackedSell, ...(rows ? { rows: s.rows.map((x) => [R(x.price), R(x.bid), R(x.ask)]) } : {}) }; });
    let cvd = 0; for (const b of out) b.cvd = +(cvd += b.delta).toPrecision(8);
    return { symbol: r.id, interval: iv, row, ratio, method, columns: rows ? ['price', 'sellAggressorVolume (bid)', 'buyAggressorVolume (ask)'] : undefined, bars: out };
  }
  /** options-implied (Deribit ATM term structure) or realized cone of possible prices over the next `horizon` bars */
  async cone(input, iv = '1h', { horizon = 24 } = {}) {
    const r = this.resolve(input), sec = IV_SEC[iv]; if (!sec) throw new FeedError('unknown interval ' + iv);
    horizon = Math.max(1, Math.min(2000, +horizon || 24));
    const h = await this.bars(input, iv, { limit: 300 }), S0 = this.quote(h.id)?.last || h.bars.at(-1)?.close; if (!(S0 > 0)) throw new FeedError('no price for ' + h.id);
    const base = r.src === 'BINANCE' ? r.sym.replace(/(USDT|USDC|FDUSD|EUR|BTC|ETH|BNB|TRY|BRL|JPY)$/, '') : null, d = base && deribitBook(base);
    let curve = null, source;
    if (d) { try { if (!this._dvCache || this._dvCache.k !== d.currency || Date.now() - this._dvCache.at > 60e3) this._dvCache = { k: d.currency, at: Date.now(), j: await this._json(`https://www.deribit.com/api/v2/public/get_book_summary_by_currency?currency=${d.currency}&kind=option`) }; curve = atmTermStructure(this._dvCache.j.result || [], d.prefix); source = `Deribit ${base} options, ATM implied vol per expiry (total variance interpolated)`; } catch (e) { this.log('deribit', e.message); } }
    const crypto = ['BINANCE', 'DEX', 'PUMP', 'SIM', 'MEME'].includes(r.src);
    if (!curve?.length) { const v = realizedVol(h.bars.map((b) => b.close), sec, 0.94, crypto); if (!(v > 0)) throw new FeedError('not enough bars for a volatility estimate'); curve = [{ T: 1, iv: v }]; source = `realized vol (EWMA λ 0.94 of ${h.bars.length} ${iv} bars) — no listed options found`; }
    const yb = crypto || source.startsWith('Deribit') ? sec / (365 * 86400) : sec >= 86400 ? sec / 86400 / 252 : sec / (252 * 6.5 * 3600);
    const points = [...new Set([Math.ceil(horizon / 4), Math.ceil(horizon / 2), horizon])].map((k) => { const T = k * yb, s = volAt(curve, T), R = (x) => +x.toPrecision(8);
      return { bars: k, time: h.bars.at(-1).time + k * sec, sigmaAnnualPct: +(s * 100).toFixed(2), movePct1Sigma: +((Math.exp(s * Math.sqrt(T)) - 1) * 100).toFixed(3), minus2: R(lognQuantile(S0, s, T, -2)), minus1: R(lognQuantile(S0, s, T, -1)), median: R(lognQuantile(S0, s, T, 0)), plus1: R(lognQuantile(S0, s, T, 1)), plus2: R(lognQuantile(S0, s, T, 2)) }; });
    return { symbol: h.id, interval: iv, price: S0, ccy: h.ccy, source, termStructure: curve.map((x) => ({ ...(x.expiry ? { expiry: new Date(x.expiry).toISOString() } : {}), days: +(x.T * 365).toFixed(2), ivPct: +(x.iv * 100).toFixed(2) })),
      cone: points, probAbove: (K) => probAbove(S0, K, volAt(curve, horizon * yb), horizon * yb), note: 'zero drift: the cone is how wide the market prices the next move, not which way. ±1σ ≈ 68 %, ±2σ ≈ 95 % under a lognormal model (fat tails make the outer band too narrow).' };
  }
  async _json(url, opts) {
    let res; try { res = await this.fetch(url, opts); } catch (e) { throw new FeedError('network error reaching ' + new URL(url).host + ': ' + e.message, 502); }
    if (res.status === 429) throw new FeedError('rate limited by ' + new URL(url).host, 429);
    const txt = await res.text(); try { return JSON.parse(txt); } catch (e) { throw new FeedError('bad response from ' + new URL(url).host + ' (' + res.status + ')', 502); }
  }
  async _text(url) {
    let res; try { res = await this.fetch(url); } catch (e) { throw new FeedError('network error reaching ' + new URL(url).host + ': ' + e.message, 502); }
    if (!res.ok) throw new FeedError(new URL(url).host + ' answered ' + res.status, 502);
    return res.text();
  }
  async _binanceBars(sym, iv, limit, before) {
    let end = before ? before * 1000 - 1 : undefined, out = [];
    while (out.length < limit) {
      const n = Math.min(1000, limit - out.length);
      const d = await this._json(BN_REST + `klines?symbol=${sym}&interval=${iv}&limit=${n}` + (end ? `&endTime=${end}` : ''));
      if (!Array.isArray(d)) throw new FeedError('Binance: ' + (d.msg || 'unknown symbol ' + sym), 404);
      if (!d.length) break;
      out = d.map((k) => ({ time: k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5], buy: +k[9] })).concat(out);
      end = d[0][0] - 1; if (d.length < n) break;
    }
    const seen = new Map(); for (const b of out) seen.set(b.time, b);
    return [...seen.values()].sort((a, b) => a.time - b.time);
  }
  async _stooqBars(sym, sec) {
    if (sec < 86400) throw new FeedError(`intraday history is not available from Stooq (free, daily). Use 1d/1w/1M, a SIM:/BINANCE: symbol, or set TWELVEDATA_KEY for intraday stocks.`);
    const i = sec >= 2592000 ? 'm' : sec >= 604800 ? 'w' : 'd';
    const csv = await this._text(`https://stooq.com/q/d/l/?s=${encodeURIComponent(sym.toLowerCase())}&i=${i}`);
    const rows = csv.trim().split(/\r?\n/); if (rows.length < 2 || !/^Date/i.test(rows[0])) throw new FeedError('Stooq has no data for ' + sym, 404);
    return rows.slice(1).map((r) => { const [d, o, h, l, c, v] = r.split(','); return { time: Date.parse(d + 'T00:00:00Z') / 1000, open: +o, high: +h, low: +l, close: +c, volume: +(v || 0) }; }).filter((b) => b.close > 0);
  }
  _alpHeaders() { return { headers: { 'APCA-API-KEY-ID': this.alpacaKey, 'APCA-API-SECRET-KEY': this.alpacaSecret } }; }
  async _alpBars(sym, iv, limit) {
    if (!ALP_TF[iv]) throw new FeedError('Alpaca has no ' + iv + ' bars');
    // free plan: full-market (SIP) history is allowed up to 15 minutes ago
    const end = new Date(Date.now() - 16 * 60e3).toISOString(), span = { '1Min': 7, '5Min': 30, '15Min': 60, '30Min': 120, '1Hour': 240, '2Hour': 365, '4Hour': 730, '1Day': 3650, '1Week': 7300, '1Month': 7300 }[ALP_TF[iv]];
    const start = new Date(Date.now() - span * 86400e3).toISOString(); let out = [], token = '';
    for (let page = 0; page < 10 && out.length < limit * 2; page++) {
      const d = await this._json(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(sym)}/bars?timeframe=${ALP_TF[iv]}&start=${start}&end=${end}&limit=10000&feed=sip&adjustment=split${token ? '&page_token=' + token : ''}`, this._alpHeaders());
      if (d.message) throw new FeedError('Alpaca: ' + d.message, 502);
      out = out.concat((d.bars || []).map((b) => ({ time: Date.parse(b.t) / 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v })));
      if (!d.next_page_token) break; token = d.next_page_token;
    }
    return out.slice(-limit);
  }
  async _alpQuote(r) {
    const [q, t] = await Promise.all([this._json(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(r.sym)}/quotes/latest?feed=delayed_sip`, this._alpHeaders()), this._json(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(r.sym)}/trades/latest?feed=delayed_sip`, this._alpHeaders())]);
    const bid = q.quote?.bp, ask = q.quote?.ap, last = t.trade?.p ?? (bid + ask) / 2; if (!(last > 0)) return null;
    return { symbol: r.id, time: Date.parse(t.trade?.t || q.quote?.t) / 1000, last, bid: bid > 0 ? bid : last, ask: ask > 0 ? ask : last, ccy: 'USD', size: 0, delayed: true, feed: 'delayed' };
  }
  async _tdBars(sym, iv, limit, before) {
    if (!this.tdKey) throw new FeedError('set TWELVEDATA_KEY to use TD: symbols');
    const map = { '1m': '1min', '5m': '5min', '15m': '15min', '30m': '30min', '1h': '1h', '2h': '2h', '4h': '4h', '1d': '1day', '1w': '1week', '1M': '1month' };
    if (!map[iv]) throw new FeedError('Twelve Data has no ' + iv + ' interval');
    const [symbol, venue] = sym.split(':');
    const vp = !venue ? '' : /^X[A-Z]{3}$/.test(venue) ? '&mic_code=' + venue : '&exchange=' + encodeURIComponent(venue);
    const end = before ? '&end_date=' + new Date((before - 1) * 1000).toISOString().slice(0, 19).replace('T', ' ') : '';
    const d = await this._json(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}${vp}&interval=${map[iv]}&outputsize=${limit}&apikey=${this.tdKey}${end}`);
    if (d.status !== 'ok') throw new FeedError('Twelve Data: ' + (d.message || 'error'), 502);
    return d.values.map((v) => { const m = v.datetime.match(/^(\d{4})-(\d\d)-(\d\d)(?: (\d\d):(\d\d))?/); return { time: Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0)) / 1000, open: +v.open, high: +v.high, low: +v.low, close: +v.close, volume: +(v.volume || 0) }; }).reverse();
  }

  // ------------------------------------------------------------------ simulated & replay markets
  memes() {
    if (!this.launchpad) {
      this.launchpad = new Launchpad({ onSpawn: (c) => c.onTick((t) => this._emit(c.symbol, { ...t, symbol: c.symbol })) });
      this._ensureTimer();
    }
    return this.launchpad;
  }
  market(id) {
    if (id.startsWith('MEME:')) { const c = this.memes().get(id); if (!c) throw new FeedError('unknown or delisted meme coin ' + id + ' (see GET /api/memes)', 404); return c; }
    let mk = this.markets.get(id);
    if (!mk && id.startsWith('SIM:')) {
      mk = new SimMarket(id, SIM_PRESETS[id] ? {} : { name: 'Custom simulation', price: 100, vol: 0.6, tps: 10 });
      this._adopt(id, mk);
    }
    if (!mk) throw new FeedError('unknown market ' + id + (id.startsWith('REPLAY:') ? ' (start it with POST /api/replay)' : ''), 404);
    return mk;
  }
  _adopt(id, mk) {
    this.markets.set(id, mk);
    mk.onTick((t) => this._emit(id, { ...t, symbol: id }));
    this._ensureTimer();
  }
  _ensureTimer() { if (!this.timer) { this.lastStep = performance.now(); this.timer = setInterval(() => this._step(), 50); this.timer.unref?.(); } }
  _step() { const now = performance.now(), dt = Math.min(1, (now - this.lastStep) / 1000); this.lastStep = now; for (const mk of this.markets.values()) mk.step(dt); this.launchpad?.step(dt); }
  async startReplay(input, iv = '1m', { bars = 2000, speed = 10, start = 200 } = {}) {
    const r = this.resolve(input); if (r.src === 'REPLAY') throw new FeedError('cannot replay a replay');
    const h = await this.bars(r.id, iv, { limit: bars });
    if (h.bars.length < 50) throw new FeedError('not enough history to replay');
    let label = r.sym, extra = null, spreadBps = 3;
    if (r.src === 'DEX') { // replay a real pool: fees, network fee and taxes stay, depth scales with √price (constant product, no LP changes)
      await this._seedNative(); const info = await this.dex.info(r.id); label = `${info.base.symbol}_${r.address.slice(0, 6)}`; spreadBps = 0;
      const q0 = info.quote, p0 = q0.last;
      extra = (last) => ({ amm: true, liquidity: q0.liquidity * Math.sqrt(Math.max(1e-12, last / p0)), feeBps: q0.feeBps, netFee: q0.netFee, taxBuy: q0.taxBuy, taxSell: q0.taxSell, canSell: q0.canSell, venue: q0.venue });
    }
    const id = `REPLAY:${label.replace(/[:\s/]/g, '_')}_${iv}`.toUpperCase();
    this.markets.get(id)?.set({ paused: true });
    const mk = new ReplayMarket(id, h.bars, { barsPerSec: speed, startIndex: Math.min(start, h.bars.length - 10), ccy: h.ccy, spreadBps, extra });
    this._adopt(id, mk);
    return { id, ...mk.info(), bars: h.bars.length };
  }
  /**
   * Tick-level replay of a past US session (Alpaca SIP trades + NBBO quotes). Point in time: the market only ever
   * reveals events up to its clock. Returns the market info; trade it like any other symbol (id REPLAY:…T).
   */
  async startTickReplay({ symbol, date, from = '09:25', to = '10:30', speed = 1, latencyMs = 150, jitterMs = 60, commission = 'ibkr-fixed', paused = false, startAt, onProgress } = {}) {
    if (!symbol) throw new FeedError('symbol required');
    date = date || previousSession(); let data;
    try { data = await this.ticks.window(symbol, date, { from, to, onProgress }); } catch (e) { throw new FeedError(e.message, e.status || 502); }
    const id = `REPLAY:${data.symbol}_${date.replace(/-/g, '')}_${from.replace(':', '')}T`;
    this.markets.get(id)?.set({ paused: true });
    const mk = new TickReplay(id, data, { speed, latencyMs, jitterMs, commission, startAt: startAt ? (await import('./ticks.mjs')).nyTime(date, startAt) : undefined });
    mk.set({ paused }); this._adopt(id, mk); this.onTickMarket?.(mk);
    return { id, ...mk.info() };
  }
  /** raw tick data for local backtests (cached on disk after the first download) */
  async tickData(symbol, date, from, to) { try { return await this.ticks.window(symbol, date || previousSession(), { from, to }); } catch (e) { throw new FeedError(e.message, e.status || 502); } }
  control(input, opts) { const r = this.resolve(input); if (r.src === 'MEME' && opts.launchpadSpeed != null) this.launchpadSpeed = +opts.launchpadSpeed; return this.market(r.id).set(opts); }
  listMarkets() { return [...this.markets.values()].map((m) => m.info()); }

  // ------------------------------------------------------------------ live subscriptions
  subscribe(input, fn) {
    const r = this.resolve(input); let s = this.subs.get(r.id);
    if (!s) { s = { listeners: new Set(), stop: null, quote: null, r }; this.subs.set(r.id, s); s.stop = this._start(r); }
    s.listeners.add(fn);
    return () => { s.listeners.delete(fn); };
  }
  /** Keep a symbol streaming (used for symbols with open positions/orders). */
  keep(input) { return this.subscribe(input, () => {}); }
  quote(input) {
    const r = this.resolve(input); const live = this.subs.get(r.id)?.quote; if (live) return live;
    const mk = r.src === 'MEME' ? this.launchpad?.get(r.id) : this.markets.get(r.id);
    return mk ? { ...mk.quote, symbol: r.id } : null;
  }
  async waitQuote(input, ms = 6000) {
    const r = this.resolve(input); this.keep(r.id);
    const q = this.quote(r.id); if (q) return q;
    return new Promise((resolve) => { const t = setTimeout(() => { off(); resolve(this.quote(r.id)); }, ms); const off = this.subscribe(r.id, (tick) => { clearTimeout(t); off(); resolve(tick); }); });
  }
  _emit(id, tick) { const s = this.subs.get(id); if (s) { s.quote = tick; for (const fn of s.listeners) { try { fn(tick); } catch (e) { this.log('listener error', e.message); } } } this.onTick?.(tick); }
  _start(r) {
    if (r.src === 'SIM' || r.src === 'REPLAY' || r.src === 'MEME') { const mk = this.market(r.id); mk.pinned = true; return () => {}; }
    if (r.src === 'BINANCE') return this._binanceStream(r);
    if (r.src === 'DEX') return this._dexStream(r);
    if (r.src === 'PUMP') { try { return this.pumpFeed().stream(r.id, (q) => this._emit(r.id, q), this.pumpView); } catch (e) { this.log('pump', e.message); return () => {}; } }
    if (r.src === 'FH') return this._finnhubStream(r);
    if (r.src === 'TD') return this._poll(r, () => this._tdQuote(r), this.tdPollSec);
    if (r.src === 'ALP') return this.WS ? this._alpStream(r) : this._poll(r, () => this._alpQuote(r), this.alpPollSec);
    if (r.src === 'IB') return this._ibStream(r);
    return this._poll(r, () => this._stooqQuote(r), this.stooqPollSec);
  }
  _binanceStream(r) {
    const s = r.sym.toLowerCase(), ccy = this.ccyOf(r), fees = { feeBps: BN_TAKER_BPS, venue: { name: 'Binance spot', feeSource: 'Binance taker 0.10%' } }; let ws, closed = false, retry = 0, bid = null, ask = null, last = null;
    const open = () => {
      if (!this.WS) { this.log('WebSocket unavailable (Node 22+ needed) — polling Binance'); return; }
      ws = new this.WS(`${BN_WS}${s}@bookTicker/${s}@trade`);
      ws.onopen = () => { retry = 0; this.log('binance stream open', r.sym); };
      ws.onmessage = (e) => {
        const m = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString()), d = m.data || m;
        if (d.e === 'trade') { last = +d.p; this._emit(r.id, { symbol: r.id, time: d.T / 1000, last, bid: bid ?? last, ask: ask ?? last, ccy, size: +d.q, side: d.m ? -1 : 1, ...fees }); }
        else if (d.b) { bid = +d.b; ask = +d.a; if (last == null) last = (bid + ask) / 2; this._emit(r.id, { symbol: r.id, time: Date.now() / 1000, last, bid, ask, ccy, size: 0, ...fees }); }
      };
      ws.onclose = () => { if (!closed) setTimeout(open, Math.min(30000, 1000 * 2 ** retry++)); };
      ws.onerror = () => {};
    };
    // seed with a REST quote so orders can fill before the first trade arrives
    this._json(BN_REST + 'ticker/bookTicker?symbol=' + r.sym).then((d) => { if (d.bidPrice && last == null) { bid = +d.bidPrice; ask = +d.askPrice; last = (bid + ask) / 2; this._emit(r.id, { symbol: r.id, time: Date.now() / 1000, last, bid, ask, ccy, size: 0, ...fees }); } }).catch((e) => this.log('binance quote', e.message));
    open();
    return () => { closed = true; try { ws?.close(); } catch (e) {} };
  }
  // DEX pools: one batched DexScreener call per chain every dexPollSec for all subscribed pools
  _dexStream(r) {
    this._dexSet ||= new Map(); this._dexSet.set(r.id, { r, vol: null, sec: undefined }); this._seedNative();
    const st = this._dexSet.get(r.id);
    this.dex.pair(r.network, r.address).then((p) => this.dex.security(r.network, p.base.address)).then((sec) => { st.sec = sec || null; }).catch((e) => { st.sec = null; this.log('dex security', e.message); });
    const poll = async () => {
      if (!this._dexSet.size) return; const list = [...this._dexSet.values()];
      try {
        const pairs = await this.dex.pairs(list.map((x) => ({ network: x.r.network, address: x.r.address })), this.dexPollSec * 800);
        pairs.forEach((p, i) => {
          const x = list[i]; if (!p || !(p.priceUsd > 0)) return;
          // size: growth of the rolling 24h USD volume since the last poll, in tokens (approximate — the window also drops old trades)
          const v = p.vol.h24 || 0, dv = x.vol == null ? 0 : Math.max(0, v - x.vol); x.vol = v;
          const q = quoteFromPair(p, { security: x.sec, nativeUsd: this.dex.nativeUsd(p.network), size: dv / p.priceUsd });
          if (x.sec === undefined) q.securityPending = true;
          this._emit(x.r.id, q);
        });
      } catch (e) { this.log('dex poll', e.message); }
    };
    if (!this._dexTimer) { this._dexTimer = setInterval(poll, this.dexPollSec * 1000); this._dexTimer.unref?.(); }
    poll();
    return () => this._dexSet.delete(r.id);
  }
  /** pump.fun launches (created on first use, so the PumpPortal websocket only runs when needed) */
  pumpFeed() {
    if (!this._pump) this._pump = new PumpFeed({ fetch: (u, o) => this.fetch(u, o), WebSocket: this.WS, log: this.log, aliasSecret: this.aliasSecret || 'nec-default', apiKey: this.pumpKey });
    if (!this._pump.started) { this._pump.start(); this._solEurLoop(); }
    return this._pump;
  }
  /** SOL→EUR for pump accounts: Binance SOLEUR every 30 s (falls back to SOL/USD from DexScreener × ECB) */
  _solEurLoop() {
    const tick = async () => { try { const d = await this._json(BN_REST + 'ticker/price?symbol=SOLEUR'); if (+d.price > 0) this.fxRates.SOL = 1 / +d.price; } catch (e) { const u = this._pump?.solUsd; if (u && this.fxRates.USD) this.fxRates.SOL = this.fxRates.USD / u; } };
    tick(); clearInterval(this._solT); this._solT = setInterval(tick, 30000); this._solT.unref?.();
  }
  /** native coin prices (SOL, ETH, BNB…) for network fees, from Binance; refreshed every 10 min */
  async _seedNative() {
    if (this._natT && Date.now() - this._natT < 600000) return; this._natT = Date.now();
    const map = { solana: 'SOLUSDT', eth: 'ETHUSDT', base: 'ETHUSDT', arbitrum: 'ETHUSDT', bsc: 'BNBUSDT', avax: 'AVAXUSDT', polygon_pos: 'POLUSDT', sui: 'SUIUSDT', ton: 'TONUSDT', tron: 'TRXUSDT' };
    try { const d = await this._json(BN_REST + 'ticker/price?symbols=' + encodeURIComponent(JSON.stringify([...new Set(Object.values(map))])));
      if (Array.isArray(d)) { const px = new Map(d.map((x) => [x.symbol, +x.price])); for (const [n, s] of Object.entries(map)) if (px.get(s) > 0) this.dex.native[n] = px.get(s); } } catch (e) { this.log('native prices', e.message); }
  }
  async dexInfo(input) { const r = this.resolve(input); if (r.src !== 'DEX') throw new FeedError('not a DEX: symbol'); await this._seedNative(); try { return { ...(await this.dex.info(r.id)), usdToEur: this.fx('USD') }; } catch (e) { throw new FeedError(e.message, e.status || 502); } }
  async dexList(kind, network = 'solana', q) {
    try {
      const list = kind === 'new' ? await this.dex.newPools(network) : kind === 'search' ? await this.dex.search(q, { network: network === 'all' ? undefined : network, deep: true }) : await this.dex.trending(network);
      return list.map((p) => ({ ...p, liquidityEUR: p.liquidityUsd == null ? null : Math.round(p.liquidityUsd * this.fx('USD')), mcapEUR: p.mcap == null ? null : Math.round(p.mcap * this.fx('USD')) }));
    } catch (e) { throw new FeedError(e.message, e.status || 502); }
  }
  /** Binance-listed meme coins: 24h stats + live spread */
  async binanceMemes() {
    const now = Date.now(); if (this._bnMemes && now - this._bnMemes.t < 15000) return this._bnMemes.v;
    const [t, b] = await Promise.all([this._json(BN_REST + 'ticker/24hr?symbols=' + encodeURIComponent(JSON.stringify(BN_MEMES))), this._json(BN_REST + 'ticker/bookTicker?symbols=' + encodeURIComponent(JSON.stringify(BN_MEMES)))]);
    if (!Array.isArray(t)) throw new FeedError('Binance: ' + (t.msg || 'error'), 502);
    const v = binanceMemeRows(t, b, this.fx('USD'));
    this._bnMemes = { t: now, v }; return v;
  }
  /**
   * Alpaca's free real-time feed: IEX trades + IEX top of book over ONE shared websocket (the free plan allows one
   * connection). IEX is a single exchange (~2-3 % of volume): prices are real-time, but the spread is IEX's, not the
   * NBBO, and volume is only IEX's. Falls back to 15-min delayed SIP polling if the stream fails.
   */
  _alpStream(r) {
    const S = (this._alpSyms ||= new Map()); S.set(r.sym, { r, bid: null, ask: null });
    const sub = (action, syms) => { if (this._alpWs?.readyState === 1 && this._alpAuthed) this._alpWs.send(JSON.stringify({ action, trades: syms, quotes: syms })); };
    if (!this._alpWs) {
      const connect = () => {
        let ws; try { ws = new this.WS('wss://stream.data.alpaca.markets/v2/iex'); } catch (e) { return; } this._alpWs = ws; this._alpAuthed = false;
        ws.onmessage = (e) => { let list; try { list = JSON.parse(e.data); } catch (x) { return; }
          for (const m of Array.isArray(list) ? list : [list]) {
            if (m.T === 'success' && m.msg === 'connected') ws.send(JSON.stringify({ action: 'auth', key: this.alpacaKey, secret: this.alpacaSecret }));
            else if (m.T === 'success' && m.msg === 'authenticated') { this._alpAuthed = true; this._alpLive = true; sub('subscribe', [...S.keys()]); }
            else if (m.T === 'error') { this.log('alpaca stream:', m.msg); this._alpLive = false; if (/auth|connection limit/i.test(m.msg || '')) { this._alpFailed = true; try { ws.close(); } catch (x) {} } }
            else if (m.T === 't' || m.T === 'q') { const x = S.get(m.S); if (!x) continue;
              if (m.T === 'q') { x.bid = m.bp || x.bid; x.ask = m.ap || x.ask; }
              const last = m.T === 't' ? (x.last = m.p) : x.last ?? (x.bid && x.ask ? (x.bid + x.ask) / 2 : null); if (!last) continue;
              this._emit(x.r.id, { symbol: x.r.id, time: parseNs(m.t) / 1000, last, bid: x.bid || last, ask: x.ask || last, bidSize: m.bs, askSize: m.as, ccy: 'USD', size: m.T === 't' ? m.s : 0, feed: 'iex' }); }
          } };
        ws.onclose = () => { this._alpWs = null; this._alpAuthed = false; this._alpLive = false; if (S.size && !this._alpFailed) { this._alpRe = setTimeout(connect, 3000); this._alpRe.unref?.(); } };
        ws.onerror = () => {};
      };
      connect();
    } else sub('subscribe', [r.sym]);
    // seed with the delayed snapshot so the chart has a price before the first IEX print, and keep polling if the stream is down
    const poll = this._poll(r, async () => (this._alpLive ? null : this._alpQuote(r)), this.alpPollSec);
    return () => { poll(); S.delete(r.sym); sub('unsubscribe', [r.sym]); if (!S.size) { try { this._alpWs?.close(); } catch (e) {} } };
  }
  _finnhubStream(r) {
    const spread = (p) => p * 0.0001;
    const seed = () => this._json(`https://finnhub.io/api/v1/quote?symbol=${r.sym}&token=${this.finnhubKey}`).then((q) => { if (q.c) this._emit(r.id, { symbol: r.id, time: q.t || Date.now() / 1000, last: q.c, bid: q.c - spread(q.c), ask: q.c + spread(q.c), ccy: 'USD', size: 0 }); }).catch((e) => this.log('finnhub quote', e.message));
    seed();
    if (!this.fh && this.WS) {
      const fh = this.fh = { ws: null, syms: new Set() };
      const open = () => {
        fh.ws = new this.WS('wss://ws.finnhub.io?token=' + this.finnhubKey);
        fh.ws.onopen = () => { for (const s of fh.syms) fh.ws.send(JSON.stringify({ type: 'subscribe', symbol: s })); };
        fh.ws.onmessage = (e) => { const m = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString()); if (m.type !== 'trade') return; for (const t of m.data) this._emit('FH:' + t.s, { symbol: 'FH:' + t.s, time: t.t / 1000, last: t.p, bid: t.p - spread(t.p), ask: t.p + spread(t.p), ccy: 'USD', size: t.v }); };
        fh.ws.onclose = () => setTimeout(open, 5000);
      };
      open();
    }
    if (this.fh) { this.fh.syms.add(r.sym); if (this.fh.ws?.readyState === 1) this.fh.ws.send(JSON.stringify({ type: 'subscribe', symbol: r.sym })); }
    const poll = setInterval(seed, 60000); poll.unref?.(); // fallback when the market is closed / socket quiet
    return () => clearInterval(poll);
  }
  _poll(r, fn, sec) {
    const run = () => fn().then((t) => t && this._emit(r.id, t)).catch((e) => this.log('poll', r.id, e.message));
    run(); const t = setInterval(run, sec * 1000); t.unref?.(); return () => clearInterval(t);
  }
  // IBKR snapshots for all subscribed IB: symbols, batched, once per second
  _ibStream(r) {
    if (!this.ibkr) { this.log('IB: symbol without IBKR gateway', r.id); return () => {}; }
    this._ibSet ||= new Map(); this._ibSet.set(r.id, r);
    if (!this._ibTimer) {
      this._ibTimer = setInterval(async () => {
        if (!this.ib.authenticated || !this._ibSet.size) return;
        try {
          const ids = [...this._ibSet.values()]; const conids = await Promise.all(ids.map((x) => this.ibkr.conid(x.sym).catch(() => null)));
          const snaps = await this.ibkr.snapshot(conids.filter(Boolean)); const by = new Map(snaps.map((x) => [x.conid, x]));
          ids.forEach((x, i) => { const q = by.get(conids[i]); if (!q || !(q.last > 0 || q.bid > 0)) return; const last = q.last ?? (q.bid + q.ask) / 2;
            this._emit(x.id, { symbol: x.id, time: Date.now() / 1000, last, bid: q.bid ?? last, ask: q.ask ?? last, ccy: this.ccyOf(x), size: q.size, feed: q.feed || 'delayed', delayed: q.feed !== 'live' }); });
        } catch (e) { this.log('ibkr snapshot', e.message); }
      }, 1000); this._ibTimer.unref?.();
    }
    return () => this._ibSet.delete(r.id);
  }
  async _stooqQuote(r) {
    const csv = await this._text(`https://stooq.com/q/l/?s=${encodeURIComponent(r.sym.toLowerCase())}&f=sd2t2ohlcv&h&e=csv`);
    const [, row] = csv.trim().split(/\r?\n/); if (!row) return null;
    const [, d, t, , , , c] = row.split(','); if (!(+c > 0)) return null;
    const p = +c, half = p * 0.0005; // Stooq gives no bid/ask: assume a 10 bps spread
    return { symbol: r.id, time: Date.parse(`${d}T${t || '00:00:00'}Z`) / 1000 || Date.now() / 1000, last: p, bid: p - half, ask: p + half, ccy: this.ccyOf(r), size: 0, delayed: true, feed: 'delayed' };
  }
  async _tdQuote(r) {
    const [symbol] = r.sym.split(':');
    const d = await this._json(`https://api.twelvedata.com/quote?symbol=${encodeURIComponent(symbol)}&apikey=${this.tdKey}`);
    if (!d.close) return null; const p = +d.close, half = p * 0.0002; r.ccy = d.currency;
    return { symbol: r.id, time: (d.timestamp || Date.now() / 1000), last: p, bid: p - half, ask: p + half, ccy: d.currency || 'USD', size: 0 };
  }

  // ------------------------------------------------------------------ search
  async search(q) {
    const Q = String(q || '').toUpperCase().replace(/[\/\- ]/g, ''); if (!Q) return [];
    const out = [];
    for (const [id, p] of Object.entries(SIM_PRESETS)) if (id.includes(Q) || p.name.toUpperCase().includes(Q)) out.push({ id, name: p.name, type: 'Simulated' });
    for (const c of this.memes().list()) if (c.symbol.includes(Q) || 'MEME'.includes(Q)) out.push({ id: c.symbol, name: `${c.name} · ${c.status} · liq ${c.liquidityEUR} €`, type: 'Meme coin (simulated)' });
    const dx = parseDexId(q); if (dx) out.push({ id: dx.id, name: 'DEX pool ' + dx.address, type: 'DEX pool (' + dx.network + ')' });
    const dexP = String(q).trim().length >= 2 ? this.dex.search(String(q).trim(), { limit: 8 }).catch(() => []) : Promise.resolve([]);
    try {
      if (!this._bnList) this._bnList = (await this._json(BN_REST + 'ticker/price')).map((x) => x.symbol);
      const rank = (s) => (s.startsWith(Q) ? 0 : 100) + (['USDT', 'USDC', 'EUR'].some((x) => s === Q + x) ? 0 : 50) + s.length / 100;
      for (const s of this._bnList.filter((s) => s.includes(Q)).sort((a, b) => rank(a) - rank(b)).slice(0, 10)) out.push({ id: 'BINANCE:' + s, name: s, type: 'Crypto' });
    } catch (e) {}
    for (const p of await dexP) out.push({ id: p.id, name: `${p.name} · ${p.dex} · liq ${Math.round((p.liquidityUsd || 0) * this.fx('USD')).toLocaleString('de-DE')} €`, type: 'DEX pool (' + (DEX_NETWORKS[p.network]?.name || p.network) + ')' });
    if (this.tdKey) try {
      const d = await this._json(`https://api.twelvedata.com/symbol_search?symbol=${encodeURIComponent(q)}&outputsize=10`);
      for (const x of d.data || []) if (x.instrument_type !== 'Digital Currency') out.push({ id: 'TD:' + x.symbol + (x.mic_code && !/^(XNYS|XNAS|XNGS|ARCX|BATS)$/.test(x.mic_code) ? ':' + x.mic_code : ''), name: x.instrument_name, type: x.instrument_type, ex: x.exchange });
    } catch (e) {}
    if (/^[A-Z0-9]{1,6}(\.[A-Z]{1,2})?$/.test(Q) || /^[A-Z0-9]{1,6}\.[A-Z]{1,2}$/.test(String(q).toUpperCase())) {
      const s = String(q).toUpperCase(); const id = s.includes('.') ? 'STOOQ:' + s : 'STOOQ:' + s + '.US';
      out.push({ id, name: s + ' (Stooq, daily + delayed quotes)', type: 'Stock' });
      if (this.finnhubKey && !s.includes('.')) out.push({ id: 'FH:' + s, name: s + ' (Finnhub live trades)', type: 'Stock' });
    }
    return out;
  }

  // ------------------------------------------------------------------ FX (ECB reference rates, no key)
  async refreshFx() {
    try {
      const xml = await this._text('https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml');
      const rates = {}; for (const m of xml.matchAll(/currency='([A-Z]{3})' rate='([\d.]+)'/g)) rates[m[1]] = +m[2];
      if (rates.USD) { this.fxRates = rates; this.fxSource = 'ECB ' + (xml.match(/time='([\d-]+)'/)?.[1] || ''); }
    } catch (e) { this.log('fx', e.message); }
  }
  /** units of `base` per 1 unit of `ccy` */
  fx = (ccy, base = 'EUR') => {
    const per = (c) => (c === 'EUR' ? 1 : c === 'USDT' || c === 'USDC' ? this.fxRates.USD : c === 'SOL' && !this.fxRates.SOL && this._pump?.solUsd ? this.fxRates.USD / this._pump.solUsd : this.fxRates[c]);
    if (ccy === base) return 1; const a = per(ccy), b = per(base);
    if (!a || !b) return 1; return b / a;
  };

  close() { for (const s of this.subs.values()) s.stop?.(); this.subs.clear(); clearInterval(this.timer); this.timer = null; clearInterval(this._ibTimer); clearInterval(this._ibCheck); clearInterval(this._dexTimer); clearInterval(this._solT); this._pump?.stop(); try { this.fh?.ws?.close(); } catch (e) {} }
}

export { resample };
