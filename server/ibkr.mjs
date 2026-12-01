// Interactive Brokers connector via the Client Portal Gateway (the small Java program IBKR provides
// for its Web API). Run the gateway on this PC, log in once in the browser at https://localhost:5000,
// then start NotEnoughCharts with IBKR_GATEWAY=https://localhost:5000.
//
// Market data: works with free delayed data; real-time needs IBKR market data subscriptions.
// Trading: LOCKED by default. NEC_IBKR_TRADING=paper allows IBKR paper accounts (ids starting "DU");
// NEC_IBKR_TRADING=live additionally allows real-money accounts. Risk limits are always enforced.
import https from 'node:https';
import http from 'node:http';

export const IB_INTERVALS = { // interval -> [bar, period]
  '1m': ['1min', '2d'], '5m': ['5min', '1w'], '15m': ['15min', '2w'], '30m': ['30min', '1m'], '1h': ['1h', '1m'],
  '2h': ['2h', '3m'], '4h': ['4h', '6m'], '1d': ['1d', '5y'], '1w': ['1w', '15y'], '1M': ['1m', '15y'],
};
// IBKR exchange codes for common listings (symbol suffix → IB exchange)
export const IB_EXCHANGES = { DE: 'IBIS', XETRA: 'IBIS', F: 'FWB', TG: 'TGATE', JP: 'TSEJ', T: 'TSEJ', HK: 'SEHK', L: 'LSE', UK: 'LSE', PA: 'SBF', AS: 'AEB', SW: 'EBS', MI: 'BVME', TO: 'TSE', AX: 'ASX', US: 'SMART' };
const FIELDS = '31,84,86,85,88,7059,6509'; // last, bid, ask, ask size, bid size, last size, availability

