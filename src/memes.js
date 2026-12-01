// Meme coin launchpad: simulated tokens on a constant-product AMM (x·y = k) with hidden fates.
// Most of them rug. Agents get the same kind of "on-chain" hints a real degen sees
// (LP locked, dev wallet %, taxes, holders) — correlated with the fate, but noisy.
import { BarBuilder, resample } from './bars.js';
import { rng } from './sim.js';

const A = ['DOG', 'CAT', 'PEPE', 'WIF', 'MOON', 'ROCKET', 'BONK', 'FROG', 'SHIB', 'GIGA', 'CHAD', 'SIGMA', 'RIZZ', 'GOBLIN', 'HAMSTER', 'TURBO', 'BASED', 'MAXX', 'GOAT', 'PENGU', 'BRETT', 'WOJAK', 'NOOT', 'KITTY', 'BANANA', 'TOAD', 'DEGEN', 'COPE', 'HOPIUM', 'LAMBO'];
const B = ['INU', 'COIN', 'AI', '420', 'X', 'KING', 'WIFHAT', 'ON SOL', 'GOD', '2.0', 'CEO', 'MAXXING', 'CLASSIC', 'PUMP', 'ARMY'];
// probabilities sum to 1
export const FATES = { rug: 0.4, honeypot: 0.12, softrug: 0.16, bleed: 0.2, moon: 0.12 };
const MIN = 60;

export class MemeCoin {
  /**
   * @param {string} id e.g. "MEME:WIFROCKET"
   * @param {object} o {seed, now (sec), name, fate, speed}
   */
  constructor(id, o = {}) {
    const r = this.r = rng(o.seed ?? (Math.random() * 2 ** 32) >>> 0);
    this.symbol = id; this.name = o.name || id.slice(5); this.ccy = 'EUR'; this.speed = o.speed ?? 1; this.paused = false;
    this.fate = o.fate || pick(r, FATES);
    this.launched = o.now ?? Date.now() / 1000; this.clock = this.launched;
    // AMM reserves: E (EUR side) and T (tokens). Price = E / T.
    this.E = 2000 + r() * 18000; this.T = this.E / (0.000002 + r() * 0.0002);
    this.supply = this.T * (1.5 + r() * 3); // tokens outside the pool (holders + dev)
    this.devTokens = this.supply * (this.fate === 'rug' || this.fate === 'softrug' ? 0.25 + r() * 0.35 : 0.03 + r() * 0.15);
    this.lpLocked = this.fate === 'moon' ? r() < 0.85 : this.fate === 'rug' ? r() < 0.15 : r() < 0.5;
    this.renounced = this.fate === 'honeypot' ? r() < 0.1 : r() < 0.55;
    this.taxBuy = round2(this.fate === 'honeypot' ? r() * 3 : r() < 0.6 ? 0 : r() * 5) / 100;
    this.taxSell = round2(this.fate === 'honeypot' ? 0 : r() < 0.5 ? 0 : r() * 8) / 100; // honeypots hide the "tax": selling just fails
    this.holders = 20 + Math.floor(r() * 80); this.volume = 0;
    this.eventAt = this.launched + (6 + r() * 70) * MIN; // when the fate hits (simulated time)
    this.state = 'launch'; this.events = [];
    this.m1 = new BarBuilder(60, 100000); this.s1 = new BarBuilder(1, 7200);
    this.listeners = new Set(); this.carry = 0; this.tps = o.tps ?? 8;
    this._record(0);
    if (o.age) this.fastForward(o.age);
  }
  get price() { return this.E / this.T; }
  get canSell() { return this.fate !== 'honeypot' || this.state === 'dead'; }
  /** Swap on the pool. side 'buy' spends `amount` EUR; 'sell' sells `amount` tokens. Returns tokens/EUR out. */
  swap(side, amount) {
    const k = this.E * this.T;
    if (side === 'buy') { const ein = amount * 0.997; this.E += ein; const out = this.T - k / this.E; this.T -= out; this.volume += amount; return out; }
    const tin = amount * 0.997; this.T += tin; const out = this.E - k / this.T; this.E -= out; this.volume += out; return out;
  }
  /** Paper fills against this coin move the pool like a real trade would. value in EUR. */
  onTrade(side, valueEUR) { if (side === 'buy') this.swap('buy', valueEUR); else this.swap('sell', valueEUR / this.price); this._record(0); }

