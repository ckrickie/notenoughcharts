// NotEnoughCharts — indicator library.
// Pure functions over Float64Array (NaN = no value). Formulas follow TradingView's built-ins
// so values line up with what traders already know. No DOM access: runs in a Web Worker or Node.

const F = (n) => new Float64Array(n).fill(NaN);
const isNum = (x) => x === x; // fast !isNaN for numbers

// ---------------------------------------------------------------- primitives
export function sma(x, n) {
  const o = F(x.length); let s = 0, c = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    if (!isNum(v)) { s = 0; c = 0; continue; }
    s += v; c++;
    if (c > n) { s -= x[i - n]; c = n; }
    if (c === n) o[i] = s / n;
  }
  return o;
}

/** EMA-style recursion seeded with the SMA of the first n values (skips leading NaN). */
export function ema(x, n, alpha = 2 / (n + 1)) {
  const o = F(x.length); let i = 0;
  while (i < x.length && !isNum(x[i])) i++;
  if (x.length - i < n) return o;
  let s = 0; for (let j = i; j < i + n; j++) s += x[j];
  let p = s / n; o[i + n - 1] = p;
  for (let j = i + n; j < x.length; j++) { const v = x[j]; if (isNum(v)) p = alpha * v + (1 - alpha) * p; o[j] = p; }
  return o;
}
export const rma = (x, n) => ema(x, n, 1 / n);

export function wma(x, n) {
  const o = F(x.length); const den = n * (n + 1) / 2;
  for (let i = n - 1; i < x.length; i++) {
    let s = 0, ok = true;
    for (let j = 0; j < n; j++) { const v = x[i - j]; if (!isNum(v)) { ok = false; break; } s += v * (n - j); }
    if (ok) o[i] = s / den;
  }
  return o;
}

export function sum(x, n) {
  const o = F(x.length); let s = 0, c = 0;
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    if (!isNum(v)) { s = 0; c = 0; continue; }
    s += v; c++;
    if (c > n) { s -= x[i - n]; c = n; }
    if (c === n) o[i] = s;
  }
  return o;
}

export function stdev(x, n) {
  const m = sma(x, n), o = F(x.length);
  for (let i = n - 1; i < x.length; i++) {
    if (!isNum(m[i])) continue;
    let ss = 0; for (let j = i - n + 1; j <= i; j++) { const d = x[j] - m[i]; ss += d * d; }
    o[i] = Math.sqrt(ss / n);
  }
  return o;
}

export function highest(x, n) {
  const o = F(x.length);
  for (let i = n - 1; i < x.length; i++) {
    let m = -Infinity; for (let j = i - n + 1; j <= i; j++) if (x[j] > m) m = x[j];
    o[i] = m === -Infinity ? NaN : m;
  }
  return o;
}
export function lowest(x, n) {
  const o = F(x.length);
  for (let i = n - 1; i < x.length; i++) {
    let m = Infinity; for (let j = i - n + 1; j <= i; j++) if (x[j] < m) m = x[j];
    o[i] = m === Infinity ? NaN : m;
  }
  return o;
}

export function change(x, n = 1) { const o = F(x.length); for (let i = n; i < x.length; i++) o[i] = x[i] - x[i - n]; return o; }
const map = (x, f) => { const o = F(x.length); for (let i = 0; i < x.length; i++) o[i] = f(x[i], i); return o; };
const zip = (a, b, f) => { const o = F(a.length); for (let i = 0; i < a.length; i++) o[i] = f(a[i], b[i], i); return o; };
const shiftBack = (x, n) => { const o = F(x.length); for (let i = n; i < x.length; i++) o[i] = x[i - n]; return o; };
const cum = (x) => { const o = F(x.length); let s = 0, started = false; for (let i = 0; i < x.length; i++) { if (isNum(x[i])) { s += x[i]; started = true; } if (started) o[i] = s; } return o; };

export function trueRange(h, l, c, handleNa = true) {
  const o = F(c.length);
  for (let i = 0; i < c.length; i++) {
    if (i === 0) { o[i] = handleNa ? h[i] - l[i] : NaN; continue; }
    o[i] = Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  }
  return o;
}
export const atr = (h, l, c, n) => rma(trueRange(h, l, c), n);

export function rsi(x, n) {
  const up = F(x.length), dn = F(x.length);
  for (let i = 1; i < x.length; i++) { const d = x[i] - x[i - 1]; up[i] = d > 0 ? d : 0; dn[i] = d < 0 ? -d : 0; }
  const au = rma(up, n), ad = rma(dn, n);
  return zip(au, ad, (u, d) => !isNum(u) ? NaN : d === 0 ? (u === 0 ? 50 : 100) : u === 0 ? 0 : 100 - 100 / (1 + u / d));
}

export function linreg(x, n, offset = 0) {
  const o = F(x.length); const sx = n * (n - 1) / 2, sxx = (n - 1) * n * (2 * n - 1) / 6;
  for (let i = n - 1; i < x.length; i++) {
    let sy = 0, sxy = 0, ok = true;
    for (let j = 0; j < n; j++) { const v = x[i - n + 1 + j]; if (!isNum(v)) { ok = false; break; } sy += v; sxy += j * v; }
    if (!ok) continue;
    const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx), icpt = (sy - slope * sx) / n;
    o[i] = icpt + slope * (n - 1 - offset);
  }
  return o;
}

function stochRaw(src, h, l, n) {
  const hh = highest(h, n), ll = lowest(l, n);
  return map(src, (v, i) => !isNum(hh[i]) ? NaN : hh[i] === ll[i] ? 0 : 100 * (v - ll[i]) / (hh[i] - ll[i]));
}
function percentRank(x, n) {
  const o = F(x.length);
  for (let i = n; i < x.length; i++) {
    if (!isNum(x[i])) continue; let c = 0, ok = true;
    for (let j = i - n; j < i; j++) { if (!isNum(x[j])) { ok = false; break; } if (x[j] <= x[i]) c++; }
    if (ok) o[i] = 100 * c / n;
  }
  return o;
}
const swma = (x) => { const o = F(x.length); for (let i = 3; i < x.length; i++) o[i] = (x[i - 3] + 2 * x[i - 2] + 2 * x[i - 1] + x[i]) / 6; return o; };

export function source(d, name) {
  const { o, h, l, c } = d, n = c.length;
  switch (name) {
    case 'open': return o; case 'high': return h; case 'low': return l;
    case 'hl2': { const r = F(n); for (let i = 0; i < n; i++) r[i] = (h[i] + l[i]) / 2; return r; }
    case 'hlc3': { const r = F(n); for (let i = 0; i < n; i++) r[i] = (h[i] + l[i] + c[i]) / 3; return r; }
    case 'ohlc4': { const r = F(n); for (let i = 0; i < n; i++) r[i] = (o[i] + h[i] + l[i] + c[i]) / 4; return r; }
    default: return c;
  }
}

function maOf(type, x, n, v) {
  switch (type) {
    case 'EMA': return ema(x, n); case 'WMA': return wma(x, n); case 'RMA': return rma(x, n);
    case 'VWMA': return zip(sma(zip(x, v, (a, b) => a * b), n), sma(v, n), (a, b) => a / b);
    default: return sma(x, n);
  }
}

// ---------------------------------------------------------------- registry
const SRC = (d = 'close') => ({ k: 'source', label: 'Source', t: 'source', d });
const LEN = (d, label = 'Length') => ({ k: 'length', label, t: 'int', d, min: 1, max: 2000 });
const OFFSET = { k: 'offset', label: 'Offset', t: 'int', d: 0, min: -500, max: 500 };
const MA_TYPES = ['SMA', 'EMA', 'WMA', 'RMA', 'VWMA'];
const ma1 = (id, name, short, d, color, fn, cat = 'Moving averages') => ({
  id, name, short, overlay: true, cat,
  inputs: [LEN(d), SRC(), OFFSET],
  outputs: [{ k: 'v', label: short, color, w: 1.5 }],
  calc: (D, p) => ({ v: fn(source(D, p.source), p.length, D), _shift: { v: p.offset } }),
});

