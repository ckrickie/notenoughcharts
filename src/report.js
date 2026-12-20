// Trade report: rebuilds closed trades from an account's fills and asks the question a return
// figure cannot answer: is this an edge, or luck? Pure JS with no I/O, shared by the server,
// the CLI and the browser.
//
// The test is deliberately strict. A paper account needs enough closed trades, a positive
// expectancy after every cost, and a t-statistic that clears a bar raised for the number of
// accounts competing on the same server (the luckiest of many zero-edge agents always looks good).

export const MIN_TRADES = 30;

const r2 = (x) => Math.round(x * 100) / 100;
const money = (x) => (x == null || !Number.isFinite(x) ? null : Math.abs(x) >= 1 || x === 0 ? r2(x) : +x.toPrecision(4));
const sum = (xs) => xs.reduce((s, x) => s + x, 0);

/** Inverse standard normal CDF (Acklam's rational approximation, relative error < 1.2e-9). */
export function normInv(p) {
  if (!(p > 0 && p < 1)) return p === 0 ? -Infinity : p === 1 ? Infinity : NaN;
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const tail = (q) => (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  if (p < 0.02425) return tail(Math.sqrt(-2 * Math.log(p)));
  if (p > 1 - 0.02425) return -tail(Math.sqrt(-2 * Math.log(1 - p)));
  const q = p - 0.5, r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

/**
 * The t-statistic an account must reach when `tests` accounts compete: one-sided 5 %,
 * Bonferroni-corrected for the number of tests, and never below 2.
 * It is a floor: resets and strategy tweaks are extra tries that no counter sees.
 */
export const tBar = (tests = 1) => Math.max(2, normInv(1 - 0.05 / Math.max(1, Math.floor(+tests) || 1)));

/**
 * Closed trades from fills in execution order. A trade runs from flat to flat on one symbol.
 * A fill that flips the position closes one trade and opens the next, splitting its fee by
 * quantity. Trades whose start is older than the kept fills are marked `partial`.
 * @returns {{closed: object[], open: object[]}}
 */
export function closedTrades(fills = []) {
  const open = new Map(), closed = [];
  const flat = (x, q) => Math.abs(x) <= Math.max(1e-9, q * 1e-7);
  const begin = (symbol, dir, time) => { const t = { symbol, side: dir > 0 ? 'long' : 'short', opened: time, closed: null, maxQty: 0, entryNotional: 0, realized: 0, fees: 0, fills: 0, partial: false }; open.set(symbol, t); return t; };
  const finish = (t, time) => { t.closed = time; t.pnl = t.realized - t.fees; closed.push(t); open.delete(t.symbol); };
  for (const f of fills) {
    const q = +f.qty; if (!(q > 0) || !f.symbol) continue;
    const signed = f.side === 'buy' ? q : -q, fee = +f.fee || 0, fx = +f.fx || 1;
    let t = open.get(f.symbol);
    const after = Number.isFinite(f.positionAfter) ? +f.positionAfter : (t ? t.pos : 0) + signed, before = after - signed;
    if (t && flat(before, q)) { t.partial = true; finish(t, f.time); t = null; } // it closed at a fill that is no longer kept
    if (!t && !flat(before, q)) { t = begin(f.symbol, Math.sign(before), null); t.partial = true; t.maxQty = Math.abs(before); } // opened before the oldest kept fill
    if (!t) t = begin(f.symbol, Math.sign(signed), f.time);
    t.fills++; t.pos = after;
    if (flat(before, q) || Math.sign(signed) === Math.sign(before)) { t.fees += fee; t.entryNotional += q * f.price * fx; } // open or add
    else { // reduce, close or flip
      const part = Math.min(q, Math.abs(before)) / q;
      t.realized += +f.realized || 0; t.fees += fee * part;
      if (flat(after, q) || Math.sign(after) !== Math.sign(before)) {
        finish(t, f.time);
        if (!flat(after, q)) { const n = begin(f.symbol, Math.sign(after), f.time); n.fills = 1; n.pos = after; n.fees = fee * (1 - part); n.entryNotional = Math.abs(after) * f.price * fx; n.maxQty = Math.abs(after); }
        continue;
      }
    }
    t.maxQty = Math.max(t.maxQty, Math.abs(after));
  }
  return { closed, open: [...open.values()] };
}

const pubTrade = (t) => ({
  symbol: t.symbol, side: t.side, opened: t.opened, closed: t.closed, holdSec: t.opened != null && t.closed != null ? Math.round(t.closed - t.opened) : null,
  qty: +t.maxQty.toPrecision(8), entryNotional: money(t.entryNotional), realized: money(t.realized), fees: money(t.fees), pnl: money(t.pnl),
  returnPct: t.entryNotional > 0 ? r2(100 * t.pnl / t.entryNotional) : null, fills: t.fills, ...(t.partial ? { partial: true } : {}),
});

/**
 * @param {object} o
 * @param {object[]} o.fills account fills in execution order (PaperBroker fills)
 * @param {object} o.summary PaperBroker.summary() of the same account
 * @param {number} [o.peak] highest equity so far, for the current drawdown
 * @param {number} [o.tests] accounts competing for the top spot (raises the bar)
 * @param {boolean} [o.historyFull] false when older fills were trimmed
 * @param {number} [o.list] include the newest `list` closed trades
 */
export function buildReport({ fills = [], summary, peak, tests = 1, historyFull = true, list = 0 }) {
  const { closed, open } = closedTrades(fills);
  const done = closed.filter((t) => !t.partial), pnl = done.map((t) => t.pnl), n = pnl.length;
  const net = sum(pnl), wins = pnl.filter((x) => x > 0), losses = pnl.filter((x) => x < 0);
  const grossProfit = sum(wins), grossLoss = -sum(losses), realized = sum(done.map((t) => t.realized)), tradeFees = sum(done.map((t) => t.fees));
  // costs the trades do not carry, e.g. network fees of failed or dropped transactions; unknown once fills were trimmed
  const carried = sum(closed.map((t) => t.fees)) + sum(open.map((t) => t.fees));
  const other = historyFull && summary ? Math.max(0, summary.fees - carried) : null, otherCosts = other != null && other >= 0.01 ? other : 0;
  const mean = n ? (net - otherCosts) / n : null; // expectancy after every cost
  const sd = n >= 2 ? Math.sqrt(sum(pnl.map((x) => (x - net / n) ** 2)) / (n - 1)) : null;
  const t = sd > 0 ? mean / (sd / Math.sqrt(n)) : null, bar = tBar(tests);
  const holds = done.filter((x) => x.opened != null).map((x) => x.closed - x.opened);

  const flags = [];
  const best = n ? Math.max(...pnl) : 0, after = net - otherCosts;
  if (after > 0 && best > 0 && best >= 0.5 * after) flags.push({ code: 'concentrated', message: after - best <= 0 ? 'Without its best trade the account loses money.' : `The best trade made ${Math.round(100 * best / after)}% of the net profit.` });
  const costs = tradeFees + otherCosts;
  if (realized > 0 && costs >= 0.5 * realized) flags.push({ code: 'costs', message: `Costs took ${Math.round(100 * costs / realized)}% of the gross trading profit.` });
  if (summary?.positions?.length && Math.abs(summary.unrealized) > Math.max(Math.abs(after), 1)) flags.push({ code: 'open', message: `Open positions (${summary.unrealized >= 0 ? '+' : ''}${money(summary.unrealized)} ${summary.base}) outweigh the closed-trade result.` });
  if (otherCosts) flags.push({ code: 'other-costs', message: `${money(otherCosts)} ${summary.base} of costs sit outside trades (failed or dropped transactions) and count against the expectancy.` });
  const partial = closed.length - done.length;
  if (!historyFull || partial) flags.push({ code: 'history', message: `Older fills were trimmed${partial ? `; ${partial} trade${partial > 1 ? 's' : ''} without a known start ${partial > 1 ? 'are' : 'is'} left out` : ''}. The report covers the kept window.` });

  const [verdict, text] = n === 0 ? ['no-trades', 'No closed trades yet.']
    : n < MIN_TRADES ? ['too-few', `${n} closed trade${n > 1 ? 's' : ''}. Below ${MIN_TRADES}, a result says little either way.`]
    : !(mean > 0) ? ['losing', 'Loses money per trade after costs.']
    : !(t >= bar) ? ['unproven', `Positive after costs, but luck produces results like this (t ${t == null ? '—' : r2(t)} < ${r2(bar)}).`]
    : flags.some((f) => f.code === 'concentrated' || f.code === 'open') ? ['fragile', 'Clears the luck test, but the result rests on a few trades or on open positions.']
    : ['likely-edge', 'Clears the luck test on paper. Paper fills are estimates: confirm on fresh data before risking money.'];

  const by = new Map();
  for (const x of done) { const s = by.get(x.symbol) || { symbol: x.symbol, trades: 0, wins: 0, pnl: 0 }; s.trades++; if (x.pnl > 0) s.wins++; s.pnl += x.pnl; by.set(x.symbol, s); }

  const out = {
    account: summary?.name, base: summary?.base,
    result: summary ? {
      initial: summary.initial, equity: summary.equity, returnPct: summary.returnPct, maxDrawdownPct: summary.maxDrawdownPct,
      drawdownPct: peak > 0 ? Math.max(0, r2(100 * (peak - summary.equity) / peak)) : null, unrealized: summary.unrealized, openPositions: summary.positions?.length ?? 0,
    } : null,
    trades: {
      closed: n, open: open.length, wins: wins.length, losses: losses.length, winRatePct: n ? r2(100 * wins.length / n) : null,
      net: money(net), grossProfit: money(grossProfit), grossLoss: money(grossLoss),
      avgWin: wins.length ? money(grossProfit / wins.length) : null, avgLoss: losses.length ? money(-grossLoss / losses.length) : null,
      payoff: wins.length && losses.length ? r2((grossProfit / wins.length) / (grossLoss / losses.length)) : null,
      profitFactor: grossLoss > 0 ? r2(grossProfit / grossLoss) : null,
      expectancy: n ? money(net / n) : null, largestWin: wins.length ? money(Math.max(...wins)) : null, largestLoss: losses.length ? money(Math.min(...losses)) : null,
      avgHoldSec: holds.length ? Math.round(sum(holds) / holds.length) : null,
    },
    costs: { total: summary ? summary.fees : money(carried), inTrades: money(carried), other: other == null ? null : money(otherCosts), pctOfGross: realized > 0 ? r2(100 * costs / realized) : null },
    edge: {
      verdict, summary: text, trades: n, minTrades: MIN_TRADES, expectancy: money(mean), sd: money(sd), tStat: t == null ? null : r2(t),
      tNeeded: r2(bar), tests: Math.max(1, Math.floor(+tests) || 1), tradesNeeded: mean > 0 && sd > 0 ? Math.max(MIN_TRADES, Math.ceil((bar * sd / mean) ** 2)) : null, flags,
    },
    bySymbol: [...by.values()].sort((x, y) => y.pnl - x.pnl).slice(0, 20).map((s) => ({ symbol: s.symbol, trades: s.trades, winRatePct: r2(100 * s.wins / s.trades), pnl: money(s.pnl) })),
  };
  if (list > 0) out.recent = closed.slice(-list).map(pubTrade);
  return out;
}