  _flow(dt) { // dt simulated seconds of organic trading, modeled as a log-price random walk the pool follows
    const r = this.r, age = (this.clock - this.launched) / MIN, m = dt / MIN;
    let mu = 0, sig = 0.12;                                   // drift and volatility per simulated minute (log)
    if (this.state === 'launch') { mu = age < 2 ? 0.35 : 0.12; sig = 0.22; } // snipers, then early pump
    else if (this.state === 'moon') { mu = 0.06; sig = 0.12; }
    else if (this.state === 'dead') { mu = -0.004; sig = 0.04; }
    else if (this.state === 'fade' || (this.fate === 'bleed' && age > 12)) { mu = -0.022; sig = 0.1; }
    else if (this.fate === 'honeypot') { mu = 0.025; sig = 0.05; }   // only buys go through → suspiciously smooth climb
    const p0 = this.price, p1 = p0 * Math.exp(mu * m + sig * Math.sqrt(m) * r.normal()), k = this.E * this.T;
    const E1 = Math.sqrt(k * p1); this.volume += Math.abs(E1 - this.E) * (1 + r() * 2) * (this.state === 'dead' ? 0.05 : 1);
    this.E = E1; this.T = Math.sqrt(k / p1);
    if (p1 > p0 && r() < 0.4 * m * 60) this.holders++; else if (p1 < p0 && this.holders > 5 && r() < 0.15 * m * 60) this.holders--;
  }
  _fate() {
    const r = this.r;
    switch (this.fate) {
      case 'rug': { // dev dumps the whole bag and pulls the LP
        this.swap('sell', this.devTokens * 0.95); this.devTokens *= 0.05;
        const pull = 0.97; this.E *= 1 - pull; this.T *= 1 - pull;
        this.state = 'dead'; this.events.push({ t: this.clock, type: 'rug', text: 'Liquidity removed. Dev wallet dumped. 🪦' }); break;
      }
      case 'honeypot': this.swap('sell', this.devTokens * 0.9); this.E *= 0.05; this.T *= 0.05; this.state = 'dead'; this.events.push({ t: this.clock, type: 'honeypot', text: 'Honeypot: only the dev could sell. Now they did.' }); break;
      case 'softrug': if (this.devTokens > this.supply * 0.02) { const chunk = Math.min(this.devTokens, this.T * (0.06 + r() * 0.16)); this.swap('sell', chunk); this.devTokens -= chunk; this.eventAt = this.clock + (1 + r() * 4) * MIN; this.events.push({ t: this.clock, type: 'dump', text: 'Dev wallet sold ' + Math.round(chunk / this.supply * 100) + '% of supply' }); return; }
        this.state = 'dead'; break;
      case 'moon': if (this.state !== 'moon') { this.state = 'moon'; this.eventAt = this.clock + (15 + r() * 60) * MIN; this.events.push({ t: this.clock, type: 'moon', text: 'Trending on socials 🚀' }); return; }
        this.state = 'fade'; this.events.push({ t: this.clock, type: 'fade', text: 'Hype is over.' }); break;
      default: this.state = 'fade';
    }
    this.eventAt = Infinity;
  }
  _record(size) {
    const p = this.price, t = this.clock;
    this.m1.add(t, p, size); this.s1.add(t, p, size);
  }
  _advance(dt) { // one simulated step of dt seconds
    this.clock += dt;
    if (this.state === 'launch' && this.clock - this.launched > (2 + this.r() * 6) * MIN) this.state = 'trading';
    if (this.clock >= this.eventAt) this._fate();
    const v0 = this.volume; this._flow(dt); this._record(this.volume - v0);
  }
  fastForward(seconds) { const steps = Math.min(20000, Math.ceil(seconds)); const dt = seconds / steps; for (let i = 0; i < steps; i++) this._advance(dt); }
  get quote() {
    const p = this.price, imp100 = 100 / this.E, half = Math.max(0.0015, imp100 / 2 + 0.0015);
    return { symbol: this.symbol, time: this.clock, last: p, bid: p * (1 - half), ask: p * (1 + half), ccy: 'EUR', liquidity: this.E, taxBuy: this.taxBuy, taxSell: this.taxSell, canSell: this.canSell };
  }
  step(realDt) {
    if (this.paused) return [];
    this.carry += this.tps * realDt; const n = Math.floor(this.carry); this.carry -= n; const out = [];
    for (let i = 0; i < n; i++) {
      const v0 = this.volume; this._advance(this.speed / this.tps);
      const tick = { ...this.quote, size: this.volume - v0 }; out.push(tick);
      for (const fn of this.listeners) fn(tick);
    }
    return out;
  }
  onTick(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  bars(sec, limit = 1000) { const b = sec < 60 ? (sec === 1 ? this.s1.bars : resample(this.s1.bars, sec)) : sec === 60 ? this.m1.bars : resample(this.m1.bars, sec); return b.slice(-limit).map((x) => ({ ...x })); }
  set(o) { if (o.speed != null) this.speed = Math.max(0.1, Math.min(10000, +o.speed)); if (o.paused != null) this.paused = !!o.paused; return this.info(); }
  /** Public info only: the fate stays hidden until it happens. */
  info() {
    const mcap = this.price * (this.supply + this.T);
    return {
      symbol: this.symbol, name: this.name, meme: true, speed: this.speed, paused: this.paused, clock: this.clock,
      ageMin: Math.round((this.clock - this.launched) / MIN), price: this.price, mcapEUR: Math.round(mcap), liquidityEUR: Math.round(this.E), volumeEUR: Math.round(this.volume),
      holders: this.holders, devWalletPct: Math.round(this.devTokens / (this.supply + this.T) * 1000) / 10, lpLocked: this.lpLocked, renounced: this.renounced,
      buyTaxPct: Math.round(this.taxBuy * 1000) / 10, sellTaxPct: Math.round(this.taxSell * 1000) / 10,
      status: this.state === 'dead' ? 'dead' : this.state, revealed: this.state === 'dead' || this.state === 'moon' || this.events.length ? this.fate : null,
      changeFromLaunchPct: Math.round((this.price / this.m1.bars[0].open - 1) * 1000) / 10, events: this.events.slice(-5),
    };
  }
}

/** Spawns a fresh meme coin every `everyMin` simulated minutes; keeps the newest `keep`. */
export class Launchpad {
  constructor({ seed = (Math.random() * 2 ** 32) >>> 0, now = Date.now() / 1000, everyMin = 4, keep = 25, prespawn = 8, onSpawn } = {}) {
    this.r = rng(seed); this.coins = new Map(); this.everyMin = everyMin; this.keep = keep; this.onSpawn = onSpawn; this.clock = now; this.carry = 0;
    for (let i = 0; i < prespawn; i++) this.spawn((prespawn - i) * (8 + this.r() * 12) * MIN);
  }
  spawn(age = 0) {
    let t; do { t = pickArr(this.r, A) + (this.r() < 0.6 ? pickArr(this.r, B).replace(/[ .]/g, '') : ''); } while (this.coins.has('MEME:' + t));
    const coin = new MemeCoin('MEME:' + t, { seed: (this.r() * 2 ** 32) >>> 0, now: this.clock - age, name: t.charAt(0) + t.slice(1).toLowerCase(), age });
    this.coins.set(coin.symbol, coin);
    while (this.coins.size > this.keep) { const oldest = [...this.coins.values()].filter((c) => !c.pinned).sort((a, b) => a.launched - b.launched)[0]; if (!oldest) break; this.coins.delete(oldest.symbol); }
    this.onSpawn?.(coin); return coin;
  }
  step(realDt, speed = 1) {
    this.clock += realDt * speed; this.carry += realDt * speed;
    if (this.carry >= this.everyMin * MIN) { this.carry = 0; this.spawn(0); }
    for (const c of this.coins.values()) c.step(realDt);
  }
  get(id) { return this.coins.get(id); }
  list() { return [...this.coins.values()].sort((a, b) => b.launched - a.launched).map((c) => c.info()); }
}

function pick(r, probs) { let x = r(); for (const [k, p] of Object.entries(probs)) { if ((x -= p) <= 0) return k; } return Object.keys(probs)[0]; }
const pickArr = (r, a) => a[Math.floor(r() * a.length)];
const round2 = (x) => Math.round(x * 100) / 100;