export const INDICATORS = [
  // ---- moving averages
  ma1('sma', 'Moving Average Simple', 'SMA', 9, '#2962ff', (x, n) => sma(x, n)),
  ma1('ema', 'Moving Average Exponential', 'EMA', 9, '#ff9800', (x, n) => ema(x, n)),
  ma1('wma', 'Moving Average Weighted', 'WMA', 9, '#00bcd4', (x, n) => wma(x, n)),
  ma1('hma', 'Hull Moving Average', 'HMA', 9, '#e91e63', (x, n) => wma(zip(wma(x, Math.max(1, Math.floor(n / 2))), wma(x, n), (a, b) => 2 * a - b), Math.max(1, Math.floor(Math.sqrt(n))))),
  ma1('dema', 'Double EMA', 'DEMA', 9, '#43a047', (x, n) => { const e = ema(x, n); return zip(e, ema(e, n), (a, b) => 2 * a - b); }),
  ma1('tema', 'Triple EMA', 'TEMA', 9, '#7e57c2', (x, n) => { const e1 = ema(x, n), e2 = ema(e1, n), e3 = ema(e2, n); return map(e1, (a, i) => 3 * a - 3 * e2[i] + e3[i]); }),
  ma1('smma', 'Smoothed Moving Average', 'SMMA', 7, '#673ab7', (x, n) => rma(x, n)),
  ma1('vwma', 'Volume Weighted Moving Average', 'VWMA', 20, '#26a69a', (x, n, D) => maOf('VWMA', x, n, D.v)),
  ma1('lsma', 'Least Squares Moving Average', 'LSMA', 25, '#ff5252', (x, n) => linreg(x, n, 0)),
  {
    id: 'alma', name: 'Arnaud Legoux Moving Average', short: 'ALMA', overlay: true, cat: 'Moving averages',
    inputs: [LEN(9), SRC(), { k: 'aoff', label: 'Offset (0–1)', t: 'float', d: 0.85, step: 0.05 }, { k: 'sigma', label: 'Sigma', t: 'float', d: 6, step: 0.5 }],
    outputs: [{ k: 'v', label: 'ALMA', color: '#2196f3', w: 1.5 }],
    calc(D, p) {
      const x = source(D, p.source), n = p.length, m = p.aoff * (n - 1), s = n / p.sigma, w = [];
      let norm = 0; for (let i = 0; i < n; i++) { w[i] = Math.exp(-((i - m) ** 2) / (2 * s * s)); norm += w[i]; }
      const o = F(x.length);
      for (let i = n - 1; i < x.length; i++) { let t = 0; for (let j = 0; j < n; j++) t += x[i - (n - 1 - j)] * w[j]; o[i] = t / norm; }
      return { v: o };
    },
  },
  {
    id: 'mcginley', name: 'McGinley Dynamic', short: 'MD', overlay: true, cat: 'Moving averages',
    inputs: [LEN(14), SRC()],
    outputs: [{ k: 'v', label: 'MD', color: '#00897b', w: 1.5 }],
    calc(D, p) {
      const x = source(D, p.source), e = ema(x, p.length), o = F(x.length);
      for (let i = 0; i < x.length; i++) {
        const prev = i ? o[i - 1] : NaN;
        o[i] = !isNum(prev) ? e[i] : prev + (x[i] - prev) / (p.length * Math.pow(x[i] / prev, 4));
      }
      return { v: o };
    },
  },
  {
    id: 'alligator', name: 'Williams Alligator', short: 'Alligator', overlay: true, cat: 'Moving averages',
    inputs: [{ k: 'jaw', label: 'Jaw length', t: 'int', d: 13 }, { k: 'teeth', label: 'Teeth length', t: 'int', d: 8 }, { k: 'lips', label: 'Lips length', t: 'int', d: 5 },
      { k: 'jawOff', label: 'Jaw offset', t: 'int', d: 8 }, { k: 'teethOff', label: 'Teeth offset', t: 'int', d: 5 }, { k: 'lipsOff', label: 'Lips offset', t: 'int', d: 3 }],
    outputs: [{ k: 'jaw', label: 'Jaw', color: '#2962ff', w: 1.5 }, { k: 'teeth', label: 'Teeth', color: '#e91e63', w: 1.5 }, { k: 'lips', label: 'Lips', color: '#66bb6a', w: 1.5 }],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.06)' }],
    calc(D, p) { const x = source(D, 'hl2'); return { jaw: rma(x, p.jaw), teeth: rma(x, p.teeth), lips: rma(x, p.lips), _shift: { jaw: p.jawOff, teeth: p.teethOff, lips: p.lipsOff } }; },
  },

  // ---- bands & channels
  {
    id: 'bb', name: 'Bollinger Bands', short: 'BB', overlay: true, cat: 'Bands & channels',
    inputs: [LEN(20), SRC(), { k: 'mult', label: 'StdDev', t: 'float', d: 2, step: 0.1 }, { k: 'maType', label: 'Basis MA', t: 'select', d: 'SMA', opts: MA_TYPES }],
    outputs: [{ k: 'basis', label: 'Basis', color: '#ff6d00', w: 1 }, { k: 'upper', label: 'Upper', color: '#2962ff', w: 1 }, { k: 'lower', label: 'Lower', color: '#2962ff', w: 1 }],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.06)' }],
    calc(D, p) { const x = source(D, p.source), b = maOf(p.maType, x, p.length, D.v), sd = stdev(x, p.length); return { basis: b, upper: zip(b, sd, (m, s) => m + p.mult * s), lower: zip(b, sd, (m, s) => m - p.mult * s) }; },
  },
  {
    id: 'kc', name: 'Keltner Channels', short: 'KC', overlay: true, cat: 'Bands & channels',
    inputs: [LEN(20), SRC(), { k: 'mult', label: 'Multiplier', t: 'float', d: 2, step: 0.1 }, { k: 'atrLen', label: 'ATR length', t: 'int', d: 10 }, { k: 'useEma', label: 'Use EMA', t: 'bool', d: true }],
    outputs: [{ k: 'basis', label: 'Basis', color: '#2962ff', w: 1 }, { k: 'upper', label: 'Upper', color: '#2962ff', w: 1 }, { k: 'lower', label: 'Lower', color: '#2962ff', w: 1 }],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.06)' }],
    calc(D, p) { const x = source(D, p.source), b = p.useEma ? ema(x, p.length) : sma(x, p.length), r = atr(D.h, D.l, D.c, p.atrLen); return { basis: b, upper: zip(b, r, (m, a) => m + p.mult * a), lower: zip(b, r, (m, a) => m - p.mult * a) }; },
  },
  {
    id: 'dc', name: 'Donchian Channels', short: 'DC', overlay: true, cat: 'Bands & channels',
    inputs: [LEN(20)],
    outputs: [{ k: 'basis', label: 'Basis', color: '#ff6d00', w: 1 }, { k: 'upper', label: 'Upper', color: '#2962ff', w: 1 }, { k: 'lower', label: 'Lower', color: '#2962ff', w: 1 }],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.06)' }],
    calc(D, p) { const u = highest(D.h, p.length), l = lowest(D.l, p.length); return { basis: zip(u, l, (a, b) => (a + b) / 2), upper: u, lower: l }; },
  },
  {
    id: 'env', name: 'Envelope', short: 'Env', overlay: true, cat: 'Bands & channels',
    inputs: [LEN(20), SRC(), { k: 'pct', label: 'Percent', t: 'float', d: 10, step: 0.5 }, { k: 'exp', label: 'Exponential', t: 'bool', d: false }],
    outputs: [{ k: 'basis', label: 'Basis', color: '#ff6d00', w: 1 }, { k: 'upper', label: 'Upper', color: '#2962ff', w: 1 }, { k: 'lower', label: 'Lower', color: '#2962ff', w: 1 }],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(33,150,243,0.06)' }],
    calc(D, p) { const x = source(D, p.source), b = p.exp ? ema(x, p.length) : sma(x, p.length), k = p.pct / 100; return { basis: b, upper: map(b, (m) => m * (1 + k)), lower: map(b, (m) => m * (1 - k)) }; },
  },
  {
    id: 'ichimoku', name: 'Ichimoku Cloud', short: 'Ichimoku', overlay: true, cat: 'Trend',
    inputs: [{ k: 'conv', label: 'Conversion line', t: 'int', d: 9 }, { k: 'base', label: 'Base line', t: 'int', d: 26 }, { k: 'spanB', label: 'Leading span B', t: 'int', d: 52 }, { k: 'disp', label: 'Displacement', t: 'int', d: 26 }],
    outputs: [{ k: 'conv', label: 'Conversion', color: '#2962ff', w: 1 }, { k: 'base', label: 'Base', color: '#b71c1c', w: 1 }, { k: 'lag', label: 'Lagging', color: '#43a047', w: 1 },
      { k: 'a', label: 'Lead A', color: '#66bb6a', w: 1 }, { k: 'b', label: 'Lead B', color: '#ef5350', w: 1 }],
    fills: [{ a: 'a', b: 'b', up: 'rgba(67,160,71,0.18)', down: 'rgba(244,67,54,0.18)' }],
    calc(D, p) {
      const mid = (n) => zip(highest(D.h, n), lowest(D.l, n), (a, b) => (a + b) / 2);
      const conv = mid(p.conv), base = mid(p.base);
      return { conv, base, lag: D.c, a: zip(conv, base, (x, y) => (x + y) / 2), b: mid(p.spanB), _shift: { lag: -(p.disp - 1), a: p.disp - 1, b: p.disp - 1 } };
    },
  },
  {
    id: 'psar', name: 'Parabolic SAR', short: 'SAR', overlay: true, cat: 'Trend',
    inputs: [{ k: 'start', label: 'Start', t: 'float', d: 0.02, step: 0.01 }, { k: 'inc', label: 'Increment', t: 'float', d: 0.02, step: 0.01 }, { k: 'max', label: 'Maximum', t: 'float', d: 0.2, step: 0.01 }],
    outputs: [{ k: 'v', label: 'SAR', color: '#2962ff', w: 1, type: 'dots' }],
    calc(D, p) {
      const { h, l, c } = D, n = c.length, o = F(n);
      let result = NaN, maxMin = NaN, acc = NaN, below = false;
      for (let i = 1; i < n; i++) {
        let first = false;
        if (i === 1) { if (c[1] > c[0]) { below = true; maxMin = h[1]; result = l[0]; } else { below = false; maxMin = l[1]; result = h[0]; } first = true; acc = p.start; }
        result = result + acc * (maxMin - result);
        if (below) { if (result > l[i]) { first = true; below = false; result = Math.max(h[i], maxMin); maxMin = l[i]; acc = p.start; } }
        else if (result < h[i]) { first = true; below = true; result = Math.min(l[i], maxMin); maxMin = h[i]; acc = p.start; }
        if (!first) {
          if (below) { if (h[i] > maxMin) { maxMin = h[i]; acc = Math.min(acc + p.inc, p.max); } }
          else if (l[i] < maxMin) { maxMin = l[i]; acc = Math.min(acc + p.inc, p.max); }
        }
        if (below) { result = Math.min(result, l[i - 1]); if (i > 1) result = Math.min(result, l[i - 2]); }
        else { result = Math.max(result, h[i - 1]); if (i > 1) result = Math.max(result, h[i - 2]); }
        o[i] = result;
      }
      return { v: o };
    },
  },
  {
    id: 'supertrend', name: 'Supertrend', short: 'Supertrend', overlay: true, cat: 'Trend',
    inputs: [{ k: 'atrLen', label: 'ATR length', t: 'int', d: 10 }, { k: 'factor', label: 'Factor', t: 'float', d: 3, step: 0.1 }],
    outputs: [{ k: 'up', label: 'Up trend', color: '#26a69a', w: 2 }, { k: 'down', label: 'Down trend', color: '#ef5350', w: 2 }],
    calc(D, p) {
      const { h, l, c } = D, n = c.length, a = atr(h, l, c, p.atrLen), up = F(n), down = F(n);
      let pu = NaN, pl = NaN, ps = NaN;
      for (let i = 0; i < n; i++) {
        const src = (h[i] + l[i]) / 2; let ub = src + p.factor * a[i], lb = src - p.factor * a[i];
        const prevL = isNum(pl) ? pl : 0, prevU = isNum(pu) ? pu : 0;
        if (i > 0) { lb = lb > prevL || c[i - 1] < prevL ? lb : prevL; ub = ub < prevU || c[i - 1] > prevU ? ub : prevU; }
        let dir;
        if (i === 0 || !isNum(a[i - 1])) dir = 1;
        else if (ps === pu) dir = c[i] > ub ? -1 : 1;
        else dir = c[i] < lb ? 1 : -1;
        const st = dir === -1 ? lb : ub;
        if (isNum(a[i])) { if (dir === -1) up[i] = st; else down[i] = st; }
        pu = ub; pl = lb; ps = st;
      }
      return { up, down };
    },
  },
  {
    id: 'vwap', name: 'VWAP (session)', short: 'VWAP', overlay: true, cat: 'Volume',
    inputs: [SRC('hlc3')],
    outputs: [{ k: 'v', label: 'VWAP', color: '#2962ff', w: 1.5 }],
    calc(D, p) {
      const x = source(D, p.source), o = F(x.length); let pv = 0, vv = 0, day = -1;
      for (let i = 0; i < x.length; i++) {
        const dd = Math.floor(D.t[i] / 86400); if (dd !== day) { day = dd; pv = 0; vv = 0; }
        pv += x[i] * D.v[i]; vv += D.v[i]; o[i] = vv ? pv / vv : x[i];
      }
      return { v: o };
    },
  },
  {
    id: 'vol', name: 'Volume', short: 'Vol', overlay: true, cat: 'Volume', special: 'volume',
    inputs: [{ k: 'maLen', label: 'MA length (0 = off)', t: 'int', d: 0, min: 0 }],
    outputs: [{ k: 'v', label: 'Volume', color: '#26a69a', type: 'hist', fmt: 'volume' }, { k: 'ma', label: 'Volume MA', color: '#2196f3', w: 1, fmt: 'volume' }],
    calc(D, p) { return { v: D.v, ma: p.maLen > 0 ? sma(D.v, p.maLen) : F(D.v.length) }; },
  },

  // ---- oscillators / momentum
  {
    id: 'rsi', name: 'Relative Strength Index', short: 'RSI', cat: 'Momentum', range: [0, 100],
    inputs: [LEN(14), SRC(), { k: 'maLen', label: 'MA length (0 = off)', t: 'int', d: 14, min: 0 }],
    outputs: [{ k: 'rsi', label: 'RSI', color: '#7e57c2', w: 1.5 }, { k: 'ma', label: 'MA', color: '#f7c948', w: 1 }],
    levels: [70, 50, 30],
    calc(D, p) { const r = rsi(source(D, p.source), p.length); return { rsi: r, ma: p.maLen > 0 ? sma(r, p.maLen) : F(r.length) }; },
  },
  {
    id: 'stoch', name: 'Stochastic', short: 'Stoch', cat: 'Momentum', range: [0, 100],
    inputs: [{ k: 'kLen', label: '%K length', t: 'int', d: 14 }, { k: 'kSmooth', label: '%K smoothing', t: 'int', d: 1 }, { k: 'dSmooth', label: '%D smoothing', t: 'int', d: 3 }],
    outputs: [{ k: 'k', label: '%K', color: '#2962ff', w: 1.5 }, { k: 'd', label: '%D', color: '#ff6d00', w: 1.5 }],
    levels: [80, 50, 20],
    calc(D, p) { const k = sma(stochRaw(D.c, D.h, D.l, p.kLen), p.kSmooth); return { k, d: sma(k, p.dSmooth) }; },
  },
  {
    id: 'stochrsi', name: 'Stochastic RSI', short: 'Stoch RSI', cat: 'Momentum', range: [0, 100],
    inputs: [{ k: 'k', label: 'K', t: 'int', d: 3 }, { k: 'd', label: 'D', t: 'int', d: 3 }, { k: 'rsiLen', label: 'RSI length', t: 'int', d: 14 }, { k: 'stochLen', label: 'Stochastic length', t: 'int', d: 14 }, SRC()],
    outputs: [{ k: 'k', label: 'K', color: '#2962ff', w: 1.5 }, { k: 'd', label: 'D', color: '#ff6d00', w: 1.5 }],
    levels: [80, 50, 20],
    calc(D, p) { const r = rsi(source(D, p.source), p.rsiLen); const k = sma(stochRaw(r, r, r, p.stochLen), p.k); return { k, d: sma(k, p.d) }; },
  },
  {
    id: 'macd', name: 'MACD', short: 'MACD', cat: 'Momentum',
    inputs: [{ k: 'fast', label: 'Fast length', t: 'int', d: 12 }, { k: 'slow', label: 'Slow length', t: 'int', d: 26 }, SRC(), { k: 'signal', label: 'Signal smoothing', t: 'int', d: 9 },
      { k: 'oscMa', label: 'Oscillator MA', t: 'select', d: 'EMA', opts: ['EMA', 'SMA'] }, { k: 'sigMa', label: 'Signal MA', t: 'select', d: 'EMA', opts: ['EMA', 'SMA'] }],
    outputs: [{ k: 'hist', label: 'Histogram', color: '#26a69a', type: 'hist', scheme: 'macd' }, { k: 'macd', label: 'MACD', color: '#2962ff', w: 1.5 }, { k: 'signal', label: 'Signal', color: '#ff6d00', w: 1.5 }],
    levels: [0],
    calc(D, p) {
      const x = source(D, p.source), f = p.oscMa === 'SMA' ? sma(x, p.fast) : ema(x, p.fast), s = p.oscMa === 'SMA' ? sma(x, p.slow) : ema(x, p.slow);
      const m = zip(f, s, (a, b) => a - b), sig = p.sigMa === 'SMA' ? sma(m, p.signal) : ema(m, p.signal);
      return { macd: m, signal: sig, hist: zip(m, sig, (a, b) => a - b) };
    },
  },
  {
    id: 'cci', name: 'Commodity Channel Index', short: 'CCI', cat: 'Momentum',
    inputs: [LEN(20), SRC('hlc3')],
    outputs: [{ k: 'v', label: 'CCI', color: '#2196f3', w: 1.5 }], levels: [100, 0, -100],
    calc(D, p) {
      const x = source(D, p.source), n = p.length, m = sma(x, n), o = F(x.length);
      for (let i = n - 1; i < x.length; i++) { let dev = 0; for (let j = i - n + 1; j <= i; j++) dev += Math.abs(x[j] - m[i]); dev /= n; o[i] = dev === 0 ? 0 : (x[i] - m[i]) / (0.015 * dev); }
      return { v: o };
    },
  },
  {
    id: 'willr', name: 'Williams %R', short: '%R', cat: 'Momentum', range: [-100, 0],
    inputs: [LEN(14), SRC()], outputs: [{ k: 'v', label: '%R', color: '#7e57c2', w: 1.5 }], levels: [-20, -50, -80],
    calc(D, p) { const hh = highest(D.h, p.length), ll = lowest(D.l, p.length), x = source(D, p.source); return { v: map(x, (v, i) => hh[i] === ll[i] ? 0 : 100 * (v - hh[i]) / (hh[i] - ll[i])) }; },
  },
  {
    id: 'mom', name: 'Momentum', short: 'Mom', cat: 'Momentum',
    inputs: [LEN(10), SRC()], outputs: [{ k: 'v', label: 'Mom', color: '#2196f3', w: 1.5 }], levels: [0],
    calc(D, p) { return { v: change(source(D, p.source), p.length) }; },
  },
  {
    id: 'roc', name: 'Rate Of Change', short: 'ROC', cat: 'Momentum',
    inputs: [LEN(9), SRC()], outputs: [{ k: 'v', label: 'ROC', color: '#2196f3', w: 1.5 }], levels: [0],
    calc(D, p) { const x = source(D, p.source), n = p.length; return { v: map(x, (v, i) => i < n ? NaN : 100 * (v - x[i - n]) / x[i - n]) }; },
  },
  {
    id: 'trix', name: 'TRIX', short: 'TRIX', cat: 'Momentum',
    inputs: [LEN(18)], outputs: [{ k: 'v', label: 'TRIX', color: '#e91e63', w: 1.5 }], levels: [0],
    calc(D, p) { const n = p.length; const e = ema(ema(ema(map(D.c, Math.log), n), n), n); return { v: map(change(e), (x) => 10000 * x) }; },
  },
  {
    id: 'ao', name: 'Awesome Oscillator', short: 'AO', cat: 'Momentum',
    inputs: [{ k: 'fast', label: 'Fast', t: 'int', d: 5 }, { k: 'slow', label: 'Slow', t: 'int', d: 34 }],
    outputs: [{ k: 'v', label: 'AO', color: '#26a69a', type: 'hist', scheme: 'rising' }], levels: [0],
    calc(D, p) { const x = source(D, 'hl2'); return { v: zip(sma(x, p.fast), sma(x, p.slow), (a, b) => a - b) }; },
  },
  {
    id: 'dmi', name: 'Directional Movement Index (ADX)', short: 'DMI', cat: 'Trend',
    inputs: [{ k: 'diLen', label: 'DI length', t: 'int', d: 14 }, { k: 'adxLen', label: 'ADX smoothing', t: 'int', d: 14 }],
    outputs: [{ k: 'adx', label: 'ADX', color: '#ff5252', w: 1.5 }, { k: 'plus', label: '+DI', color: '#2962ff', w: 1 }, { k: 'minus', label: '−DI', color: '#ff6d00', w: 1 }],
    levels: [25],
    calc(D, p) {
      const { h, l, c } = D, n = c.length, pdm = F(n), mdm = F(n);
      for (let i = 1; i < n; i++) { const up = h[i] - h[i - 1], dn = l[i - 1] - l[i]; pdm[i] = up > dn && up > 0 ? up : 0; mdm[i] = dn > up && dn > 0 ? dn : 0; }
      const tr = rma(trueRange(h, l, c, false), p.diLen);
      const plus = zip(rma(pdm, p.diLen), tr, (a, b) => 100 * a / b), minus = zip(rma(mdm, p.diLen), tr, (a, b) => 100 * a / b);
      const dx = zip(plus, minus, (a, b) => Math.abs(a - b) / ((a + b) === 0 ? 1 : a + b));
      return { adx: map(rma(dx, p.adxLen), (x) => 100 * x), plus, minus };
    },
  },
  {
    id: 'aroon', name: 'Aroon', short: 'Aroon', cat: 'Trend', range: [0, 100],
    inputs: [LEN(14)],
    outputs: [{ k: 'up', label: 'Up', color: '#ff6d00', w: 1.5 }, { k: 'down', label: 'Down', color: '#2962ff', w: 1.5 }],
    calc(D, p) {
      const n = p.length, len = D.c.length, up = F(len), dn = F(len);
      for (let i = n; i < len; i++) {
        let hi = -Infinity, hiAt = i, lo = Infinity, loAt = i;
        for (let j = i - n; j <= i; j++) { if (D.h[j] >= hi) { hi = D.h[j]; hiAt = j; } if (D.l[j] <= lo) { lo = D.l[j]; loAt = j; } }
        up[i] = 100 * (n - (i - hiAt)) / n; dn[i] = 100 * (n - (i - loAt)) / n;
      }
      return { up, down: dn };
    },
  },
  {
    id: 'tsi', name: 'True Strength Index', short: 'TSI', cat: 'Momentum',
    inputs: [{ k: 'long', label: 'Long length', t: 'int', d: 25 }, { k: 'short', label: 'Short length', t: 'int', d: 13 }, { k: 'signal', label: 'Signal length', t: 'int', d: 13 }],
    outputs: [{ k: 'v', label: 'TSI', color: '#2962ff', w: 1.5 }, { k: 'signal', label: 'Signal', color: '#e91e63', w: 1 }], levels: [0],
    calc(D, p) {
      const pc = change(D.c), ds = (x) => ema(ema(x, p.long), p.short);
      const v = zip(ds(pc), ds(map(pc, Math.abs)), (a, b) => 100 * a / b); return { v, signal: ema(v, p.signal) };
    },
  },
  {
    id: 'ppo', name: 'Percentage Price Oscillator', short: 'PPO', cat: 'Momentum',
    inputs: [{ k: 'fast', label: 'Fast', t: 'int', d: 12 }, { k: 'slow', label: 'Slow', t: 'int', d: 26 }, { k: 'signal', label: 'Signal', t: 'int', d: 9 }, SRC()],
    outputs: [{ k: 'hist', label: 'Histogram', color: '#26a69a', type: 'hist', scheme: 'macd' }, { k: 'v', label: 'PPO', color: '#2962ff', w: 1.5 }, { k: 'signal', label: 'Signal', color: '#ff6d00', w: 1.5 }],
    levels: [0],
    calc(D, p) { const x = source(D, p.source), s = ema(x, p.slow), v = zip(ema(x, p.fast), s, (a, b) => 100 * (a - b) / b), sig = ema(v, p.signal); return { v, signal: sig, hist: zip(v, sig, (a, b) => a - b) }; },
  },
  {
    id: 'cmo', name: 'Chande Momentum Oscillator', short: 'CMO', cat: 'Momentum', range: [-100, 100],
    inputs: [LEN(9), SRC()], outputs: [{ k: 'v', label: 'CMO', color: '#2196f3', w: 1.5 }], levels: [50, 0, -50],
    calc(D, p) { const m = change(source(D, p.source)), s1 = sum(map(m, (x) => x >= 0 ? x : 0), p.length), s2 = sum(map(m, (x) => x >= 0 ? 0 : -x), p.length); return { v: zip(s1, s2, (a, b) => a + b === 0 ? 0 : 100 * (a - b) / (a + b)) }; },
  },
  {
    id: 'uo', name: 'Ultimate Oscillator', short: 'UO', cat: 'Momentum', range: [0, 100],
    inputs: [{ k: 'l1', label: 'Fast', t: 'int', d: 7 }, { k: 'l2', label: 'Middle', t: 'int', d: 14 }, { k: 'l3', label: 'Slow', t: 'int', d: 28 }],
    outputs: [{ k: 'v', label: 'UO', color: '#f44336', w: 1.5 }], levels: [70, 30],
    calc(D, p) {
      const { h, l, c } = D, n = c.length, bp = F(n), tr = F(n);
      for (let i = 1; i < n; i++) { const hi = Math.max(h[i], c[i - 1]), lo = Math.min(l[i], c[i - 1]); bp[i] = c[i] - lo; tr[i] = hi - lo; }
      const avg = (k) => zip(sum(bp, k), sum(tr, k), (a, b) => a / b);
      const a1 = avg(p.l1), a2 = avg(p.l2), a3 = avg(p.l3);
      return { v: map(a1, (x, i) => 100 * (4 * x + 2 * a2[i] + a3[i]) / 7) };
    },
  },
  {
    id: 'kst', name: 'Know Sure Thing', short: 'KST', cat: 'Momentum',
    inputs: [{ k: 'r1', label: 'ROC 1', t: 'int', d: 10 }, { k: 'r2', label: 'ROC 2', t: 'int', d: 15 }, { k: 'r3', label: 'ROC 3', t: 'int', d: 20 }, { k: 'r4', label: 'ROC 4', t: 'int', d: 30 },
      { k: 's1', label: 'SMA 1', t: 'int', d: 10 }, { k: 's2', label: 'SMA 2', t: 'int', d: 10 }, { k: 's3', label: 'SMA 3', t: 'int', d: 10 }, { k: 's4', label: 'SMA 4', t: 'int', d: 15 }, { k: 'sig', label: 'Signal', t: 'int', d: 9 }],
    outputs: [{ k: 'v', label: 'KST', color: '#009688', w: 1.5 }, { k: 'signal', label: 'Signal', color: '#f44336', w: 1 }], levels: [0],
    calc(D, p) {
      const roc = (n) => map(D.c, (v, i) => i < n ? NaN : 100 * (v - D.c[i - n]) / D.c[i - n]);
      const sr = (r, s) => sma(roc(r), s); const a = sr(p.r1, p.s1), b = sr(p.r2, p.s2), c = sr(p.r3, p.s3), d = sr(p.r4, p.s4);
      const v = map(a, (x, i) => x + 2 * b[i] + 3 * c[i] + 4 * d[i]); return { v, signal: sma(v, p.sig) };
    },
  },
  {
    id: 'coppock', name: 'Coppock Curve', short: 'Coppock', cat: 'Momentum',
    inputs: [{ k: 'wma', label: 'WMA length', t: 'int', d: 10 }, { k: 'longRoc', label: 'Long ROC', t: 'int', d: 14 }, { k: 'shortRoc', label: 'Short ROC', t: 'int', d: 11 }],
    outputs: [{ k: 'v', label: 'Coppock', color: '#2196f3', w: 1.5 }], levels: [0],
    calc(D, p) { const roc = (n) => map(D.c, (v, i) => i < n ? NaN : 100 * (v - D.c[i - n]) / D.c[i - n]); return { v: wma(zip(roc(p.longRoc), roc(p.shortRoc), (a, b) => a + b), p.wma) }; },
  },
  {
    id: 'dpo', name: 'Detrended Price Oscillator', short: 'DPO', cat: 'Momentum',
    inputs: [LEN(21), { k: 'centered', label: 'Centered', t: 'bool', d: false }],
    outputs: [{ k: 'v', label: 'DPO', color: '#43a047', w: 1.5 }], levels: [0],
    calc(D, p) {
      const bb = Math.floor(p.length / 2) + 1, m = sma(D.c, p.length);
      return p.centered ? { v: zip(shiftBack(D.c, bb), m, (a, b) => a - b), _shift: { v: -bb } } : { v: zip(D.c, shiftBack(m, bb), (a, b) => a - b) };
    },
  },
  {
    id: 'fisher', name: 'Fisher Transform', short: 'Fisher', cat: 'Momentum',
    inputs: [LEN(9)],
    outputs: [{ k: 'v', label: 'Fisher', color: '#2962ff', w: 1.5 }, { k: 'trigger', label: 'Trigger', color: '#ff6d00', w: 1 }], levels: [1.5, 0.75, 0, -0.75, -1.5],
    calc(D, p) {
      const x = source(D, 'hl2'), hh = highest(x, p.length), ll = lowest(x, p.length), n = x.length, v = F(n), t = F(n);
      let val = 0, fish = 0;
      for (let i = 0; i < n; i++) {
        if (!isNum(hh[i])) continue;
        const rng = hh[i] - ll[i], raw = 0.66 * ((rng === 0 ? 0.5 : (x[i] - ll[i]) / rng) - 0.5) + 0.67 * val;
        val = raw > 0.99 ? 0.999 : raw < -0.99 ? -0.999 : raw;
        const prev = fish; fish = 0.5 * Math.log((1 + val) / (1 - val)) + 0.5 * fish;
        v[i] = fish; t[i] = prev;
      }
      return { v, trigger: t };
    },
  },
  {
    id: 'rvi', name: 'Relative Vigor Index', short: 'RVGI', cat: 'Momentum',
    inputs: [LEN(10)],
    outputs: [{ k: 'v', label: 'RVGI', color: '#008080', w: 1.5 }, { k: 'signal', label: 'Signal', color: '#ff0000', w: 1 }], levels: [0],
    calc(D, p) { const a = sum(swma(zip(D.c, D.o, (x, y) => x - y)), p.length), b = sum(swma(zip(D.h, D.l, (x, y) => x - y)), p.length), v = zip(a, b, (x, y) => y === 0 ? 0 : x / y); return { v, signal: swma(v) }; },
  },
  {
    id: 'bbpower', name: 'Bull Bear Power', short: 'BBP', cat: 'Momentum',
    inputs: [LEN(13)], outputs: [{ k: 'v', label: 'BBP', color: '#26a69a', type: 'hist', scheme: 'sign' }], levels: [0],
    calc(D, p) { const e = ema(D.c, p.length); return { v: map(e, (m, i) => D.h[i] + D.l[i] - 2 * m) }; },
  },
  {
    id: 'crsi', name: 'Connors RSI', short: 'CRSI', cat: 'Momentum', range: [0, 100],
    inputs: [{ k: 'rsiLen', label: 'RSI length', t: 'int', d: 3 }, { k: 'udLen', label: 'Up/down length', t: 'int', d: 2 }, { k: 'rocLen', label: 'ROC length', t: 'int', d: 100 }],
    outputs: [{ k: 'v', label: 'CRSI', color: '#2962ff', w: 1.5 }], levels: [70, 50, 30],
    calc(D, p) {
      const c = D.c, n = c.length, ud = F(n); ud[0] = 0;
      for (let i = 1; i < n; i++) { const pr = ud[i - 1]; ud[i] = c[i] === c[i - 1] ? 0 : c[i] > c[i - 1] ? (pr <= 0 ? 1 : pr + 1) : (pr >= 0 ? -1 : pr - 1); }
      const r1 = rsi(c, p.rsiLen), r2 = rsi(ud, p.udLen), pr = percentRank(map(c, (v, i) => i < 1 ? NaN : 100 * (v - c[i - 1]) / c[i - 1]), p.rocLen);
      return { v: map(r1, (x, i) => (x + r2[i] + pr[i]) / 3) };
    },
  },
  {
    id: 'bop', name: 'Balance of Power', short: 'BOP', cat: 'Momentum',
    inputs: [], outputs: [{ k: 'v', label: 'BOP', color: '#f44336', w: 1.5 }], levels: [0],
    calc(D) { return { v: map(D.c, (c, i) => D.h[i] === D.l[i] ? 0 : (c - D.o[i]) / (D.h[i] - D.l[i])) }; },
  },

  // ---- volatility
  {
    id: 'atr', name: 'Average True Range', short: 'ATR', cat: 'Volatility',
    inputs: [LEN(14), { k: 'smooth', label: 'Smoothing', t: 'select', d: 'RMA', opts: ['RMA', 'SMA', 'EMA', 'WMA'] }],
    outputs: [{ k: 'v', label: 'ATR', color: '#b71c1c', w: 1.5 }],
    calc(D, p) { return { v: maOf(p.smooth, trueRange(D.h, D.l, D.c), p.length, D.v) }; },
  },
  {
    id: 'bbpct', name: 'Bollinger Bands %B', short: '%B', cat: 'Volatility',
    inputs: [LEN(20), SRC(), { k: 'mult', label: 'StdDev', t: 'float', d: 2, step: 0.1 }],
    outputs: [{ k: 'v', label: '%B', color: '#26a69a', w: 1.5 }], levels: [1, 0.5, 0],
    calc(D, p) { const x = source(D, p.source), b = sma(x, p.length), sd = stdev(x, p.length); return { v: map(x, (v, i) => sd[i] === 0 ? 0.5 : (v - (b[i] - p.mult * sd[i])) / (2 * p.mult * sd[i])) }; },
  },
  {
    id: 'bbw', name: 'Bollinger BandWidth', short: 'BBW', cat: 'Volatility',
    inputs: [LEN(20), SRC(), { k: 'mult', label: 'StdDev', t: 'float', d: 2, step: 0.1 }],
    outputs: [{ k: 'v', label: 'BBW', color: '#2962ff', w: 1.5 }],
    calc(D, p) { const x = source(D, p.source), b = sma(x, p.length), sd = stdev(x, p.length); return { v: zip(b, sd, (m, s) => 100 * 2 * p.mult * s / m) }; },
  },
  {
    id: 'stdev', name: 'Standard Deviation', short: 'StdDev', cat: 'Volatility',
    inputs: [LEN(20), SRC()], outputs: [{ k: 'v', label: 'StdDev', color: '#2196f3', w: 1.5 }],
    calc(D, p) { return { v: stdev(source(D, p.source), p.length) }; },
  },
  {
    id: 'hv', name: 'Historical Volatility', short: 'HV', cat: 'Volatility',
    inputs: [LEN(10)], outputs: [{ k: 'v', label: 'HV', color: '#2196f3', w: 1.5 }],
    calc(D, p) { const lr = map(D.c, (c, i) => i ? Math.log(c / D.c[i - 1]) : NaN); const per = D.weekly ? 7 : 1; return { v: map(stdev(lr, p.length), (s) => 100 * s * Math.sqrt(365 / per)) }; },
  },
  {
    id: 'chop', name: 'Choppiness Index', short: 'CHOP', cat: 'Volatility', range: [0, 100],
    inputs: [LEN(14)], outputs: [{ k: 'v', label: 'CHOP', color: '#2962ff', w: 1.5 }], levels: [61.8, 50, 38.2],
    calc(D, p) { const n = p.length, s = sum(trueRange(D.h, D.l, D.c), n), hh = highest(D.h, n), ll = lowest(D.l, n); return { v: map(s, (x, i) => 100 * Math.log10(x / (hh[i] - ll[i])) / Math.log10(n)) }; },
  },
  {
    id: 'mass', name: 'Mass Index', short: 'MI', cat: 'Volatility',
    inputs: [LEN(10)], outputs: [{ k: 'v', label: 'MI', color: '#2196f3', w: 1.5 }],
    calc(D, p) { const span = zip(D.h, D.l, (a, b) => a - b), e1 = ema(span, 9); return { v: sum(zip(e1, ema(e1, 9), (a, b) => a / b), p.length) }; },
  },
  {
    id: 'vortex', name: 'Vortex Indicator', short: 'VI', cat: 'Trend',
    inputs: [LEN(14)],
    outputs: [{ k: 'plus', label: 'VI+', color: '#2962ff', w: 1.5 }, { k: 'minus', label: 'VI−', color: '#e91e63', w: 1.5 }], levels: [1],
    calc(D, p) {
      const n = D.c.length, vp = F(n), vm = F(n);
      for (let i = 1; i < n; i++) { vp[i] = Math.abs(D.h[i] - D.l[i - 1]); vm[i] = Math.abs(D.l[i] - D.h[i - 1]); }
      const tr = sum(trueRange(D.h, D.l, D.c), p.length);
      return { plus: zip(sum(vp, p.length), tr, (a, b) => a / b), minus: zip(sum(vm, p.length), tr, (a, b) => a / b) };
    },
  },

  // ---- volume
  {
    id: 'obv', name: 'On Balance Volume', short: 'OBV', cat: 'Volume',
    inputs: [], outputs: [{ k: 'v', label: 'OBV', color: '#2196f3', w: 1.5, fmt: 'volume' }],
    calc(D) { const o = F(D.c.length); o[0] = 0; for (let i = 1; i < D.c.length; i++) o[i] = o[i - 1] + Math.sign(D.c[i] - D.c[i - 1]) * D.v[i]; return { v: o }; },
  },
  // order flow: real aggressor volume where the feed has it (Binance taker-buy volume, classified tape prints)
  {
    id: 'delta', name: 'Volume Delta (buy − sell aggressor)', short: 'Delta', cat: 'Volume',
    inputs: [{ k: 'estimate', label: 'Estimate from candle shape where the trade side is unknown', t: 'bool', d: false }],
    outputs: [{ k: 'v', label: 'Delta', color: '#26a69a', type: 'hist', scheme: 'sign', fmt: 'volume' }],
    levels: [0],
    calc(D, p) { return { v: barDelta(D, p.estimate) }; },
  },
  {
    id: 'cvd', name: 'Cumulative Volume Delta', short: 'CVD', cat: 'Volume',
    inputs: [{ k: 'reset', label: 'Reset', t: 'select', d: 'none', opts: ['none', 'day', 'week'] }, { k: 'estimate', label: 'Estimate from candle shape where the trade side is unknown', t: 'bool', d: false }],
    outputs: [{ k: 'v', label: 'CVD', color: '#00bcd4', w: 1.5, fmt: 'volume' }],
    calc(D, p) {
      const d = barDelta(D, p.estimate), o = F(d.length); let s = 0, key = null;
      for (let i = 0; i < d.length; i++) {
        const k = p.reset === 'day' ? Math.floor(D.t[i] / 86400) : p.reset === 'week' ? Math.floor((D.t[i] / 86400 + 3) / 7) : 0;
        if (k !== key) { key = k; s = 0; }
        if (isNum(d[i])) { s += d[i]; o[i] = s; }
      }
      return { v: o };
    },
  },
  {
    id: 'adl', name: 'Accumulation/Distribution', short: 'A/D', cat: 'Volume',
    inputs: [], outputs: [{ k: 'v', label: 'A/D', color: '#999915', w: 1.5, fmt: 'volume' }],
    calc(D) { return { v: cum(mfv(D)) }; },
  },
  {
    id: 'cmf', name: 'Chaikin Money Flow', short: 'CMF', cat: 'Volume',
    inputs: [LEN(20)], outputs: [{ k: 'v', label: 'CMF', color: '#43a047', w: 1.5 }], levels: [0],
    calc(D, p) { return { v: zip(sum(mfv(D), p.length), sum(D.v, p.length), (a, b) => b === 0 ? 0 : a / b) }; },
  },
  {
    id: 'chaikinosc', name: 'Chaikin Oscillator', short: 'ChaikinOsc', cat: 'Volume',
    inputs: [{ k: 'fast', label: 'Fast', t: 'int', d: 3 }, { k: 'slow', label: 'Slow', t: 'int', d: 10 }],
    outputs: [{ k: 'v', label: 'Chaikin Osc', color: '#ec407a', w: 1.5, fmt: 'volume' }], levels: [0],
    calc(D, p) { const ad = cum(mfv(D)); return { v: zip(ema(ad, p.fast), ema(ad, p.slow), (a, b) => a - b) }; },
  },
  {
    id: 'mfi', name: 'Money Flow Index', short: 'MFI', cat: 'Volume', range: [0, 100],
    inputs: [LEN(14)], outputs: [{ k: 'v', label: 'MFI', color: '#7e57c2', w: 1.5 }], levels: [80, 50, 20],
    calc(D, p) {
      const x = source(D, 'hlc3'), n = x.length, up = F(n), dn = F(n);
      for (let i = 1; i < n; i++) { const ch = x[i] - x[i - 1]; up[i] = ch <= 0 ? 0 : x[i] * D.v[i]; dn[i] = ch >= 0 ? 0 : x[i] * D.v[i]; }
      return { v: zip(sum(up, p.length), sum(dn, p.length), (u, d) => d === 0 ? 100 : 100 - 100 / (1 + u / d)) };
    },
  },
  {
    id: 'efi', name: 'Elder Force Index', short: 'EFI', cat: 'Volume',
    inputs: [LEN(13)], outputs: [{ k: 'v', label: 'EFI', color: '#f44336', w: 1.5, fmt: 'volume' }], levels: [0],
    calc(D, p) { return { v: ema(zip(change(D.c), D.v, (a, b) => a * b), p.length) }; },
  },
  {
    id: 'pvt', name: 'Price Volume Trend', short: 'PVT', cat: 'Volume',
    inputs: [], outputs: [{ k: 'v', label: 'PVT', color: '#2962ff', w: 1.5, fmt: 'volume' }],
    calc(D) { return { v: cum(map(D.c, (c, i) => i ? (c - D.c[i - 1]) / D.c[i - 1] * D.v[i] : NaN)) }; },
  },
  {
    id: 'eom', name: 'Ease of Movement', short: 'EOM', cat: 'Volume',
    inputs: [LEN(14), { k: 'div', label: 'Divisor', t: 'int', d: 10000 }], outputs: [{ k: 'v', label: 'EOM', color: '#43a047', w: 1.5 }], levels: [0],
    calc(D, p) { const hl2 = source(D, 'hl2'); return { v: sma(map(hl2, (x, i) => i && D.v[i] ? p.div * (x - hl2[i - 1]) * (D.h[i] - D.l[i]) / D.v[i] : NaN), p.length) }; },
  },
  {
    id: 'volosc', name: 'Volume Oscillator', short: 'VolOsc', cat: 'Volume',
    inputs: [{ k: 'fast', label: 'Short', t: 'int', d: 5 }, { k: 'slow', label: 'Long', t: 'int', d: 10 }],
    outputs: [{ k: 'v', label: 'VolOsc', color: '#2962ff', w: 1.5 }], levels: [0],
    calc(D, p) { const s = ema(D.v, p.slow); return { v: zip(ema(D.v, p.fast), s, (a, b) => b === 0 ? 0 : 100 * (a - b) / b) }; },
  },

  // ---- added in v0.2
  {
    id: 'pivots', name: 'Pivot Points Standard', short: 'Pivots', overlay: true, cat: 'Bands & channels', noScale: true,
    inputs: [{ k: 'kind', label: 'Type', t: 'select', d: 'Traditional', opts: ['Traditional', 'Fibonacci', 'Woodie', 'Classic', 'Camarilla'] },
      { k: 'tf', label: 'Pivots timeframe', t: 'select', d: 'Auto', opts: ['Auto', 'Day', 'Week', 'Month', 'Year'] }],
    outputs: [{ k: 'r3', label: 'R3', color: '#f23645', w: 1, step: true }, { k: 'r2', label: 'R2', color: '#f23645', w: 1, step: true }, { k: 'r1', label: 'R1', color: '#f23645', w: 1, step: true },
      { k: 'p', label: 'P', color: '#ff9800', w: 1.5, step: true }, { k: 's1', label: 'S1', color: '#089981', w: 1, step: true }, { k: 's2', label: 'S2', color: '#089981', w: 1, step: true }, { k: 's3', label: 'S3', color: '#089981', w: 1, step: true }],
    calc(D, p) {
      const n = D.c.length, sec = D.sec || 86400, out = { r3: F(n), r2: F(n), r1: F(n), p: F(n), s1: F(n), s2: F(n), s3: F(n) };
      const tf = p.tf !== 'Auto' ? p.tf : sec < 86400 ? 'Day' : sec < 604800 ? 'Week' : sec < 2592000 ? 'Month' : 'Year';
      const key = (t) => { const d = new Date(t * 1000); return tf === 'Day' ? Math.floor(t / 86400) : tf === 'Week' ? Math.floor((t / 86400 + 3) / 7) : tf === 'Month' ? d.getUTCFullYear() * 12 + d.getUTCMonth() : d.getUTCFullYear(); };
      let cur = null, H = -Infinity, Lo = Infinity, C = NaN, lv = null;
      for (let i = 0; i < n; i++) {
        const k = key(D.t[i]);
        if (k !== cur) { if (cur !== null) lv = pivotLevels(p.kind, H, Lo, C); cur = k; H = -Infinity; Lo = Infinity; }
        if (D.h[i] > H) H = D.h[i]; if (D.l[i] < Lo) Lo = D.l[i]; C = D.c[i];
        if (lv) for (const kk in out) out[kk][i] = lv[kk];
      }
      return out;
    },
  },
  {
    id: 'zigzag', name: 'ZigZag', short: 'ZigZag', overlay: true, cat: 'Trend',
    inputs: [{ k: 'dev', label: 'Price deviation %', t: 'float', d: 5, step: 0.5 }],
    outputs: [{ k: 'v', label: 'ZigZag', color: '#2962ff', w: 2, sparse: true }],
    calc(D, p) {
      const { h, l } = D, n = h.length, o = F(n), dev = p.dev / 100;
      if (!n) return { v: o };
      let dir = 0, extI = 0, hiP = h[0], hiI = 0, loP = l[0], loI = 0, extP = NaN;
      for (let i = 1; i < n; i++) {
        if (dir === 0) {
          if (h[i] > hiP) { hiP = h[i]; hiI = i; } if (l[i] < loP) { loP = l[i]; loI = i; }
          if (hiP >= loP * (1 + dev)) { if (loI < hiI) { o[loI] = loP; dir = 1; extP = hiP; extI = hiI; } else { o[hiI] = hiP; dir = -1; extP = loP; extI = loI; } }
          continue;
        }
        if (dir === 1) {
          if (h[i] > extP) { extP = h[i]; extI = i; }
          else if (l[i] <= extP * (1 - dev)) { o[extI] = extP; dir = -1; extP = l[i]; extI = i; }
        } else {
          if (l[i] < extP) { extP = l[i]; extI = i; }
          else if (h[i] >= extP * (1 + dev)) { o[extI] = extP; dir = 1; extP = h[i]; extI = i; }
        }
      }
      if (dir !== 0) o[extI] = extP; // live leg to the latest extreme (not yet confirmed)
      return { v: o };
    },
  },
  {
    id: 'chandelier', name: 'Chandelier Exit', short: 'CE', overlay: true, cat: 'Trend',
    inputs: [LEN(22, 'ATR period'), { k: 'mult', label: 'ATR multiplier', t: 'float', d: 3, step: 0.1 }, { k: 'useClose', label: 'Use close for extremes', t: 'bool', d: true }],
    outputs: [{ k: 'long', label: 'Long stop', color: '#089981', w: 1.5 }, { k: 'short', label: 'Short stop', color: '#f23645', w: 1.5 }],
    calc(D, p) {
      const n = D.c.length, a = atr(D.h, D.l, D.c, p.length), hi = highest(p.useClose ? D.c : D.h, p.length), lo = lowest(p.useClose ? D.c : D.l, p.length);
      const L = F(n), S = F(n); let pl = NaN, ps = NaN, dir = 1;
      for (let i = 0; i < n; i++) {
        if (!isNum(a[i]) || !isNum(hi[i])) continue;
        let ls = hi[i] - p.mult * a[i], ss = lo[i] + p.mult * a[i];
        const lsp = isNum(pl) ? pl : ls, ssp = isNum(ps) ? ps : ss;
        if (i > 0 && D.c[i - 1] > lsp) ls = Math.max(ls, lsp);
        if (i > 0 && D.c[i - 1] < ssp) ss = Math.min(ss, ssp);
        dir = D.c[i] > ssp ? 1 : D.c[i] < lsp ? -1 : dir;
        if (dir === 1) L[i] = ls; else S[i] = ss;
        pl = ls; ps = ss;
      }
      return { long: L, short: S };
    },
  },
  {
    id: 'lrc', name: 'Linear Regression Channel', short: 'LinReg', overlay: true, cat: 'Bands & channels',
    inputs: [LEN(100, 'Count'), SRC(), { k: 'mult', label: 'Deviation', t: 'float', d: 2, step: 0.1 }],
    outputs: [{ k: 'mid', label: 'Middle', color: '#ff9800', w: 1.5 }, { k: 'upper', label: 'Upper', color: '#2962ff', w: 1 }, { k: 'lower', label: 'Lower', color: '#2962ff', w: 1 }],
    fills: [{ a: 'upper', b: 'lower', color: 'rgba(41,98,255,0.07)' }],
    calc(D, p) {
      const x = source(D, p.source), n = x.length, N = Math.min(p.length, n), mid = F(n), up = F(n), lo = F(n);
      if (N < 2) return { mid, upper: up, lower: lo };
      let sx = 0, sy = 0, sxy = 0, sxx = 0; for (let j = 0; j < N; j++) { const v = x[n - N + j]; sx += j; sy += v; sxy += j * v; sxx += j * j; }
      const slope = (N * sxy - sx * sy) / (N * sxx - sx * sx), b0 = (sy - slope * sx) / N;
      let ss = 0; for (let j = 0; j < N; j++) { const r = x[n - N + j] - (b0 + slope * j); ss += r * r; }
      const sd = Math.sqrt(ss / N);
      for (let j = 0; j < N; j++) { const m = b0 + slope * j; mid[n - N + j] = m; up[n - N + j] = m + p.mult * sd; lo[n - N + j] = m - p.mult * sd; }
      return { mid, upper: up, lower: lo };
    },
  },
  {
    id: 'ribbon', name: 'Moving Average Ribbon', short: 'MA Ribbon', overlay: true, cat: 'Moving averages',
    inputs: [{ k: 'type', label: 'MA type', t: 'select', d: 'EMA', opts: MA_TYPES }, SRC(), { k: 'l1', label: 'MA 1', t: 'int', d: 20 }, { k: 'l2', label: 'MA 2', t: 'int', d: 50 }, { k: 'l3', label: 'MA 3', t: 'int', d: 100 }, { k: 'l4', label: 'MA 4', t: 'int', d: 200 }],
    outputs: [{ k: 'a', label: 'MA 1', color: '#f6c309', w: 1 }, { k: 'b', label: 'MA 2', color: '#fb9800', w: 1 }, { k: 'c', label: 'MA 3', color: '#fb6500', w: 1 }, { k: 'd', label: 'MA 4', color: '#f60c0c', w: 1 }],
    calc(D, p) { const x = source(D, p.source); return { a: maOf(p.type, x, p.l1, D.v), b: maOf(p.type, x, p.l2, D.v), c: maOf(p.type, x, p.l3, D.v), d: maOf(p.type, x, p.l4, D.v) }; },
  },
  {
    id: 'macross', name: 'MA Cross', short: 'MA Cross', overlay: true, cat: 'Moving averages',
    inputs: [{ k: 'fast', label: 'Fast length', t: 'int', d: 9 }, { k: 'slow', label: 'Slow length', t: 'int', d: 21 }, { k: 'type', label: 'MA type', t: 'select', d: 'SMA', opts: MA_TYPES }, SRC()],
    outputs: [{ k: 'fast', label: 'Fast', color: '#43a047', w: 1.5 }, { k: 'slow', label: 'Slow', color: '#f23645', w: 1.5 }, { k: 'cross', label: 'Cross', color: '#2962ff', w: 1, type: 'dots' }],
    calc(D, p) {
      const x = source(D, p.source), f = maOf(p.type, x, p.fast, D.v), s = maOf(p.type, x, p.slow, D.v), c = F(x.length);
      for (let i = 1; i < x.length; i++) if (isNum(f[i - 1]) && isNum(s[i - 1]) && f[i] !== s[i] && Math.sign(f[i] - s[i]) !== Math.sign(f[i - 1] - s[i - 1])) c[i] = (f[i] + s[i]) / 2;
      return { fast: f, slow: s, cross: c };
    },
  },
  {
    id: 'fractals', name: 'Williams Fractals', short: 'Fractals', overlay: true, cat: 'Trend',
    inputs: [{ k: 'n', label: 'Periods', t: 'int', d: 2 }],
    outputs: [{ k: 'up', label: 'Up fractal', color: '#089981', w: 1, type: 'dots' }, { k: 'down', label: 'Down fractal', color: '#f23645', w: 1, type: 'dots' }],
    calc(D, p) {
      const { h, l } = D, n = h.length, k = p.n, up = F(n), dn = F(n);
      for (let i = k; i < n - k; i++) {
        let isUp = true, isDn = true;
        for (let j = 1; j <= k; j++) { if (!(h[i] > h[i - j] && h[i] > h[i + j])) isUp = false; if (!(l[i] < l[i - j] && l[i] < l[i + j])) isDn = false; }
        if (isUp) up[i] = h[i]; if (isDn) dn[i] = l[i];
      }
      return { up, down: dn };
    },
  },
  {
    id: 'vpvr', name: 'Volume Profile (visible range)', short: 'VPVR', overlay: true, cat: 'Volume', special: 'vpvr',
    inputs: [{ k: 'rows', label: 'Rows', t: 'int', d: 24, min: 5, max: 200 }, { k: 'va', label: 'Value area %', t: 'int', d: 70, min: 10, max: 100 }, { k: 'width', label: 'Width % of chart', t: 'int', d: 30, min: 5, max: 90 }],
    outputs: [],
    calc() { return {}; },
  },
  {
    id: 'squeeze', name: 'Squeeze Momentum', short: 'SQZMOM', cat: 'Volatility',
    inputs: [{ k: 'bbLen', label: 'BB length', t: 'int', d: 20 }, { k: 'bbMult', label: 'BB mult', t: 'float', d: 2, step: 0.1 }, { k: 'kcLen', label: 'KC length', t: 'int', d: 20 }, { k: 'kcMult', label: 'KC mult', t: 'float', d: 1.5, step: 0.1 }],
    outputs: [{ k: 'v', label: 'Momentum', color: '#089981', type: 'hist', scheme: 'macd' }, { k: 'on', label: 'Squeeze on', color: '#f23645', w: 1, type: 'dots' }, { k: 'off', label: 'Squeeze off', color: '#787b86', w: 1, type: 'dots' }],
    levels: [0],
    calc(D, p) {
      const { h, l, c } = D, n = c.length, bm = sma(c, p.bbLen), sd = stdev(c, p.bbLen), km = sma(c, p.kcLen), rng = sma(trueRange(h, l, c), p.kcLen);
      const hh = highest(h, p.kcLen), ll = lowest(l, p.kcLen), base = map(c, (v, i) => v - ((hh[i] + ll[i]) / 2 + km[i]) / 2);
      const val = linreg(base, p.kcLen, 0), on = F(n), off = F(n);
      for (let i = 0; i < n; i++) {
        if (!isNum(sd[i]) || !isNum(rng[i])) continue;
        const sqz = bm[i] - p.bbMult * sd[i] > km[i] - p.kcMult * rng[i] && bm[i] + p.bbMult * sd[i] < km[i] + p.kcMult * rng[i];
        if (sqz) on[i] = 0; else off[i] = 0;
      }
      return { v: val, on, off };
    },
  },
  {
    id: 'stc', name: 'Schaff Trend Cycle', short: 'STC', cat: 'Momentum', range: [0, 100],
    inputs: [{ k: 'fast', label: 'Fast length', t: 'int', d: 23 }, { k: 'slow', label: 'Slow length', t: 'int', d: 50 }, { k: 'cycle', label: 'Cycle length', t: 'int', d: 10 }, { k: 'factor', label: 'Factor', t: 'float', d: 0.5, step: 0.05 }],
    outputs: [{ k: 'v', label: 'STC', color: '#2962ff', w: 1.5 }], levels: [75, 25],
    calc(D, p) {
      const m = zip(ema(D.c, p.fast), ema(D.c, p.slow), (a, b) => a - b), n = m.length;
      const stoch = (x) => { const hh = highest(x, p.cycle), ll = lowest(x, p.cycle); return map(x, (v, i) => !isNum(hh[i]) || !(hh[i] - ll[i] > 0) ? NaN : 100 * (v - ll[i]) / (hh[i] - ll[i])); };
      const smooth = (x) => { const o = F(n); let prev = NaN; for (let i = 0; i < n; i++) { const v = x[i]; if (isNum(v)) prev = isNum(prev) ? prev + p.factor * (v - prev) : v; o[i] = prev; } return o; };
      return { v: smooth(stoch(smooth(stoch(m)))) };
    },
  },
  {
    id: 'smi', name: 'Stochastic Momentum Index', short: 'SMI', cat: 'Momentum',
    inputs: [{ k: 'k', label: '%K length', t: 'int', d: 10 }, { k: 'd', label: '%D length', t: 'int', d: 3 }, { k: 'e', label: 'EMA length', t: 'int', d: 3 }],
    outputs: [{ k: 'v', label: 'SMI', color: '#2962ff', w: 1.5 }, { k: 'signal', label: 'SMI EMA', color: '#ff6d00', w: 1 }], levels: [40, 0, -40],
    calc(D, p) {
      const hh = highest(D.h, p.k), ll = lowest(D.l, p.k), ee = (x) => ema(ema(x, p.d), p.d);
      const v = zip(ee(map(D.c, (c, i) => c - (hh[i] + ll[i]) / 2)), ee(zip(hh, ll, (a, b) => a - b)), (a, b) => b === 0 ? 0 : 200 * a / b);
      return { v, signal: ema(v, p.e) };
    },
  },
  {
    id: 'klinger', name: 'Klinger Oscillator', short: 'KVO', cat: 'Volume',
    inputs: [{ k: 'fast', label: 'Fast', t: 'int', d: 34 }, { k: 'slow', label: 'Slow', t: 'int', d: 55 }, { k: 'sig', label: 'Signal', t: 'int', d: 13 }],
    outputs: [{ k: 'v', label: 'KVO', color: '#2962ff', w: 1.5, fmt: 'volume' }, { k: 'signal', label: 'Signal', color: '#43a047', w: 1, fmt: 'volume' }], levels: [0],
    calc(D, p) { const x = source(D, 'hlc3'), sv = map(x, (v, i) => i === 0 ? NaN : v - x[i - 1] >= 0 ? D.v[i] : -D.v[i]); const k = zip(ema(sv, p.fast), ema(sv, p.slow), (a, b) => a - b); return { v: k, signal: ema(k, p.sig) }; },
  },
  {
    id: 'ulcer', name: 'Ulcer Index', short: 'Ulcer', cat: 'Volatility',
    inputs: [LEN(14), SRC()], outputs: [{ k: 'v', label: 'Ulcer', color: '#2962ff', w: 1.5 }],
    calc(D, p) { const x = source(D, p.source), hh = highest(x, p.length); return { v: map(sum(map(x, (v, i) => (100 * (v - hh[i]) / hh[i]) ** 2), p.length), (s) => Math.sqrt(s / p.length)) }; },
  },
  {
    id: 'rvol', name: 'Relative Volume', short: 'RVOL', cat: 'Volume',
    inputs: [LEN(20)], outputs: [{ k: 'v', label: 'RVOL', color: '#2962ff', type: 'hist', scheme: 'rvol' }], levels: [1, 2],
    calc(D, p) { const m = sma(D.v, p.length); return { v: zip(D.v, shiftBack(m, 1), (a, b) => b > 0 ? a / b : NaN) }; },
  },
];

