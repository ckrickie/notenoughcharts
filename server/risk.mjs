// Risk guardrails for agent accounts. Applied before ANY order (simulated or routed to IBKR).
// Reducing/closing orders always pass so an agent can get flat even when blocked.

export const LIMIT_KEYS = ['maxOrderEUR', 'maxPositionEUR', 'maxDailyLossPct', 'maxOrdersPerMin', 'allowedSymbols'];
export const IBKR_DEFAULT_LIMITS = { maxOrderEUR: 1000, maxPositionEUR: 5000, maxDailyLossPct: 3, maxOrdersPerMin: 10, allowedSymbols: null };

export function sanitizeLimits(input = {}, base = {}) {
  const out = { ...base };
  for (const k of LIMIT_KEYS) {
    if (!(k in input)) continue; const v = input[k];
    if (v === null || v === '' || v === false) { out[k] = null; continue; }
    if (k === 'allowedSymbols') { out[k] = (Array.isArray(v) ? v : String(v).split(',')).map((x) => String(x).trim().toUpperCase()).filter(Boolean); continue; }
    const n = +v; if (!(n > 0)) throw Object.assign(new Error(k + ' must be a positive number or null'), { status: 400 }); out[k] = n;
  }
  return out;
}

/**
 * @param acct   account record (limits, killed, _orderTimes, dayStart)
 * @param o      {symbol, side, qty}
 * @param ctx    {position, price, fx, equity, now}
 * @returns null when allowed, otherwise a reason string
 */
export function checkOrder(acct, o, { position = 0, price, fx = 1, equity, now = Date.now() / 1000 }) {
  const L = acct.limits || {}, delta = o.side === 'buy' ? o.qty : -o.qty, after = position + delta;
  const reducing = position !== 0 && Math.sign(delta) !== Math.sign(position) && Math.abs(delta) <= Math.abs(position) + 1e-9;
  if (reducing) return null;
  if (acct.killed) return 'kill switch is active for this account (' + acct.killed + ') — only closing orders are allowed';
  if (L.allowedSymbols?.length && !L.allowedSymbols.some((s) => { const u = o.symbol.toUpperCase(); return s === u || u.endsWith(':' + s); })) return `symbol ${o.symbol} is not in this account's allowed list`;
  if (price > 0) {
    const value = o.qty * price * fx, posValue = Math.abs(after) * price * fx;
    if (L.maxOrderEUR && value > L.maxOrderEUR) return `order value ${value.toFixed(2)} exceeds maxOrderEUR ${L.maxOrderEUR}`;
    if (L.maxPositionEUR && posValue > L.maxPositionEUR) return `position would be ${posValue.toFixed(2)}, above maxPositionEUR ${L.maxPositionEUR}`;
  }
  if (L.maxDailyLossPct && equity != null) {
    const day = Math.floor(now / 86400);
    if (!acct.dayStart || acct.dayStart.day !== day) acct.dayStart = { day, equity };
    const loss = (acct.dayStart.equity - equity) / acct.dayStart.equity * 100;
    if (loss >= L.maxDailyLossPct) { acct.killed = `daily loss ${loss.toFixed(2)}% hit the ${L.maxDailyLossPct}% limit`; return 'kill switch triggered: ' + acct.killed; }
  }
  if (L.maxOrdersPerMin) {
    acct._orderTimes = (acct._orderTimes || []).filter((t) => now - t < 60);
    if (acct._orderTimes.length >= L.maxOrdersPerMin) return `rate limit: more than ${L.maxOrdersPerMin} orders per minute`;
    acct._orderTimes.push(now);
  }
  return null;
}
