// Tick → OHLC bar building and bar resampling. Shared by browser and server.

/** Bucket start for a timestamp (seconds). Weeks start Monday 00:00 UTC, months on the 1st. */
export function bucket(t, sec) {
  if (sec >= 2592000) { const d = new Date(t * 1000); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000; }
  if (sec === 604800) return Math.floor((t / 86400 + 3) / 7) * 7 * 86400 - 3 * 86400;
  return Math.floor(t / sec) * sec;
}

/** Aggregate ascending bars into larger buckets. */
export function resample(bars, sec) {
  const out = []; let cur = null;
  for (const b of bars) {
    const k = bucket(b.time, sec);
    if (!cur || k !== cur.time) { if (cur) out.push(cur); cur = { time: k, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume || 0 }; if (b.buy != null) cur.buy = b.buy; }
    else { if (b.high > cur.high) cur.high = b.high; if (b.low < cur.low) cur.low = b.low; cur.close = b.close; cur.volume += b.volume || 0; if (b.buy != null) cur.buy = (cur.buy || 0) + b.buy; }
  }
  if (cur) out.push(cur);
  return out;
}

/** Builds bars of one interval from ticks, keeping a bounded history. */
export class BarBuilder {
  constructor(sec, max = 5000, seed = []) { this.sec = sec; this.max = max; this.list = seed.slice(-max); }
  /** Returns {bar, isNew}. Ticks older than the current bar are ignored. */
  /** buyVol: aggressive-buy part of size when the trade side is known (bar.buy only exists then). */
  add(time, price, size = 0, buyVol) {
    const k = bucket(time, this.sec), last = this.list[this.list.length - 1];
    if (last && k < last.time) return { bar: last, isNew: false };
    if (!last || k > last.time) {
      const bar = { time: k, open: price, high: price, low: price, close: price, volume: size };
      if (buyVol != null) bar.buy = buyVol;
      this.list.push(bar); if (this.list.length > this.max) this.list.splice(0, this.list.length - this.max);
      return { bar, isNew: true };
    }
    if (price > last.high) last.high = price; if (price < last.low) last.low = price;
    last.close = price; last.volume += size; if (buyVol != null) last.buy = (last.buy || 0) + buyVol;
    return { bar: last, isNew: false };
  }
  /** Merge a completed/partial bar (e.g. from an exchange kline stream). */
  upsert(bar) {
    const last = this.list[this.list.length - 1];
    if (last && bar.time === last.time) Object.assign(last, bar);
    else if (!last || bar.time > last.time) { this.list.push({ ...bar }); if (this.list.length > this.max) this.list.shift(); }
    return this.list[this.list.length - 1];
  }
  get bars() { return this.list; }
}
