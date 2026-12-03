// Opening-range breakout — an example strategy for `nec quant run`.
//   nec quant run examples/opening-range.mjs AAPL --date 2026-12-02 --from 09:30 --to 10:30
// The harness calls you in time order and only ever hands you the past:
//   ctx.now (ms), ctx.nyTime, ctx.quote {bid, ask, bidSize, askSize, last}, ctx.bars(sec, n), ctx.tape(n), ctx.news()
//   ctx.position, ctx.cash, ctx.equity, ctx.buy(qty, {limit, stop, tp, sl}), ctx.sell(...), ctx.cancel(id), ctx.openOrders(), ctx.log(...)
// Every order travels with latency, fills against the NBBO that exists when it arrives, waits in the queue if it is a
// limit order, and pays IBKR commission + SEC/FINRA fees.
let high = -Infinity, low = Infinity, done = false;
export default {
  barSec: 60,
  onBar(bar, ctx) {
    const t = ctx.nyTime; // "09:31:00" …
    if (t <= '09:35:00') { high = Math.max(high, bar.high); low = Math.min(low, bar.low); return; } // first 5 minutes = the range
    if (done || ctx.position !== 0 || ctx.openOrders().length) return;
    const shares = Math.floor(10000 / ctx.quote.ask), risk = (high - low) / 2;
    if (bar.close > high) { ctx.buy(shares, { tp: +(bar.close + 2 * risk).toFixed(2), sl: +(bar.close - risk).toFixed(2) }); ctx.log('long breakout', bar.close, 'range', low, high); done = true; }
    else if (bar.close < low) { ctx.sell(shares, { tp: +(bar.close - 2 * risk).toFixed(2), sl: +(bar.close + risk).toFixed(2) }); ctx.log('short breakdown', bar.close, 'range', low, high); done = true; }
  },
  onEnd(ctx) { if (ctx.position) ctx.log('still holding', ctx.position, 'at the end of the window (marked to the last price)'); },
};