function pivotLevels(kind, H, L, C) {
  const R = H - L; let P = (H + L + C) / 3;
  switch (kind) {
    case 'Fibonacci': return { p: P, r1: P + 0.382 * R, r2: P + 0.618 * R, r3: P + R, s1: P - 0.382 * R, s2: P - 0.618 * R, s3: P - R };
    case 'Woodie': P = (H + L + 2 * C) / 4; return { p: P, r1: 2 * P - L, r2: P + R, r3: H + 2 * (P - L), s1: 2 * P - H, s2: P - R, s3: L - 2 * (H - P) };
    case 'Classic': return { p: P, r1: 2 * P - L, r2: P + R, r3: P + 2 * R, s1: 2 * P - H, s2: P - R, s3: P - 2 * R };
    case 'Camarilla': return { p: P, r1: C + 1.1 * R / 12, r2: C + 1.1 * R / 6, r3: C + 1.1 * R / 4, s1: C - 1.1 * R / 12, s2: C - 1.1 * R / 6, s3: C - 1.1 * R / 4 };
    default: return { p: P, r1: 2 * P - L, r2: P + R, r3: H + 2 * (P - L), s1: 2 * P - H, s2: P - R, s3: L - 2 * (H - P) };
  }
}

function mfv(D) {
  return map(D.c, (c, i) => {
    const h = D.h[i], l = D.l[i];
    return (c === h && c === l) || h === l ? 0 : ((2 * c - l - h) / (h - l)) * D.v[i];
  });
}