export class IbkrClient {
  constructor({ base = process.env.IBKR_GATEWAY || 'https://localhost:5000', request, log = () => {} } = {}) {
    this.base = base.replace(/\/$/, '') + '/v1/api'; this.log = log; this.req = request || this._request.bind(this);
    this.conids = new Map(); this.accountsLoaded = null;
  }
  // The gateway uses a self-signed certificate. Certificate checks are skipped ONLY for a gateway on this machine.
  _request(method, path, body) {
    const url = new URL(this.base + path), local = ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const req = lib.request(url, { method, headers: { 'content-type': 'application/json', 'user-agent': 'notenoughcharts' }, rejectUnauthorized: !local, timeout: 10000 }, (res) => {
        let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => {
          let j = null; try { j = d ? JSON.parse(d) : null; } catch (e) {}
          if (res.statusCode === 401) return reject(Object.assign(new Error('IBKR gateway: not logged in — open ' + url.origin + ' and log in'), { status: 401 }));
          if (res.statusCode >= 400) return reject(Object.assign(new Error('IBKR gateway ' + res.statusCode + ': ' + (j?.error || d.slice(0, 200))), { status: 502 }));
          resolve(j);
        });
      });
      req.on('timeout', () => req.destroy(new Error('IBKR gateway timeout')));
      req.on('error', (e) => reject(Object.assign(new Error('IBKR gateway not reachable at ' + url.origin + ' (' + e.message + ')'), { status: 502 })));
      if (body) req.write(JSON.stringify(body)); req.end();
    });
  }
  async status() {
    try { const s = await this.req('GET', '/iserver/auth/status'); return { reachable: true, authenticated: !!s?.authenticated, connected: !!s?.connected, competing: !!s?.competing }; }
    catch (e) { return { reachable: false, authenticated: false, error: e.message }; }
  }
  tickle() { return this.req('POST', '/tickle').catch(() => null); }
  async accounts() { const j = await this.req('GET', '/iserver/accounts'); this.accountsLoaded = j?.accounts || []; return { accounts: this.accountsLoaded, selected: j?.selectedAccount }; }

  /** "VOW3.DE" / "VOW3@IBIS" / "AAPL" → conid (cached). */
  async conid(sym) {
    if (this.conids.has(sym)) return this.conids.get(sym);
    let [ticker, ex] = sym.includes('@') ? sym.split('@') : sym.includes('.') ? [sym.slice(0, sym.lastIndexOf('.')), IB_EXCHANGES[sym.split('.').pop()] || sym.split('.').pop()] : [sym, null];
    if (/^\d+$/.test(ticker) && !ex) { this.conids.set(sym, +ticker); return +ticker; } // raw conid
    const j = await this.req('GET', '/trsrv/stocks?symbols=' + encodeURIComponent(ticker));
    const list = (j?.[ticker] || []).flatMap((x) => (x.contracts || []).map((c) => ({ ...c, name: x.name })));
    if (!list.length) throw Object.assign(new Error('IBKR has no stock ' + ticker), { status: 404 });
    const hit = (ex && ex !== 'SMART' ? list.find((c) => c.exchange === ex) : null) || list.find((c) => c.isUS) || list[0];
    if (ex && ex !== 'SMART' && hit.exchange !== ex) throw Object.assign(new Error(`IBKR lists ${ticker} on ${list.map((c) => c.exchange).join(', ')} — not ${ex}`), { status: 404 });
    this.conids.set(sym, hit.conid); return hit.conid;
  }
  async snapshot(conids) {
    const j = await this.req('GET', `/iserver/marketdata/snapshot?conids=${conids.join(',')}&fields=${FIELDS}`);
    return (j || []).map((x) => {
      const num = (v) => { const n = parseFloat(String(v ?? '').replace(/^[A-Za-z]+/, '').replace(/,/g, '')); return Number.isFinite(n) ? n : null; };
      const avail = String(x['6509'] || ''); // R = real-time, D = delayed, Z/Y = frozen, N = not subscribed
      return { conid: x.conid, last: num(x['31']), bid: num(x['84']), ask: num(x['86']), size: num(x['7059']) || 0, feed: avail.startsWith('R') ? 'live' : avail.startsWith('D') || avail.startsWith('Y') ? 'delayed' : avail ? 'other' : null, raw: avail };
    });
  }
  async history(conid, iv) {
    const [bar, period] = IB_INTERVALS[iv] || []; if (!bar) throw Object.assign(new Error('IBKR has no ' + iv + ' bars'), { status: 400 });
    const j = await this.req('GET', `/iserver/marketdata/history?conid=${conid}&period=${period}&bar=${bar}&outsideRth=false`);
    return (j?.data || []).map((b) => ({ time: b.t / 1000, open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v * (j.volumeFactor || 1) }));
  }

  // ---------------------------------------------------------------- trading (callers must enforce locks + risk limits)
  async placeOrder(acct, o) {
    if (!this.accountsLoaded) await this.accounts(); // the gateway requires this call before orders
    const conid = await this.conid(o.symbol), cOID = 'nec-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const type = { market: 'MKT', limit: 'LMT', stop: 'STP', stop_limit: 'STOP_LIMIT' }[o.type || 'market'];
    const parent = { conid, cOID, orderType: type, side: o.side.toUpperCase(), quantity: o.qty, tif: (o.tif || 'day').toUpperCase(), outsideRTH: false, ...(o.limit != null ? { price: o.limit } : {}), ...(o.stop != null ? (type === 'STP' ? { price: o.stop } : { auxPrice: o.stop }) : {}) };
    const opp = o.side === 'buy' ? 'SELL' : 'BUY', orders = [parent];
    if (o.tp != null) orders.push({ conid, parentId: cOID, orderType: 'LMT', side: opp, quantity: o.qty, price: o.tp, tif: 'GTC', cOID: cOID + '-tp' });
    if (o.sl != null) orders.push({ conid, parentId: cOID, orderType: 'STP', side: opp, quantity: o.qty, price: o.sl, tif: 'GTC', cOID: cOID + '-sl' });
    let r = await this.req('POST', `/iserver/account/${acct}/orders`, { orders });
    // IBKR answers with warnings ("precautionary messages") that must be confirmed before the order goes through
    for (let i = 0; i < 5 && Array.isArray(r) && r[0]?.id && !r[0]?.order_id; i++) {
      this.log('IBKR confirm:', (r[0].message || []).join(' | '));
      r = await this.req('POST', `/iserver/reply/${r[0].id}`, { confirmed: true });
    }
    const first = Array.isArray(r) ? r[0] : r;
    if (!first?.order_id) throw Object.assign(new Error('IBKR rejected the order: ' + JSON.stringify(r).slice(0, 300)), { status: 400 });
    return { id: String(first.order_id), status: String(first.order_status || 'submitted').toLowerCase(), symbol: o.symbol, side: o.side, qty: o.qty, type: o.type || 'market', limit: o.limit, stop: o.stop, cOID, broker: 'ibkr' };
  }
  cancel(acct, orderId) { return this.req('DELETE', `/iserver/account/${acct}/order/${orderId}`); }
  async openOrders() { const j = await this.req('GET', '/iserver/account/orders'); return (j?.orders || []).filter((o) => !/filled|cancelled|inactive/i.test(o.status)); }
  async positions(acct) { return (await this.req('GET', `/portfolio/${acct}/positions/0`)) || []; }
  async summary(acct) { return (await this.req('GET', `/portfolio/${acct}/summary`)) || {}; }
  async trades() { return (await this.req('GET', '/iserver/account/trades')) || []; }
}

/** Trading permission: off (default) | paper (IBKR paper accounts only) | live. */
export function ibkrTradingMode() { const m = String(process.env.NEC_IBKR_TRADING || 'off').toLowerCase(); return ['paper', 'live'].includes(m) ? m : 'off'; }
export const isPaperAccount = (acct) => /^DU/i.test(acct || '');