/** per-bar delta: 2·buy − volume when the aggressor split is known; otherwise NaN, or a close-location estimate if asked */
export function barDelta(D, estimate = false) {
  const n = D.c.length, o = F(n), B = D.b;
  for (let i = 0; i < n; i++) {
    const b = B ? B[i] : NaN;
    if (isNum(b)) o[i] = 2 * b - D.v[i];
    else if (estimate) { const r = D.h[i] - D.l[i]; o[i] = r > 0 ? D.v[i] * (2 * (D.c[i] - D.l[i]) / r - 1) : 0; }
  }
  return o;
}

export const BY_ID = Object.fromEntries(INDICATORS.map((d) => [d.id, d]));

export function defaults(id) {
  const def = BY_ID[id]; const p = {};
  for (const i of def.inputs) p[i.k] = i.d;
  return p;
}

/** Run one indicator. d = {t,o,h,l,c,v: Float64Array, weekly: bool}. Returns {outputs:{k:Float64Array}, shift:{k:int}} */
export function run(id, d, params) {
  const def = BY_ID[id]; if (!def) throw new Error('Unknown indicator ' + id);
  const p = Object.assign(defaults(id), params);
  for (const i of def.inputs) if (i.t === 'int') p[i.k] = Math.max(i.min ?? 1, Math.round(+p[i.k] || 0)); else if (i.t === 'float') p[i.k] = +p[i.k];
  const r = def.calc(d, p); const shift = r._shift || {}; delete r._shift;
  for (const k in shift) if (!shift[k]) delete shift[k];
  return { outputs: r, shift };
}
