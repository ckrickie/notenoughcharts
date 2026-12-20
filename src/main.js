// NotEnoughCharts — app shell. Incremental chart updates, worker-computed studies,
// stale-while-revalidate data, drawings, persistent layout.
import { INDICATORS, BY_ID, defaults, run } from './indicators.js';
import { PROVIDERS, INTERVALS, ivSec, loadSeries, saveSeries, NetworkBlocked, lastFromCache, SERVER, api, dexClient, binanceMemes, usdToEur, usdEurSync, ownerKey } from './data.js';
import { BarBuilder, bucket } from './bars.js';
import { createTrade } from './trade.js';
import { createBook } from './book.js';
import { createOrderflow } from './orderflow.js';
import { Drawings, TOOLS } from './drawings.js';
import WORKER_SRC from 'virtual:worker';

performance.mark('nec:start');
const LC = window.LightweightCharts;
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v; else if (k === 'html') el.innerHTML = v;
    else if (v !== false && v != null) el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : document.createTextNode(c));
  return el;
}

// ------------------------------------------------------------------ persistence
const store = {
  get(k, d) { try { const v = localStorage.getItem('nec_' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem('nec_' + k, JSON.stringify(v)); } catch (e) {} },
};
let uidSeq = Date.now() % 1e6;
const newUid = () => 's' + (uidSeq++).toString(36);
const study = (id, params = {}) => ({ uid: newUid(), id, params: Object.assign(defaults(id), params), styles: {}, hidden: false });
const DEFAULT_SETTINGS = {
  theme: 'dark', up: '#089981', down: '#f23645', grid: true, magnet: false, tz: 'exchange', priceLine: true, rightOffset: 6, scale: 'normal', legendValues: true,
};
const DEFAULT_LAYOUT = () => ({
  ...(SERVER ? { src: 'nec', sym: 'SIM:FAST', iv: '1m' } : { src: 'demo', sym: 'AAPL', iv: '1d' }),
  type: 'candles',
  studies: [study('vol'), study('ema', { length: 20 }), { ...study('ema', { length: 50 }), styles: { v: { color: '#5b8def' } } }, study('rsi')],
  watch: SERVER
    ? ['SIM:FAST', 'SIM:CRASH', 'SIM:MEME', 'BINANCE:BTCUSDT', 'BINANCE:ETHUSDT', 'STOOQ:AMD.US', 'STOOQ:BABA.US', 'STOOQ:ACMR.US', 'STOOQ:TCEHY.US', 'STOOQ:VOW3.DE', 'STOOQ:4751.JP'].map((sym) => ({ src: 'nec', sym }))
    : [{ src: 'demo', sym: 'AAPL' }, { src: 'sim', sym: 'SIM:FAST' }, { src: 'sim', sym: 'SIM:CRASH' }, { src: 'bn', sym: 'BTCUSDT' }, { src: 'bn', sym: 'ETHUSDT' }, { src: 'td', sym: 'AAPL' }, { src: 'td', sym: 'AMD' }],
  settings: { ...DEFAULT_SETTINGS },
});
let L = store.get(SERVER ? 'layout_srv' : 'layout', null) || DEFAULT_LAYOUT();
L.settings = Object.assign({ ...DEFAULT_SETTINGS }, L.settings);
L.studies = (L.studies || []).filter((s) => BY_ID[s.id]);
const saveLayout = () => store.set(SERVER ? 'layout_srv' : 'layout', L);

// ------------------------------------------------------------------ compute engine (worker + sync fallback)
const engine = {
  w: null, ver: 0, seq: 0, gen: 0, pending: new Map(), data: null,
  init() {
    try {
      const url = URL.createObjectURL(new Blob([WORKER_SRC], { type: 'text/javascript' }));
      this.w = new Worker(url);
      this.w.onmessage = (e) => { const p = this.pending.get(e.data.seq); if (p) { this.pending.delete(e.data.seq); clearTimeout(p.timer); p.resolve(p.gen === this.gen ? e.data.results : null); } };
      this.w.onerror = () => this.fail();
    } catch (e) { this.w = null; }
  },
  fail() { this.w = null; for (const [, p] of this.pending) { clearTimeout(p.timer); p.resolve(this.sync(p.jobs)); } this.pending.clear(); },
  setData(d) { this.ver++; this.data = d; if (this.w) this.w.postMessage({ type: 'set', ver: this.ver, data: d }); },
  sync(jobs) { return jobs.map((j) => { try { const r = run(j.id, this.data, j.params); return { uid: j.uid, ...r }; } catch (e) { return { uid: j.uid, error: e.message }; } }); },
  calc(jobs) {
    if (!jobs.length) return Promise.resolve([]);
    if (!this.w) return Promise.resolve(this.sync(jobs));
    const seq = ++this.seq;
    return new Promise((resolve) => {
      const timer = setTimeout(() => { if (this.pending.has(seq)) { this.pending.delete(seq); resolve(this.sync(jobs)); } }, 2000);
      this.pending.set(seq, { resolve, timer, jobs, gen: this.gen });
      this.w.postMessage({ type: 'calc', ver: this.ver, seq, jobs });
    });
  },
};

// ------------------------------------------------------------------ app state
const S = {
  bars: [], meta: {}, idx: new Map(), step: 3600, results: new Map(), views: new Map(),
  stopStream: null, loadToken: 0, loadingMore: false, noMore: false, tool: 'cursor', draft: null,
  hoverIdx: null, perf: {}, blocked: false,
};
let chart, mainSeries, drawings, trade = null, book = null, orderflow = null;

// ------------------------------------------------------------------ theme & formatting
const THEMES = {
  dark: { bg: '#131722', text: '#b2b5be', grid: '#1e222d', border: '#2a2e39', cross: '#758696' },
  light: { bg: '#ffffff', text: '#131722', grid: '#f0f3fa', border: '#e0e3eb', cross: '#9598a1' },
};
const theme = () => THEMES[L.settings.theme] || THEMES.dark;
let precision = 2;
const fmt = (x, d = precision) => (x == null || !isFinite(x)) ? '—' : x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtVol = (v) => { if (v == null || !isFinite(v)) return '—'; const a = Math.abs(v), s = v < 0 ? '-' : ''; return s + (a >= 1e9 ? (a / 1e9).toFixed(2) + 'B' : a >= 1e6 ? (a / 1e6).toFixed(2) + 'M' : a >= 1e3 ? (a / 1e3).toFixed(2) + 'K' : a.toFixed(a < 10 ? 2 : 0)); };
const fmtNum = (x) => { if (x == null || !isFinite(x)) return '—'; const a = Math.abs(x); return a >= 1e5 ? fmtVol(x) : x.toFixed(a >= 100 ? 2 : a >= 1 ? 3 : 4); };
function precisionFor(p) { const a = Math.abs(p); return a >= 1000 ? 2 : a >= 1 ? 2 : a >= 0.1 ? 4 : a >= 0.001 ? 6 : 8; }
const tzShift = () => (L.settings.tz === 'local' && (L.src === 'bn')) ? -new Date().getTimezoneOffset() * 60 : 0;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n) => String(n).padStart(2, '0');
function fmtTime(t, withTime) {
  const d = new Date((t + tzShift()) * 1000);
  const s = `${pad(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(2)}`;
  return withTime ? s + ` ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}` : s;
}
const intraday = () => S.step < 86400;

// ------------------------------------------------------------------ chart
function chartOptions() {
  const T = theme(), st = L.settings;
  return {
    autoSize: true,
    layout: { background: { type: 'solid', color: T.bg }, textColor: T.text, fontSize: 11, fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
      panes: { separatorColor: T.border, separatorHoverColor: 'rgba(120,123,134,.25)', enableResize: true }, attributionLogo: true },
    grid: { vertLines: { color: T.grid, visible: st.grid }, horzLines: { color: T.grid, visible: st.grid } },
    rightPriceScale: { borderColor: T.border, mode: { normal: 0, log: 1, percent: 2, indexed: 3 }[st.scale] ?? 0 },
    timeScale: { borderColor: T.border, timeVisible: intraday(), secondsVisible: false, rightOffset: st.rightOffset, minBarSpacing: 0.5,
      tickMarkFormatter: (t, type) => { const d = new Date((t + tzShift()) * 1000); return type === 0 ? String(d.getUTCFullYear()) : type === 1 ? MONTHS[d.getUTCMonth()] : type === 2 ? String(d.getUTCDate()) : `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; } },
    crosshair: { mode: st.magnet ? 1 : 0, vertLine: { color: T.cross, labelBackgroundColor: T.border }, horzLine: { color: T.cross, labelBackgroundColor: T.border } },
    localization: { timeFormatter: (t) => fmtTime(t, intraday()) },
  };
}

function mainSeriesFor(type) {
  const dim = orderflow?.dims(), up = L.settings.up + (dim ? '38' : ''), dn = L.settings.down + (dim ? '38' : '');
  const common = { priceLineVisible: L.settings.priceLine, priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision } };
  switch (type) {
    case 'bars': return chart.addSeries(LC.BarSeries, { ...common, upColor: up, downColor: dn, thinBars: false }, 0);
    case 'line': return chart.addSeries(LC.LineSeries, { ...common, color: '#2962ff', lineWidth: 2 }, 0);
    case 'area': return chart.addSeries(LC.AreaSeries, { ...common, lineColor: '#2962ff', topColor: 'rgba(41,98,255,.35)', bottomColor: 'rgba(41,98,255,0)', lineWidth: 2 }, 0);
    case 'baseline': return chart.addSeries(LC.BaselineSeries, { ...common, baseValue: { type: 'price', price: S.bars[0]?.close ?? 0 }, topLineColor: up, bottomLineColor: dn, topFillColor1: up + '40', topFillColor2: up + '08', bottomFillColor1: dn + '08', bottomFillColor2: dn + '40' }, 0);
    case 'hollow': return chart.addSeries(LC.CandlestickSeries, { ...common, upColor: 'rgba(0,0,0,0)', downColor: dn, borderUpColor: up, borderDownColor: dn, wickUpColor: up, wickDownColor: dn }, 0);
    default: return chart.addSeries(LC.CandlestickSeries, { ...common, upColor: up, downColor: dn, borderVisible: false, wickUpColor: up, wickDownColor: dn }, 0);
  }
}
const CHART_TYPES = [['candles', 'Candles'], ['hollow', 'Hollow candles'], ['bars', 'Bars'], ['ha', 'Heikin Ashi'], ['line', 'Line'], ['area', 'Area'], ['baseline', 'Baseline']];

function heikinAshi(bars) {
  const out = new Array(bars.length); let po = 0, pc = 0;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i], c = (b.open + b.high + b.low + b.close) / 4, o = i ? (po + pc) / 2 : (b.open + b.close) / 2;
    out[i] = { time: b.time, open: o, high: Math.max(b.high, o, c), low: Math.min(b.low, o, c), close: c }; po = o; pc = c;
  }
  return out;
}
const mainData = () => {
  const t = L.type;
  if (t === 'line' || t === 'area' || t === 'baseline') return S.bars.map((b) => ({ time: b.time, value: b.close }));
  // copies: the chart library must never hold the live bar objects we keep mutating
  return t === 'ha' ? heikinAshi(S.bars) : S.bars.map((b) => ({ time: b.time, open: b.open, high: b.high, low: b.low, close: b.close }));
};
const mainPoint = (i) => {
  const b = S.bars[i], t = L.type;
  if (t === 'line' || t === 'area' || t === 'baseline') return { time: b.time, value: b.close };
  if (t === 'ha') return heikinAshi(S.bars.slice(Math.max(0, i - 300), i + 1)).pop();
  return { time: b.time, open: b.open, high: b.high, low: b.low, close: b.close };
};

function createChart() {
  chart = LC.createChart($('#chart'), chartOptions());
  rebuildMainSeries();
  chart.subscribeCrosshairMove(onCrosshair);
  chart.timeScale().subscribeVisibleLogicalRangeChange(onRangeChange);
}

function rebuildMainSeries() {
  if (mainSeries) { if (drawings) mainSeries.detachPrimitive(drawings); mainSeries.detachPrimitive(overlayLayer); if (orderflow) mainSeries.detachPrimitive(orderflow.prim); chart.removeSeries(mainSeries); }
  mainSeries = mainSeriesFor(L.type);
  if (S.bars.length) mainSeries.setData(mainData());
  if (!drawings) drawings = new Drawings({ timeToLogical, fmt: (p) => fmt(p) });
  mainSeries.attachPrimitive(drawings);
  mainSeries.attachPrimitive(overlayLayer);
  orderflow?.onMainSeries(mainSeries);
  trade?.onMainSeries();
  // keep overlay studies above the main series on the price scale
  mainSeries.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: hasVolume() ? 0.22 : 0.08 } });
}
const hasVolume = () => L.studies.some((s) => s.id === 'vol' && !s.hidden);

// ------------------------------------------------------------------ band fills + volume profile (drawn inside the chart's render loop)
const overlayLayer = {
  attached({ chart: c, series, requestUpdate }) { this.c = c; this.series = series; this.requestUpdate = requestUpdate; },
  detached() { this.c = null; },
  update() { this.requestUpdate?.(); },
  updateAllViews() {},
  paneViews() { return this._v ||= [{ zOrder: () => 'bottom', renderer: () => ({ draw: (t) => this.drawFills(t) }) }, { zOrder: () => 'normal', renderer: () => ({ draw: (t) => this.drawProfile(t) }) }]; },
  range() { const r = this.c.timeScale().getVisibleLogicalRange(); return r ? [Math.floor(r.from) - 1, Math.ceil(r.to) + 1] : null; },
  drawFills(target) {
    if (!this.c || !S.bars.length) return; const rg = this.range(); if (!rg) return;
    const ts = this.c.timeScale(), ser = this.series;
    target.useMediaCoordinateSpace(({ context: ctx }) => {
      for (const st of L.studies) {
        const def = BY_ID[st.id]; if (!def.fills || st.hidden || !def.overlay) continue;
        const r = S.results.get(st.uid); if (!r || r.error) continue;
        for (const f of def.fills) {
          const A = r.outputs[f.a], Bv = r.outputs[f.b]; if (!A || !Bv) continue;
          if (!outStyle(st, def.outputs.find((o) => o.k === f.a)).visible) continue;
          const sh = r.shift?.[f.a] || 0; let prev = null;
          for (let i = rg[0]; i <= rg[1]; i++) {
            const k = i - sh, a = A[k], b = Bv[k];
            if (!(a === a) || !(b === b) || k < 0 || k >= A.length) { prev = null; continue; }
            const x = ts.logicalToCoordinate(i), ya = ser.priceToCoordinate(a), yb = ser.priceToCoordinate(b);
            if (x == null || ya == null || yb == null) { prev = null; continue; }
            if (prev) {
              ctx.fillStyle = f.color || ((prev.a + a) / 2 >= (prev.b + b) / 2 ? f.up : f.down);
              ctx.beginPath(); ctx.moveTo(prev.x, prev.ya); ctx.lineTo(x, ya); ctx.lineTo(x, yb); ctx.lineTo(prev.x, prev.yb); ctx.closePath(); ctx.fill();
            }
            prev = { x, ya, yb, a, b };
          }
        }
      }
    });
  },
  drawProfile(target) {
    if (!this.c || !S.bars.length) return;
    const st = L.studies.find((x) => x.id === 'vpvr' && !x.hidden); if (!st) return;
    const rg = this.range(); if (!rg) return; const p = st.params, n = S.bars.length;
    const from = Math.max(0, rg[0]), to = Math.min(n - 1, rg[1]); if (to <= from) return;
    let lo = Infinity, hi = -Infinity; for (let i = from; i <= to; i++) { const b = S.bars[i]; if (b.low < lo) lo = b.low; if (b.high > hi) hi = b.high; }
    const rows = Math.max(5, p.rows | 0), step = (hi - lo) / rows || 1, up = new Float64Array(rows), dn = new Float64Array(rows);
    for (let i = from; i <= to; i++) {
      const b = S.bars[i], a = Math.max(0, Math.min(rows - 1, Math.floor((b.low - lo) / step))), z = Math.max(0, Math.min(rows - 1, Math.floor((b.high - lo) / step))), share = (b.volume || 0) / (z - a + 1);
      for (let k = a; k <= z; k++) (b.close >= b.open ? up : dn)[k] += share;
    }
    let poc = 0, total = 0, max = 0; for (let k = 0; k < rows; k++) { const t = up[k] + dn[k]; total += t; if (t > max) { max = t; poc = k; } }
    if (!max) return;
    let va = up[poc] + dn[poc], loK = poc, hiK = poc; const need = total * p.va / 100;
    while (va < need && (loK > 0 || hiK < rows - 1)) { const below = loK > 0 ? up[loK - 1] + dn[loK - 1] : -1, above = hiK < rows - 1 ? up[hiK + 1] + dn[hiK + 1] : -1; if (above >= below) va += up[++hiK] + dn[hiK]; else va += up[--loK] + dn[loK]; }
    const ser = this.series, upC = L.settings.up, dnC = L.settings.down;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const W = mediaSize.width * p.width / 100, right = mediaSize.width;
      for (let k = 0; k < rows; k++) {
        const y1 = ser.priceToCoordinate(lo + k * step), y2 = ser.priceToCoordinate(lo + (k + 1) * step); if (y1 == null || y2 == null) continue;
        const top = Math.min(y1, y2) + 0.5, hgt = Math.max(1, Math.abs(y2 - y1) - 1), inVA = k >= loK && k <= hiK;
        const wu = W * up[k] / max, wd = W * dn[k] / max;
        ctx.globalAlpha = inVA ? 0.5 : 0.22; ctx.fillStyle = upC; ctx.fillRect(right - wu - wd, top, wu, hgt); ctx.fillStyle = dnC; ctx.fillRect(right - wd, top, wd, hgt);
      }
      ctx.globalAlpha = 1; const yp = ser.priceToCoordinate(lo + (poc + 0.5) * step);
      if (yp != null) { ctx.strokeStyle = '#ff9800'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(0, yp); ctx.lineTo(right, yp); ctx.stroke(); ctx.fillStyle = '#ff9800'; ctx.font = '10px sans-serif'; ctx.fillText('POC ' + fmt(lo + (poc + 0.5) * step), 4, yp - 3); }
    });
  },
};

// time <-> logical index (handles drawings outside loaded data)
function timeToLogical(t) {
  const b = S.bars, n = b.length; if (!n) return 0;
  if (S.idx.has(t)) return S.idx.get(t);
  if (t > b[n - 1].time) return n - 1 + (t - b[n - 1].time) / S.step;
  if (t < b[0].time) return (t - b[0].time) / S.step;
  let lo = 0, hi = n - 1; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (b[m].time <= t) lo = m; else hi = m; }
  return lo + (t - b[lo].time) / (b[hi].time - b[lo].time);
}
function logicalToTime(l) {
  const b = S.bars, n = b.length; if (!n) return 0;
  const i = Math.round(l); if (i >= 0 && i < n) return b[i].time;
  return i >= n ? b[n - 1].time + (i - n + 1) * S.step : b[0].time + i * S.step;
}
function timeAt(j) { const n = S.bars.length; return j < n ? S.bars[j].time : S.bars[n - 1].time + (j - n + 1) * S.step; }

// ------------------------------------------------------------------ studies
const outStyle = (st, out) => Object.assign({ color: out.color, w: out.w ?? 1.5, visible: true }, st.styles[out.k] || {});
function studyLabel(st) {
  const def = BY_ID[st.id];
  const vals = def.inputs.filter((i) => !(i.k === 'offset' && !st.params[i.k]) && i.t !== 'bool' && i.t !== 'select' && !(i.k === 'maLen' && !st.params[i.k])).map((i) => st.params[i.k]);
  return def.short + (vals.length ? ' ' + vals.join(' ') : '');
}

function paneStudies() { return L.studies.filter((s) => !BY_ID[s.id].overlay); }

function createStudyView(st) {
  const def = BY_ID[st.id]; const view = { series: {}, lines: [] };
  let pane = 0;
  if (!def.overlay) pane = chart.panes().length;
  for (const out of def.outputs) {
    const sty = outStyle(st, out), vis = sty.visible && !st.hidden;
    let s;
    const fmtOpt = out.fmt === 'volume' ? { priceFormat: { type: 'volume' } } : def.overlay ? { priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision } } : { priceFormat: { type: 'custom', formatter: fmtNum, minMove: 0.0001 } };
    if (def.special === 'volume') {
      s = chart.addSeries(out.type === 'hist' ? LC.HistogramSeries : LC.LineSeries, { priceScaleId: 'vol', lastValueVisible: false, priceLineVisible: false, visible: vis, color: sty.color, lineWidth: sty.w, ...fmtOpt }, 0);
      s.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    } else if (out.type === 'hist') {
      s = chart.addSeries(LC.HistogramSeries, { color: sty.color, priceLineVisible: false, lastValueVisible: !def.overlay, visible: vis, ...fmtOpt }, pane);
    } else {
      s = chart.addSeries(LC.LineSeries, { color: sty.color, lineWidth: sty.w, priceLineVisible: false, lastValueVisible: !def.overlay && out === def.outputs[0],
        crosshairMarkerVisible: false, visible: vis, ...(out.step ? { lineType: 1 } : {}), ...(def.noScale ? { autoscaleInfoProvider: () => null } : {}), ...(out.type === 'dots' ? { lineVisible: false, pointMarkersVisible: true, pointMarkersRadius: 1.5 } : {}), ...fmtOpt }, pane);
    }
    view.series[out.k] = s;
  }
  const first = def.outputs.length ? view.series[def.outputs[0].k] : null;
  if (!first) { S.views.set(st.uid, view); return view; }
  for (const lv of def.levels || []) view.lines.push(first.createPriceLine({ price: lv, color: L.settings.theme === 'dark' ? '#4a4e5a' : '#b2b5be', lineWidth: 1, lineStyle: 2, axisLabelVisible: false }));
  if (def.range && !def.overlay) first.applyOptions({ autoscaleInfoProvider: (orig) => { const r = orig(); if (!r || !r.priceRange) return r; return { priceRange: { minValue: Math.min(def.range[0], r.priceRange.minValue), maxValue: Math.max(def.range[1], r.priceRange.maxValue) } }; } });
  S.views.set(st.uid, view);
  return view;
}
function destroyStudyView(uid) {
  const v = S.views.get(uid); if (!v) return;
  for (const k in v.series) chart.removeSeries(v.series[k]);
  S.views.delete(uid); S.results.delete(uid);
}

function histColor(out, arr, i, sty) {
  const v = arr[i], p = i ? arr[i - 1] : NaN, up = L.settings.up, dn = L.settings.down;
  switch (out.scheme) {
    case 'macd': return v >= 0 ? (p < v ? up : up + '80') : (p < v ? dn + '80' : dn);
    case 'rising': return v >= p ? up : dn;
    case 'sign': return v >= 0 ? up : dn;
    default: return sty.color;
  }
}
function pointFor(st, def, out, arr, i, sh, sty) {
  const j = i + sh; if (j < 0) return null;
  const time = timeAt(j), v = arr[i];
  if (!(v === v) || !isFinite(v)) return out.sparse ? null : { time };
  if (def.special === 'volume' && out.type === 'hist') { const b = S.bars[i]; return { time, value: v, color: (b.close >= b.open ? L.settings.up : L.settings.down) + '70' }; }
  if (out.type === 'hist') return { time, value: v, color: histColor(out, arr, i, sty) };
  return { time, value: v };
}
function applyStudy(st, res, tail) {
  const def = BY_ID[st.id], view = S.views.get(st.uid); if (!view || !res || res.error) return;
  const n = S.bars.length;
  for (const out of def.outputs) {
    const s = view.series[out.k], arr = res.outputs[out.k]; if (!s || !arr) continue;
    const sh = res.shift?.[out.k] || 0, sty = outStyle(st, out);
    if (tail) {
      const m = Math.min(arr.length, n);
      for (const i of tail.newBar ? [m - 2, m - 1] : [m - 1]) {
        const pt = pointFor(st, def, out, arr, i, sh, sty); if (!pt) continue;
        try { s.update(pt); } catch (e) {}
      }
    } else {
      const data = []; for (let i = 0; i < arr.length; i++) { const pt = pointFor(st, def, out, arr, i, sh, sty); if (pt) data.push(pt); }
      s.setData(data);
    }
  }
}

let computing = false, recompute = null;
async function computeStudies(list = L.studies, tail = null) {
  if (tail) { if (computing) { recompute = recompute ? { newBar: recompute.newBar || tail.newBar, prevN: Math.min(recompute.prevN, tail.prevN) } : tail; return; } computing = true; }
  try { await computeStudiesNow(list, tail); } finally { if (tail) { computing = false; if (recompute) { const r = recompute; recompute = null; if (r.newBar) { await computeStudiesNow(L.studies, null); } else computeStudies(L.studies, r); } } }
  overlayLayer?.update();
}
async function computeStudiesNow(list, tail) {
  const jobs = list.filter((s) => !s.hidden).map((s) => ({ uid: s.uid, id: s.id, params: s.params }));
  const t0 = performance.now();
  const res = await engine.calc(jobs);
  if (!res) return; // stale
  S.perf.compute = performance.now() - t0;
  const t1 = performance.now();
  for (const r of res) { const st = L.studies.find((s) => s.uid === r.uid); if (!st) continue; S.results.set(r.uid, r); applyStudy(st, r, tail); }
  S.perf.apply = performance.now() - t1;
  renderLegend(); updateLegendValues();
}

function addStudy(id, params) {
  const st = study(id, params); L.studies.push(st); saveLayout();
  if (id === 'vol') rebuildMainSeries();
  createStudyView(st); layoutPanes();
  if (S.bars.length) computeStudies([st]); else renderLegend();
  return st;
}
function removeStudy(uid) {
  const st = L.studies.find((s) => s.uid === uid); if (!st) return;
  destroyStudyView(uid); L.studies = L.studies.filter((s) => s.uid !== uid); saveLayout();
  if (st.id === 'vol') rebuildMainSeries();
  layoutPanes(); renderLegend(); updateLegendValues();
}
function setStudyHidden(st, hidden) {
  st.hidden = hidden; saveLayout();
  const v = S.views.get(st.uid), def = BY_ID[st.id];
  for (const out of def.outputs) v.series[out.k].applyOptions({ visible: !hidden && outStyle(st, out).visible });
  if (!hidden) computeStudies([st]); else { renderLegend(); updateLegendValues(); }
  if (st.id === 'vol') rebuildMainSeries();
}
function restyleStudy(st) {
  const v = S.views.get(st.uid), def = BY_ID[st.id];
  for (const out of def.outputs) { const sty = outStyle(st, out); v.series[out.k].applyOptions({ color: sty.color, ...(out.type !== 'hist' ? { lineWidth: sty.w } : {}), visible: sty.visible && !st.hidden }); }
  const r = S.results.get(st.uid); if (r) applyStudy(st, r);
  saveLayout(); renderLegend(); updateLegendValues();
}
function layoutPanes() {
  const panes = chart.panes(); if (panes.length < 2) return;
  panes[0].setStretchFactor(panes.length > 3 ? 2.2 : panes.length > 2 ? 2.6 : 3);
  for (let i = 1; i < panes.length; i++) panes[i].setStretchFactor(1);
  requestAnimationFrame(positionLegends);
}
function rebuildAllStudies() {
  for (const uid of [...S.views.keys()]) destroyStudyView(uid);
  for (const st of L.studies) createStudyView(st);
  layoutPanes();
}

// ------------------------------------------------------------------ data loading
function setBars(bars, meta, { keepRange = false } = {}) {
  // data must be strictly ascending in time with no duplicates (the chart library asserts on it)
  for (let i = 1; i < bars.length; i++) if (!(bars[i].time > bars[i - 1].time)) { const m = new Map(); for (const b of bars) m.set(b.time, b); bars = [...m.values()].sort((a, b) => a.time - b.time); break; }
  const t0 = performance.now();
  const prevRange = keepRange ? chart.timeScale().getVisibleLogicalRange() : null, oldFirst = S.bars[0]?.time;
  S.bars = bars; S.meta = meta || {}; S.idx = new Map(bars.map((b, i) => [b.time, i]));
  S.builder = new BarBuilder(ivSec(L.iv), 1e12); S.builder.list = S.bars; engine.gen++;
  S.step = bars.length > 2 ? Math.min(...bars.slice(-20).map((b, i, a) => i ? b.time - a[i - 1].time : Infinity)) : ivSec(L.iv);
  if (!isFinite(S.step) || S.step <= 0) S.step = ivSec(L.iv);
  const np = precisionFor(bars[bars.length - 1]?.close || 1);
  const precisionChanged = np !== precision; precision = np;
  chart.applyOptions({ timeScale: { timeVisible: intraday() } });
  // new dataset: drop the old indicator values first, otherwise their timestamps (e.g. 1h while switching to 1m)
  // stay in the shared time scale for a moment and shift every bar index, so the view jumps into the past
  if (!keepRange) for (const p of chart.panes()) for (const x of p.getSeries()) if (x !== mainSeries) try { x.setData([]); } catch (e) {}
  if (precisionChanged) { rebuildMainSeries(); rebuildAllStudies(); } else if (L.type === 'baseline') rebuildMainSeries(); else mainSeries.setData(mainData());
  // older bars were prepended (history paging): shift the view by the same number of bars so it stays put
  if (prevRange) { const k = oldFirst != null ? (S.idx.get(oldFirst) ?? 0) : 0; if (k) chart.timeScale().setVisibleLogicalRange({ from: prevRange.from + k, to: prevRange.to + k }); }
  else { const n = bars.length, w = Math.max(40, Math.min(n, Math.round($('#chart').clientWidth / 7))); const ro = orderflow?.rightOffset() ?? L.settings.rightOffset; chart.timeScale().setVisibleLogicalRange({ from: n - w + ro - L.settings.rightOffset, to: n + ro }); }
  pushEngineData();
  drawings.set(store.get(drawKey(), []));
  trade?.onSymbol(); book?.onSymbol(); orderflow?.onSymbol();
  S.perf.setData = performance.now() - t0;
  renderHeader(); renderLegend(); updateLegendValues();
  return computeStudies();
}
function pushEngineData() {
  const n = S.bars.length, d = { t: new Float64Array(n), o: new Float64Array(n), h: new Float64Array(n), l: new Float64Array(n), c: new Float64Array(n), v: new Float64Array(n), b: new Float64Array(n), weekly: S.step >= 604800, sec: ivSec(L.iv) };
  S.bars.forEach((b, i) => { d.t[i] = b.time; d.o[i] = b.open; d.h[i] = b.high; d.l[i] = b.low; d.c[i] = b.close; d.v[i] = b.volume || 0; d.b[i] = b.buy ?? NaN; });
  engine.setData(d);
}

let liveTimer = null;
// Opening a local chart must not warm remote currency or watchlist feeds.
const localSymbol = (sym) => /^(SIM|REPLAY|MEME):/.test(sym);
const localChart = () => ['demo', 'csv', 'sim'].includes(L.src) || (L.src === 'nec' && localSymbol(L.sym));
async function load(src = L.src, sym = L.sym, iv = L.iv) {
  const P = PROVIDERS[src]; if (!P) return;
  if (P.intervals.length && !P.intervals.includes(iv)) iv = P.intervals.includes('1d') ? '1d' : P.intervals[0];
  const token = ++S.loadToken;
  stopLive(); S.noMore = false;
  L.src = src; L.sym = sym; L.iv = iv; S.lastQuote = null; saveLayout(); renderToolbar();
  if (!localChart()) usdToEur();
  status('');
  let gotAny = false;
  try {
    await loadSeries(src, sym, iv, {
      key: store.get('tdkey', ''), maxAgeMs: intradayIv(iv) ? 5000 : 600000,
      onData: (r, fromCache) => {
        if (token !== S.loadToken || !r.bars.length) return;
        if (r.sym && r.sym !== L.sym) { L.sym = r.sym; saveLayout(); renderToolbar(); }
        const first = !gotAny; gotAny = true;
        setBars(r.bars, r.meta, { keepRange: !first }).then(() => { if (!S.perf.firstPaint) { performance.mark('nec:ready'); S.perf.firstPaint = performance.measure('nec', 'nec:start', 'nec:ready').duration; } });
        if (!fromCache) saveSeries(src, L.sym, iv, r.bars, r.meta);
      },
    });
    if (token !== S.loadToken) return;
    if (!gotAny) throw new Error('No data returned.');
    startLive(); S.dexInfo = null; refreshDexInfo(); S.pumpInfo = null; refreshPumpInfo();
  } catch (e) {
    if (token !== S.loadToken) return;
    if (e instanceof NetworkBlocked) {
      S.blocked = true;
      if (!gotAny) { toast('Could not reach the data service. Showing a simulated market.', 8000); return load('sim', 'SIM:FAST', '1m'); }
      toast('Offline: showing cached data');
    } else if (!gotAny) status(esc(e.message)); else toast(e.message, 5000);
  }
}
const intradayIv = (iv) => ivSec(iv) < 86400;
const inFrame = () => { try { return window.self !== window.top; } catch (e) { return true; } };

function startLive() {
  const P = PROVIDERS[L.src];
  if (P.stream && (!S.blocked || P.ticks)) S.stopStream = P.stream(L.sym, L.iv, (bar, q) => { onLiveBar(bar); if (q) { S.lastQuote = q; trade?.onQuote({ ...q, symbol: L.sym }); } }, onLiveTick);
  else if (L.src === 'td' && intradayIv(L.iv) && L.settings.tdPoll) liveTimer = setInterval(() => refreshTD(), 60000);
}
function stopLive() { S.stopStream?.(); S.stopStream = null; clearInterval(liveTimer); }
async function refreshTD() {
  try { const r = await PROVIDERS.td.load(L.sym, L.iv, { key: store.get('tdkey', '') }); if (r.bars.length) setBars(r.bars, r.meta, { keepRange: true }); } catch (e) {}
}
// Tick providers (server, simulator): build bars locally, render at most once per frame.
let tickDirty = null;
function onLiveTick(t) {
  if (!S.builder || !S.bars.length || !(t?.last > 0)) return; // a tick without a price must never become a bar
  S.lastQuote = t; trade?.onQuote({ ...t, symbol: L.sym }); book?.onTick({ ...t, symbol: L.sym });
  const prevN = S.bars.length, { isNew } = S.builder.add(t.time, t.last, t.size || 0, t.buyVol);
  let gap = false;
  if (isNew) { const n = S.bars.length; S.idx.set(S.bars[n - 1].time, n - 1); gap = n > 1 && S.bars[n - 1].time - S.bars[n - 2].time > ivSec(L.iv) * 1.5 && ivSec(L.iv) < 86400; }
  // after a gap (reconnect, market closed) redraw everything instead of patching the tail
  tickDirty = tickDirty ? { newBar: tickDirty.newBar || isNew, prevN: gap ? -1 : Math.min(tickDirty.prevN, prevN) } : { newBar: isNew, prevN: gap ? -1 : prevN };
  if (onLiveTick.raf) return;
  onLiveTick.raf = requestAnimationFrame(() => {
    onLiveTick.raf = 0; const tail = tickDirty; tickDirty = null; if (!tail) return;
    const n = S.bars.length;
    if (tail.prevN < n - 1) mainSeries.setData(mainData());
    else { if (tail.newBar && n > 1) { try { mainSeries.update(mainPoint(n - 2)); } catch (e) {} } try { mainSeries.update(mainPoint(n - 1)); } catch (e) { mainSeries.setData(mainData()); } }
    pushEngineData();
    if (tail.prevN < S.bars.length - 1) computeStudies(); else computeStudies(L.studies, tail);
    renderHeader(); if (S.hoverIdx == null) updateLegendValues();
  });
}
let liveQueued = null;
function onLiveBar(b) {
  // coalesce bursts into one update per animation frame
  liveQueued = b; if (onLiveBar.raf) return;
  onLiveBar.raf = requestAnimationFrame(() => {
    onLiveBar.raf = 0; const bar = liveQueued; const n = S.bars.length; if (!n) return;
    const last = S.bars[n - 1]; if (bar.time < last.time) return;
    const prevN = n, newBar = bar.time > last.time;
    if (newBar) { S.bars.push(bar); S.idx.set(bar.time, n); } else S.bars[n - 1] = bar;
    try { mainSeries.update(mainPoint(S.bars.length - 1)); } catch (e) { mainSeries.setData(mainData()); }
    pushEngineData();
    computeStudies(L.studies, { newBar, prevN });
    renderHeader(); if (S.hoverIdx == null) updateLegendValues();
  });
}

async function onRangeChange(r) {
  if (!r || r.from > 15 || S.loadingMore || S.noMore || !S.bars.length) return;
  const P = PROVIDERS[L.src]; if (!['bn', 'td', 'nec', 'dx'].includes(L.src) || /^(SIM|REPLAY):/.test(L.sym)) return;
  S.loadingMore = true; const token = S.loadToken;
  try {
    const res = await P.load(L.sym, L.iv, { key: store.get('tdkey', ''), before: S.bars[0].time });
    if (token !== S.loadToken) return;
    const older = res.bars.filter((b) => b.time < S.bars[0].time);
    if (!older.length) { S.noMore = true; return; }
    await setBars(older.concat(S.bars), S.meta, { keepRange: true }); // setBars shifts the view by the prepended bars
  } catch (e) { S.noMore = true; } finally { S.loadingMore = false; }
}

// ------------------------------------------------------------------ header, legend
const srcTag = (src, sym = '') => src === 'nec' ? ({ BINANCE: 'Binance', STOOQ: 'Stooq (delayed)', TD: 'Twelve Data', FH: 'Finnhub', SIM: 'Simulated', REPLAY: 'Replay', PUMP: 'pump.fun', DEX: 'DEX · ' + (sym.split(':')[1] || '') }[sym.split(':')[0]] || 'Server') : ({ bn: 'Binance', td: 'Twelve Data', demo: 'Demo', csv: 'CSV', sim: 'Simulated', dx: 'DEX · ' + (sym.split(':')[1] || '') }[src] || src);
/** what to show for a symbol: DEX pool addresses are unreadable, use the pool name */
const dispSym = () => /^PUMP:/.test(L.sym) && S.meta.name && S.meta.name !== L.sym ? S.meta.name : /^DEX:/.test(L.sym) ? (S.meta.name && S.meta.name !== L.sym ? S.meta.name : L.sym.split(':')[2].slice(0, 8) + '…') : L.sym;
function renderHeader() {
  const b = S.bars, n = b.length; if (!n) return;
  const last = b[n - 1], prev = b[n - 2] || last, ch = last.close - prev.close, pct = (ch / prev.close) * 100;
  renderSymbol();
  const feed = S.meta.feed || ({ bn: 'live', dx: 'live', td: 'live', sim: 'simulated', demo: 'demo', csv: 'eod' }[L.src]) || '';
  const label = { live: 'LIVE', delayed: 'DELAYED', simulated: 'SIM', demo: 'DEMO', eod: 'EOD', iex: 'LIVE·IEX', replay: 'REPLAY' }[feed] || feed;
  const title = { live: 'Real-time prices', delayed: 'Prices delayed ~15 minutes (free data)', simulated: 'Simulated market', demo: 'Offline sample data', eod: 'End-of-day / static data', iex: 'Real-time, but IEX only (~2-3 % of volume, IEX spread)', replay: 'Tick replay of a past session: every trade and quote, point in time' }[feed] || '';
  $('#lastPx').innerHTML = (feed ? `<span class="feed feed-${esc(feed)}" title="${title}">${esc(label)}</span> ` : '') + `<span>${fmt(last.close)}</span> <span class="${ch >= 0 ? 'up' : 'down'}">${ch >= 0 ? '+' : ''}${fmt(ch)} (${ch >= 0 ? '+' : ''}${pct.toFixed(2)}%)</span>`;
  document.title = `${dispSym()} ${fmt(last.close)}${L.src === 'demo' ? ' · Demo' : ''} · NotEnoughCharts`;
}

function renderLegend() {
  const box = $('#legends'); box.innerHTML = '';
  const overlays = L.studies.filter((s) => BY_ID[s.id].overlay);
  const collapsed = store.get('lgCollapsed', window.innerWidth < 700 && overlays.length > 2);
  const main = h('div', { class: 'lg lg-main' + (collapsed ? ' collapsed' : ''), 'data-pane': 0 },
    h('div', { class: 'lg-title' }, overlays.length ? h('button', { class: 'lg-fold', title: 'Show/hide indicator legend', onclick: (e) => { const c = !main.classList.contains('collapsed'); main.classList.toggle('collapsed', c); store.set('lgCollapsed', c); e.currentTarget.textContent = c ? `▸ ${overlays.length}` : '▾'; } }, collapsed ? `▸ ${overlays.length}` : '▾') : null, h('b', {}, dispSym()), ' · ', INTERVALS.find((i) => i.id === L.iv)?.label || L.iv, ' · ', srcTag(L.src, L.sym), S.meta.currency ? ' · ' + S.meta.currency : '', h('span', { class: 'lg-ohlc', id: 'lgOhlc' })));
  box.append(main);
  if (/^MEME:/.test(L.sym)) { const m = S.memeInfo; main.append(h('div', { class: 'lg-meme small' + (m?.status === 'dead' ? ' down' : ''), id: 'lgMeme' }, memeLine(m))); }
  if (/^PUMP:/.test(L.sym)) main.append(h('div', { class: 'lg-meme small', id: 'lgPump' }, pumpLine(S.pumpInfo)));
  if (/^DEX:/.test(L.sym)) { const d = S.dexInfo; main.append(h('div', { class: 'lg-meme small' + (d?.security?.canSell === false ? ' down' : ''), id: 'lgDex', title: d?.security?.flags?.join('\n') || '' }, dexLine(d))); }
  for (const st of overlays) main.append(legendRow(st));
  for (const st of paneStudies()) box.append(h('div', { class: 'lg lg-pane', 'data-uid': st.uid }, legendRow(st)));
  positionLegends();
}
function legendRow(st) {
  const def = BY_ID[st.id];
  return h('div', { class: 'lg-row' + (st.hidden ? ' off' : ''), 'data-uid': st.uid },
    h('button', { class: 'lg-name', 'aria-expanded': 'false', onclick: (e) => {
      const btn = e.currentTarget;
      btn.setAttribute('aria-expanded', String(btn.parentNode.classList.toggle('show-act')));
    } }, studyLabel(st)),
    h('span', { class: 'lg-vals', 'data-vals': st.uid }),
    h('span', { class: 'lg-act' },
      h('button', { title: st.hidden ? 'Show' : 'Hide', onclick: () => setStudyHidden(st, !st.hidden), html: st.hidden ? icon.eyeOff : icon.eye }),
      def.inputs.length || def.outputs.length ? h('button', { title: 'Settings', onclick: () => openStudySettings(st), html: icon.gear }) : null,
      h('button', { title: 'Remove', onclick: () => removeStudy(st.uid), html: icon.x })));
}
function positionLegends() {
  const host = $('#chartWrap').getBoundingClientRect();
  for (const el of document.querySelectorAll('.lg-pane')) {
    const v = S.views.get(el.dataset.uid); if (!v) { el.style.display = 'none'; continue; }
    const s = Object.values(v.series)[0], pe = s.getPane().getHTMLElement(); if (!pe) continue;
    const r = pe.getBoundingClientRect(); el.style.display = ''; el.style.top = (r.top - host.top + 4) + 'px';
  }
}
function valueAt(st, out, i) {
  const r = S.results.get(st.uid); if (!r || r.error) return NaN;
  const sh = r.shift?.[out.k] || 0, arr = r.outputs[out.k]; const k = i - sh;
  return arr && k >= 0 && k < arr.length ? arr[k] : NaN;
}
function updateLegendValues(i = S.hoverIdx) {
  const n = S.bars.length; if (!n) return;
  if (i == null || i < 0 || i >= n) i = n - 1;
  const b = S.bars[i], p = S.bars[i - 1] || b, up = b.close >= b.open, ch = b.close - p.close;
  const o = $('#lgOhlc');
  if (o) o.innerHTML = ` <span class="k">O</span><span class="${up ? 'up' : 'down'}">${fmt(b.open)}</span> <span class="k">H</span><span class="${up ? 'up' : 'down'}">${fmt(b.high)}</span> <span class="k">L</span><span class="${up ? 'up' : 'down'}">${fmt(b.low)}</span> <span class="k">C</span><span class="${up ? 'up' : 'down'}">${fmt(b.close)}</span> <span class="${ch >= 0 ? 'up' : 'down'}">${ch >= 0 ? '+' : ''}${fmt(ch)} (${ch >= 0 ? '+' : ''}${(ch / p.close * 100).toFixed(2)}%)</span>`;
  if (!L.settings.legendValues) return;
  for (const st of L.studies) {
    const el = document.querySelector(`[data-vals="${st.uid}"]`); if (!el) continue;
    if (st.hidden) { el.innerHTML = ''; continue; }
    const def = BY_ID[st.id];
    el.innerHTML = def.outputs.filter((o) => outStyle(st, o).visible).map((out) => {
      const v = valueAt(st, out, i); let col = outStyle(st, out).color;
      if (out.type === 'hist') { const r = S.results.get(st.uid); const sh = r?.shift?.[out.k] || 0; if (r && def.special !== 'volume') col = histColor(out, r.outputs[out.k], i - sh, outStyle(st, out)); else if (def.special === 'volume') col = up ? L.settings.up : L.settings.down; }
      const txt = out.fmt === 'volume' ? fmtVol(v) : def.overlay ? fmt(v) : fmtNum(v);
      return `<span style="color:${col}">${txt}</span>`;
    }).join(' ');
  }
}
function onCrosshair(p) {
  if (p && p.time != null) { const i = S.idx.get(p.time); S.hoverIdx = i ?? null; } else S.hoverIdx = null;
  updateLegendValues();
}

// ------------------------------------------------------------------ drawings interaction
const drawKey = () => `draw_${L.src}_${L.sym}`;
// Drawings use their own pointer handling (more reliable than chart clicks for quick taps and touch).
// While a tool is active, chart panning is paused so a press-drag-release draws in one gesture;
// tap-tap also works.
function pointFromEvent(e) {
  const pe = chart.panes()[0]?.getHTMLElement(); if (!pe) return null;
  const r = pe.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  if (x < 0 || y < 0 || y > r.height || x > chart.timeScale().width()) return null;
  const logical = chart.timeScale().coordinateToLogical(x); let price = mainSeries.coordinateToPrice(y);
  if (logical == null || price == null) return null;
  const t = logicalToTime(logical);
  if (L.settings.magnet) { const b = S.bars[S.idx.get(t)]; if (b) price = [b.open, b.high, b.low, b.close].reduce((a, c) => Math.abs(c - price) < Math.abs(a - price) ? c : a); }
  return { t, p: +price, x, y };
}
function bindDrawingPointer() {
  const el = $('#chart'); let down = null;
  el.addEventListener('pointerdown', (e) => {
    const pt = pointFromEvent(e); down = pt ? { x: e.clientX, y: e.clientY, at: performance.now() } : null;
    if (!pt || S.tool === 'cursor') return;
    const tool = TOOLS.find((t) => t.id === S.tool);
    if (tool.pts === 1) { commitDrawing({ type: tool.id, pts: [{ t: pt.t, p: pt.p }] }); down = null; return; }
    if (!S.draft) { S.draft = { type: tool.id, pts: [{ t: pt.t, p: pt.p }, { t: pt.t, p: pt.p }] }; drawings.preview = S.draft; drawings.update(); }
    else { S.draft.pts[1] = { t: pt.t, p: pt.p }; commitDrawing(S.draft); down = null; }
  }, true);
  el.addEventListener('pointermove', (e) => {
    if (!S.draft) return; const pt = pointFromEvent(e); if (!pt) return;
    S.draft.pts[1] = { t: pt.t, p: pt.p }; drawings.update();
  });
  el.addEventListener('pointerup', (e) => {
    if (!down) return; const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    if (S.draft && moved > 8) { const pt = pointFromEvent(e); if (pt) S.draft.pts[1] = { t: pt.t, p: pt.p }; commitDrawing(S.draft); }
    else if (S.draft) toast('Tap the second point', 1500);
    else if (S.tool === 'cursor' && moved < 5) {
      const pt = pointFromEvent(e); const hit = pt ? drawings.hit(pt.x, pt.y) : -1;
      drawings.selected = hit; drawings.update(); $('#delDraw').classList.toggle('show', hit >= 0);
    }
    down = null;
  });
}
function commitDrawing(d) {
  drawings.items.push(d); drawings.preview = null; S.draft = null; drawings.update(); saveDrawings();
  if ($('#stickyTool').getAttribute('aria-pressed') !== 'true') setTool('cursor');
}
const saveDrawings = () => store.set(drawKey(), drawings.items);
function setTool(id) {
  S.tool = id; S.draft = null; if (drawings) { drawings.preview = null; drawings.update(); }
  for (const b of document.querySelectorAll('[data-tool]')) {
    const active = b.dataset.tool === id;
    b.classList.toggle('on', active);
    b.setAttribute('aria-pressed', String(active));
  }
  document.body.classList.toggle('drawing', id !== 'cursor');
  chart?.applyOptions({ handleScroll: id === 'cursor', handleScale: id === 'cursor' });
}
function deleteSelected() { if (drawings.selected < 0) return; drawings.items.splice(drawings.selected, 1); drawings.selected = -1; drawings.update(); saveDrawings(); $('#delDraw').classList.remove('show'); }

// ------------------------------------------------------------------ UI: toolbar
const icon = {
  eye: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="none" stroke="currentColor" stroke-width="1.8" d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="none" stroke="currentColor" stroke-width="1.8" d="M3 3l18 18M10.6 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6C3.7 8.4 2 12 2 12s3.5 7 10 7c1.8 0 3.3-.5 4.6-1.2"/></svg>',
  gear: '<svg viewBox="0 0 24 24" width="14" height="14"><path fill="none" stroke="currentColor" stroke-width="1.8" d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path fill="none" stroke="currentColor" stroke-width="1.8" d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  x: '<svg viewBox="0 0 24 24" width="14" height="14"><path stroke="currentColor" stroke-width="2" d="M6 6l12 12M18 6L6 18"/></svg>',
};
function renderSymbol() {
  const name = dispSym(), btn = $('#symBtn');
  $('b', btn).textContent = name;
  btn.setAttribute('aria-label', name + ' · Search symbols');
}

function renderToolbar() {
  renderSimCtl();
  const P = PROVIDERS[L.src];
  const ivs = $('#ivs'), refocus = ivs.contains(document.activeElement); ivs.innerHTML = '';
  const allowed = P.intervals.length ? P.intervals : [];
  for (const iv of INTERVALS) {
    if (allowed.length && !allowed.includes(iv.id)) continue;
    ivs.append(h('button', { class: 'iv' + (iv.id === L.iv ? ' on' : ''), 'aria-pressed': String(iv.id === L.iv), onclick: () => load(L.src, L.sym, iv.id) }, iv.label));
  }
  if (!allowed.length) ivs.append(h('span', { class: 'muted small' }, 'CSV'));
  if (refocus) $('.on', ivs)?.focus();
  $('#typeSel').value = L.type;
  renderSymbol();
  renderWatch();
}

const memeLine = (m) => !m ? 'meme coin' : `${m.status === 'dead' ? '🪦 RUGGED · ' : m.status === 'moon' ? '🚀 ' : ''}liq ${fmt(m.liquidityEUR, 0)} € · mcap ${fmt(m.mcapEUR, 0)} € · ${m.lpLocked ? '🔒' : '🔓'} LP · dev ${m.devWalletPct}% · tax ${m.buyTaxPct}/${m.sellTaxPct}% · ${m.holders} holders · ${m.ageMin} min old`;
// real DEX pools: venue, costs and red flags, refreshed every 30 s
const eurK = (usd, r) => { const v = usd * (r || 0.92); return v >= 1e6 ? fmt(v / 1e6, 1) + 'M €' : v >= 1e3 ? fmt(v / 1e3, 0) + 'k €' : fmt(v, 0) + ' €'; };
const dexLine = (d) => {
  if (!d) return /^REPLAY:/.test(L.sym) ? 'replay' : 'loading pool info…';
  const s = d.security, r = d.usdToEur, flags = s ? (s.canSell === false ? '☠ HONEYPOT — cannot sell' : s.flags.length ? '⚠ ' + s.flags.join(' · ') : '✓ no red flags (GoPlus)') : 'security: no data';
  return `${d.dex} · fee ${d.fee.swapBps / 100}%${/assumed|approx/.test(d.fee.source) ? '*' : ''} · gas ≈${fmt(d.fee.networkUsd * (r || 0.92), 2)} € · liq ${eurK(d.liquidityUsd || 0, r)} · mcap ${eurK(d.mcap || 0, r)} · 100 € round trip ≈ ${d.roundTrip100.pct}% · ${flags}`;
};
const pumpLine = (c) => !c ? 'pump.fun coin · loading…' : `${c.name ? c.name.slice(0, 40) + ' · ' : ''}${c.status === 'curve' ? `curve ${fmt(c.curvePct, 1)}% (${fmt(c.curveSol, 2)} SOL in)` : c.status} · mcap ${fmt(c.mcapSol, 1)} SOL${c.mcapEUR != null ? ` (${fmt(c.mcapEUR, 0)} €)` : ''} · age ${c.ageSec < 120 ? c.ageSec + ' s' : c.ageSec < 3600 ? Math.round(c.ageSec / 60) + ' min' : Math.round(c.ageSec / 3600) + ' h'} · dev bought ${c.devBuyPct}%${c.devSoldPct ? `, sold ${c.devSoldPct}%` : ''} · from ATH ${fmt(c.fromAthPct, 1)}% · fee ${c.feePct}% per side · data ${c.dataAgeSec}s old`;
async function refreshPumpInfo() {
  if (!/^PUMP:/.test(L.sym)) { S.pumpInfo = null; return; } const sym = L.sym;
  try { const c = await api('GET', '/api/pump/coin?symbol=' + sym); if (sym !== L.sym) return; S.pumpInfo = c; if (c.name && S.meta.name !== c.name) { S.meta.name = c.name.slice(0, 24); renderToolbar(); }
    const el = document.getElementById('lgPump'); if (el) el.textContent = pumpLine(c); else renderLegend(); } catch (e) { const el = document.getElementById('lgPump'); if (el) el.textContent = 'pump.fun coin · ' + e.message; }
}
setInterval(refreshPumpInfo, 5000);
async function refreshDexInfo() {
  if (!/^DEX:/.test(L.sym)) { if (!/^REPLAY:/.test(L.sym)) S.dexInfo = null; return; }
  const sym = L.sym;
  try { const d = SERVER ? await api('GET', '/api/dex/info?symbol=' + encodeURIComponent(sym)) : { ...(await dexClient.info(sym)), usdToEur: await usdToEur() }; if (sym !== L.sym) return; S.dexInfo = d;
    if (S.meta.name === L.sym || !S.meta.name) { S.meta.name = d.name; renderToolbar(); }
    const el = document.getElementById('lgDex'); if (el) { el.textContent = dexLine(d); el.title = d.security?.flags?.join('\n') || ''; el.classList.toggle('down', d.security?.canSell === false); } else renderLegend();
  } catch (e) { const el = document.getElementById('lgDex'); if (el) el.textContent = 'pool info unavailable: ' + e.message; }
}
setInterval(refreshDexInfo, 30000);
setInterval(async () => { // keep the meme stats line fresh
  if (!/^MEME:/.test(L.sym)) return;
  try { S.memeInfo = SERVER ? await api('GET', '/api/memes/' + encodeURIComponent(L.sym)) : PROVIDERS.sim.market(L.sym).info(); const el = document.getElementById('lgMeme'); if (el) { el.textContent = memeLine(S.memeInfo); el.classList.toggle('down', S.memeInfo.status === 'dead'); } } catch (e) {}
}, 1000);

// ------------------------------------------------------------------ simulation speed control
const isSimSym = () => localSymbol(L.sym);
async function renderSimCtl() {
  const el = $('#simCtl'); if (!el) return;
  if (!isSimSym() || !PROVIDERS[L.src].control) { el.style.display = 'none'; return; }
  el.style.display = ''; el.innerHTML = '';
  const P = PROVIDERS[L.src]; let info = null; try { info = await P.info(L.sym); } catch (e) {}
  const tick = info?.kind === 'tick', replay = /^REPLAY:/.test(L.sym) && !tick, speeds = tick ? [1, 5, 30, 300] : replay ? [1, 10, 50, 200] : [1, 10, 60, 600];
  if (tick) el.append(h('span', { class: 'small', title: `${info.underlying} ${info.date} ${info.window}` }, `🗽 ${info.nyTime} NY`));
  if (/^MEME:/.test(L.sym) && info) S.memeInfo = info;
  const set = async (o) => { try { await P.control(L.sym, o); renderSimCtl(); } catch (e) { toast(e.message); } };
  el.append(h('span', { class: 'muted small' }, replay ? 'Replay' : 'Speed'));
  if (tick) { clearTimeout(S.tickClock); S.tickClock = setTimeout(renderSimCtl, info.paused ? 3000 : 1000); }
  for (const sp of speeds) el.append(h('button', { class: 'iv' + (info && Math.round(info.speed) === sp ? ' on' : ''), title: replay ? sp + ' bars per second' : sp + '× real time', onclick: () => set({ speed: sp }) }, sp + (replay ? '/s' : '×')));
  el.append(h('button', { class: 'iv', title: info?.paused ? 'Resume' : 'Pause', onclick: () => set({ paused: !info?.paused }) }, info?.paused ? '▶' : '⏸'));
}

// ------------------------------------------------------------------ modals
/** quant replay: a past US session, tick by tick, point in time (server mode, Alpaca keys) */
async function openTickReplay() {
  let st = {}; try { st = await api('GET', '/api/quant/status'); } catch (e) {}
  const f = (label, el) => h('label', {}, h('span', {}, label), el);
  const sym = h('input', { value: /^(ALP|STOOQ|TD|FH|IB):/.test(L.sym) ? L.sym.split(':')[1].replace(/\.US$/, '') : 'AAPL' }), date = h('input', { type: 'date', value: st.defaultDate || '' });
  const from = h('input', { value: '09:25' }), to = h('input', { value: '10:30' }), lat = h('input', { type: 'number', value: 150 }), msg = h('p', { class: 'muted small' }, st.alpaca === 'keys set' ? 'Downloads every trade and NBBO quote once (can take a minute for busy stocks), then it is cached.' : '⚠ ' + (st.alpaca || 'server not reachable'));
  const go = h('button', { class: 'btn primary', onclick: async () => { go.disabled = true; msg.textContent = 'Loading ticks…';
    try { const r = await api('POST', '/api/quant/replay', { symbol: sym.value.trim(), date: date.value, from: from.value, to: to.value, latencyMs: +lat.value, speed: 1, paused: true });
      close(); toast(`${r.events.trades.toLocaleString()} trades + ${r.events.quotes.toLocaleString()} quotes loaded — press ▶`); load('nec', r.id, '5s'); }
    catch (e) { msg.textContent = '⚠ ' + e.message; go.disabled = false; } } }, 'Load replay');
  const close = modal('Replay a past US session', h('div', { class: 'form' },
    h('p', { class: 'muted small' }, 'Every trade and best bid/ask of the consolidated tape (Alpaca SIP), played back in time order. You only ever see what existed at the replay clock. Orders arrive after your latency, fill against the quote of that moment, wait in the queue as limit orders, and pay IBKR + SEC/FINRA fees of that date.'),
    f('Symbol', sym), f('Date', date), f('From (New York)', from), f('To (New York)', to), f('Latency ms', lat), msg, go));
}
function modal(title, body, { wide = false, onClose } = {}) {
  const close = () => {
    if (!wrap.open) return;
    wrap.close();
    document.body.append($('#toast'));
    wrap.remove();
    onClose?.();
  };
  const wrap = h('dialog', { class: 'modal', 'aria-label': title,
    oncancel: (e) => { e.preventDefault(); close(); },
    onclick: (e) => { if (e.target === wrap) close(); } },
    h('div', { class: 'sheet' + (wide ? ' wide' : '') },
      h('div', { class: 'sheet-head' }, h('b', {}, title), h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: close, html: icon.x })), body),
    $('#toast'));
  document.body.append(wrap);
  wrap.showModal();
  return close;
}

function openIndicators() {
  const list = h('div', { class: 'ind-list' });
  const q = h('input', { type: 'search', 'aria-label': 'Search indicators', autofocus: true, placeholder: `Search ${INDICATORS.length} indicators`, class: 'search', oninput: () => draw() });
  const draw = () => {
    const s = q.value.trim().toLowerCase(); list.innerHTML = '';
    const cats = [...new Set(INDICATORS.map((d) => d.cat))];
    for (const c of cats) {
      const items = INDICATORS.filter((d) => d.cat === c && (!s || d.name.toLowerCase().includes(s) || d.short.toLowerCase().includes(s)));
      if (!items.length) continue;
      list.append(h('div', { class: 'cat' }, c));
      for (const d of items) list.append(h('button', { class: 'ind-item', onclick: () => { addStudy(d.id); toast(d.name + ' added', 1200); } },
        h('span', {}, d.name), h('span', { class: 'muted small' }, d.short + (d.overlay ? ' · on chart' : ' · own pane'))));
    }
    if (!list.children.length) list.append(h('div', { class: 'muted pad' }, 'No match.'));
  };
  draw(); modal('Indicators', h('div', {}, q, list), { wide: true });
}

function openStudySettings(st) {
  const def = BY_ID[st.id]; let timer;
  const recompute = () => { clearTimeout(timer); timer = setTimeout(() => { saveLayout(); computeStudies([st]); renderLegend(); }, 120); };
  const inputs = h('div', { class: 'form' });
  for (const inp of def.inputs) {
    let ctl;
    if (inp.t === 'source') ctl = h('select', { onchange: (e) => { st.params[inp.k] = e.target.value; recompute(); } }, ...['close', 'open', 'high', 'low', 'hl2', 'hlc3', 'ohlc4'].map((o) => h('option', { value: o, selected: st.params[inp.k] === o }, o)));
    else if (inp.t === 'select') ctl = h('select', { onchange: (e) => { st.params[inp.k] = e.target.value; recompute(); } }, ...inp.opts.map((o) => h('option', { value: o, selected: st.params[inp.k] === o }, o)));
    else if (inp.t === 'bool') ctl = h('input', { type: 'checkbox', checked: !!st.params[inp.k], onchange: (e) => { st.params[inp.k] = e.target.checked; recompute(); } });
    else ctl = h('input', { type: 'number', value: st.params[inp.k], step: inp.step || (inp.t === 'int' ? 1 : 0.01), min: inp.min, max: inp.max, oninput: (e) => { const v = parseFloat(e.target.value); if (isFinite(v)) { st.params[inp.k] = v; recompute(); } } });
    inputs.append(h('label', {}, h('span', {}, inp.label), ctl));
  }
  if (!def.inputs.length) inputs.append(h('div', { class: 'muted' }, 'No inputs.'));
  const style = h('div', { class: 'form' });
  for (const out of def.outputs) {
    const sty = outStyle(st, out);
    const set = (k, v) => { st.styles[out.k] = Object.assign(outStyle(st, out), { [k]: v }); restyleStudy(st); };
    style.append(h('label', {}, h('span', {}, h('input', { type: 'checkbox', checked: sty.visible, onchange: (e) => set('visible', e.target.checked) }), ' ', out.label),
      h('span', { class: 'row' }, h('input', { type: 'color', value: sty.color.slice(0, 7), oninput: (e) => set('color', e.target.value) }),
        out.type === 'hist' ? null : h('select', { onchange: (e) => set('w', +e.target.value) }, ...[1, 1.5, 2, 3, 4].map((w) => h('option', { value: w, selected: sty.w === w }, w + 'px'))))));
  }
  const tabs = h('div', { class: 'tabs' });
  const body = h('div', {}, tabs, inputs, style); style.style.display = 'none';
  const tab = (name, el) => h('button', { class: 'tab' + (el === inputs ? ' on' : ''), onclick: (e) => { inputs.style.display = el === inputs ? '' : 'none'; style.style.display = el === style ? '' : 'none'; tabs.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', t === e.currentTarget)); } }, name);
  tabs.append(tab('Inputs', inputs), tab('Style', style));
  body.append(h('div', { class: 'row end' },
    h('button', { class: 'btn', onclick: () => { st.params = defaults(st.id); st.styles = {}; saveLayout(); close(); restyleStudy(st); computeStudies([st]); openStudySettings(st); } }, 'Defaults'),
    h('button', { class: 'btn primary', onclick: () => close() }, 'Done')));
  const close = modal(def.name, body);
}

function selectSymbol(src, sym) {
  // The simulator only has a week of history. Start it with enough candles for studies.
  const iv = L.src === 'demo' && /^SIM:/.test(sym) ? '1m' : L.iv;
  load(src, sym, PROVIDERS[src].intervals.includes(iv) ? iv : '1d');
}

function openSymbolSearch() {
  const results = h('div', { class: 'sym-list' });
  const key = store.get('tdkey', '');
  const q = h('input', { type: 'search', 'aria-label': 'Search symbols', autofocus: true, placeholder: 'Search symbols (e.g. BTC, AAPL, SIM:FAST)', class: 'search', oninput: () => { clearTimeout(t); t = setTimeout(go, 220); } });
  let t, seq = 0;
  const row = (r) => h('button', { class: 'sym-item', onclick: () => { close(); selectSymbol(r.src, r.sym); } },
    h('b', {}, /^DEX:/.test(r.sym) ? (r.name || '').split(' · ')[0] : r.sym), h('span', { class: 'muted small ell' }, /^DEX:/.test(r.sym) ? (r.name || '').split(' · ').slice(1).join(' · ') + ' · ' + r.sym.split(':')[2].slice(0, 6) + '…' : r.name || ''), h('span', { class: 'tag' }, (r.ex || srcTag(r.src)) + (r.type ? ' · ' + r.type : '')));
  const go = async () => {
    const s = q.value.trim(); const my = ++seq; results.innerHTML = '';
    if (!s) { results.append(h('div', { class: 'cat' }, 'Watchlist'), ...L.watch.map((w) => row({ ...w, name: '', ex: srcTag(w.src, w.sym) }))); return; }
    results.append(h('div', { class: 'muted pad' }, 'Searching…'));
    if (SERVER) {
      const rs = await PROVIDERS.nec.search(s).catch((e) => { toast(e.message); return []; }); if (my !== seq) return; results.innerHTML = '';
      const groups = {}; for (const r of rs) (groups[r.type || 'Other'] ||= []).push(r);
      for (const [g, list] of Object.entries(groups)) results.append(h('div', { class: 'cat' }, g), ...list.map(row));
      if (!rs.length) results.append(h('div', { class: 'muted pad' }, 'No results. Type an exact symbol and press Enter (e.g. VOW3.DE, 4751.JP, BTCUSDT, SIM:FAST).'));
      return;
    }
    const [cr, st, sm, dx] = /^SIM:/i.test(s)
      ? [[], [], await PROVIDERS.sim.search(s), []]
      : await Promise.all([PROVIDERS.bn.search(s).catch(() => []), PROVIDERS.td.search(s, key).catch(() => []), PROVIDERS.sim.search(s), s.length >= 2 ? PROVIDERS.dx.search(s) : []]);
    if (my !== seq) return; results.innerHTML = '';
    if (sm.length) results.append(h('div', { class: 'cat' }, 'Simulated markets (work offline, high speed)'), ...sm.map(row));
    if (dx.length) results.append(h('div', { class: 'cat' }, 'Meme coins · DEX pools (real, on-chain, deepest first)'), ...dx.map(row));
    const stocks = st.length ? [h('div', { class: 'cat' }, 'Stocks, ETFs, FX · Twelve Data' + (key ? '' : ' (needs a free key to load charts)')), ...st.map(row)] : [];
    const crypto = cr.length ? [h('div', { class: 'cat' }, 'Crypto · Binance'), ...cr.map(row)] : [];
    const cryptoFirst = cr.length && cr[0].sym.startsWith(s.toUpperCase()) && (!st.length || st[0].type !== 'Common Stock' || cr[0].sym === s.toUpperCase() + 'USDT');
    results.append(...(cryptoFirst ? [...crypto, ...stocks] : [...stocks, ...crypto]));
    if (!st.length && !cr.length && !sm.length && !dx.length) results.append(h('div', { class: 'muted pad' }, 'No matches. Check your connection or type an exact symbol and press Enter.'));
  };
  q.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const raw = q.value.trim(), s = raw.toUpperCase(); if (!s) return;
    close();
    if (/^DEX:/i.test(raw)) return load(SERVER ? 'nec' : 'dx', raw, L.iv);
    if (/^SIM:/.test(s)) return selectSymbol(SERVER ? 'nec' : 'sim', s);
    if (SERVER) return load('nec', s, L.iv);
    const crypto = /(USDT|USDC|BTC|ETH|EUR)$/.test(s) && s.length > 5;
    load(crypto ? 'bn' : 'td', s, L.iv);
  });
  const csvFile = h('input', { 'aria-label': 'CSV file', type: 'file', accept: '.csv,.txt,text/csv', onchange: (e) => { const f = e.target.files[0]; if (!f) return; const r = new FileReader(); r.onload = () => importCSV(f.name.replace(/\.(csv|txt)$/i, ''), r.result); r.readAsText(f); } });
  const paste = h('textarea', { 'aria-label': 'Paste CSV data', placeholder: 'Date,Open,High,Low,Close,Volume\n2026-11-20,352.87,354.34,340.56,342.56,80464200' });
  const nameIn = h('input', { 'aria-label': 'Imported symbol name', type: 'text', placeholder: 'Name' });
  const importCSV = async (name, text) => { try { const bars = await PROVIDERS.csv.add(name, text); close(); toast(bars.length + ' bars imported'); load('csv', name, '1d'); } catch (e) { toast(e.message, 5000); } };
  const csvBox = h('details', { class: 'csv' }, h('summary', {}, 'Import CSV (any broker/Yahoo/Stooq export)'),
    h('div', { class: 'form' }, csvFile, paste, h('div', { class: 'row' }, nameIn, h('button', { class: 'btn primary', onclick: () => importCSV(nameIn.value.trim() || 'CSV', paste.value) }, 'Chart it'))));
  const demoBtn = h('button', { class: 'btn', onclick: () => { close(); load('demo', 'AAPL', '1d'); } }, 'Offline demo (AAPL)');
  const replayBox = SERVER ? (() => {
    const sym = h('input', { type: 'text', placeholder: 'Symbol, e.g. BTCUSDT', value: L.sym.startsWith('BINANCE:') ? L.sym : '' }), iv = h('select', {}, ...['1m', '5m', '15m', '1h', '1d'].map((x) => h('option', { value: x }, x))), sp = h('input', { type: 'number', value: 20, min: 1, max: 2000 });
    return h('details', { class: 'csv' }, h('summary', {}, 'Replay real history at high speed (for agent backtests)'), h('div', { class: 'form' },
      h('label', {}, h('span', {}, 'Symbol'), sym), h('label', {}, h('span', {}, 'Bar interval'), iv), h('label', {}, h('span', {}, 'Bars per second'), sp),
      h('button', { class: 'btn primary', onclick: async () => { try { const r = await api('POST', '/api/replay', { symbol: sym.value, interval: iv.value, speed: +sp.value, bars: 3000 }); close(); toast('Replay running as ' + r.id); load('nec', r.id, iv.value); } catch (e) { toast(e.message, 5000); } } }, 'Start replay')));
  })() : null;
  const close = modal('Symbol search', h('div', {}, q,
    h('div', { class: 'muted small' }, 'Choose a symbol below or search online. SIM:FAST and the AAPL demo work offline.'),
    results, h('div', { class: 'row', style: 'margin-top:10px' }, demoBtn), replayBox, csvBox),
    { wide: true, onClose: () => { clearTimeout(t); seq++; } });
  go();
}

function dataModeBox() {
  const box = h('div', { class: 'modebox' }, h('div', { class: 'muted small' }, 'Loading data mode…'));
  const draw = async () => {
    try {
      const [m, who] = await Promise.all([api('GET', '/api/mode'), api('GET', '/api/whoami')]);
      const ib = who.owner ? await api('GET', '/api/ibkr').catch(() => null) : null;
      box.innerHTML = '';
      const btn = (mode, label) => h('button', { class: 'btn small' + (m.mode === mode ? ' primary' : ''), disabled: !who.owner || (mode === 'live' && m.live.locked), title: !who.owner ? 'Owner key required' : mode === 'live' && m.live.locked ? m.live.reason : '', onclick: async () => { try { await api('POST', '/api/mode', { mode }); toast('Data mode: ' + mode); draw(); load(); } catch (e) { toast(e.message, 5000); } } }, label);
      const keyIn = h('input', { type: 'password', autocomplete: 'off', 'aria-label': 'Owner key', placeholder: 'Server owner key', value: ownerKey.get(), style: 'width:220px' });
      box.append(h('label', {}, h('span', {}, 'Owner key'), h('span', { class: 'row' }, keyIn, h('button', { class: 'btn small', onclick: () => { ownerKey.set(keyIn.value.trim()); toast(keyIn.value.trim() ? 'Owner key saved in this browser' : 'Owner key removed'); draw(); } }, 'Save'))),
        h('p', { class: 'muted small' }, who.owner ? 'Owner access enabled. Clear the field and save to remove the key from this browser.' :
          (ownerKey.get() ? 'Key not recognized. ' : '') + 'Owner controls require the key in data/secrets.json or the configured NEC_OWNER_KEY. Save it only in a trusted browser.'),
        ...(who.halted ? [h('p', {}, h('button', { class: 'btn small primary', disabled: !who.owner, onclick: async () => { try { await api('POST', '/api/resume', {}); toast('Global kill switch released'); draw(); } catch (e) { toast(e.message, 5000); } } }, 'Release global kill switch'), h('span', { class: 'muted small' }, ' ' + who.halted))] : []));
      box.append(h('label', {}, h('span', {}, 'Stock data mode'), h('span', { class: 'row' }, btn('delayed', 'Delayed (free)'), btn('live', m.live.locked ? '🔒 Live' : 'Live'))),
        h('p', { class: 'muted small' }, m.live.locked ? 'Live is locked: ' + m.live.reason : 'Live available through Interactive Brokers (real-time needs IBKR market data subscriptions; without them IBKR sends delayed prices).'),
        ib ? h('p', { class: 'muted small' }, `IBKR gateway: ${ib.configured ? (ib.gateway.authenticated ? 'logged in' : ib.gateway.reachable ? 'reachable, not logged in' : 'not reachable') : 'not configured'} · Order routing: ${ib.trading.toUpperCase()}. ${ib.note}`) : h('p', { class: 'muted small' }, who.owner ? 'Gateway status unavailable.' : 'Only the owner can change data mode or view gateway details.'));
    } catch (e) { box.innerHTML = ''; box.append(h('div', { class: 'muted small' }, 'Could not read data mode: ' + e.message)); }
  };
  draw(); return box;
}

// One click: check GitHub, install, restart. The server updates its own folder (owner key needed);
// the standalone file can only fetch the newest copy for you to open instead.
function updatesBox() {
  const status = h('p', { class: 'muted small' }), btn = h('button', { class: 'btn small primary' }, 'Check for updates');
  const box = h('div', { class: 'modebox' }, h('div', { class: 'row' }, btn), status);
  const say = (text) => { status.textContent = text; };
  const done = (text) => { say(text); btn.disabled = false; btn.textContent = 'Check for updates'; };
  const busy = (text) => { say(text); btn.disabled = true; btn.textContent = 'Working…'; };
  if (SERVER) {
    Promise.all([api('GET', '/api/update'), api('GET', '/api/whoami')]).then(([u, who]) => {
      const cur = u.current;
      say(cur ? `Running ${cur.short} from ${new Date(cur.date).toLocaleDateString()} · ${cur.subject}` : `Version ${u.version}`);
      if (!u.enabled) { btn.disabled = true; btn.title = 'Updates are turned off on this server (NEC_UPDATES=off)'; }
      else if (!who.owner) { btn.disabled = true; btn.title = 'Owner key required (Data → Owner key)'; }
    }).catch((e) => say('Could not read the version: ' + e.message));
    btn.onclick = async () => {
      busy('Checking GitHub…');
      let r, before;
      try { before = (await api('GET', '/api/health')).started; r = await api('POST', '/api/update', {}); }
      catch (e) { return done(e.message); }
      if (!r.updated) return done(r.blocked || 'You have the newest version.');
      const what = `Updated to ${r.latest?.short || 'the newest version'}${r.behind ? ` (${r.behind} change${r.behind > 1 ? 's' : ''})` : ''}.${r.stashed ? ' ' + r.stashed : ''}`;
      if (!r.restarting) return done(`${what} ${r.note || ''}`);
      busy(`${what} Restarting the server…`);
      for (let i = 0; i < 120; i++) {
        await new Promise((ok) => setTimeout(ok, 500));
        const hl = await api('GET', '/api/health').catch(() => null);
        if (hl && hl.started !== before) { location.reload(); return; }
      }
      done(`${what} The server did not come back. Start it again with: node server/server.mjs`);
    };
  } else {
    const mine = document.querySelector('meta[name="nec-build"]')?.content;
    say(mine ? `Standalone chart, build ${mine}` : 'Standalone chart');
    btn.onclick = async () => {
      busy('Checking GitHub…');
      try {
        const html = await (await fetch('https://raw.githubusercontent.com/ckrickie/notenoughcharts/main/docs/index.html', { cache: 'no-store' })).text();
        const latest = html.match(/<meta name="nec-build" content="([0-9a-f]+)">/)?.[1];
        if (!latest) return done('Could not read the version on GitHub.');
        if (latest === mine) return done('You have the newest version.');
        const a = h('a', { href: URL.createObjectURL(new Blob([html], { type: 'text/html' })), download: 'index.html' });
        document.body.append(a); a.click(); a.remove();
        done(`Build ${latest} was saved to your downloads. Open that index.html instead of this file.`);
      } catch (e) { done('GitHub is not reachable right now.'); }
    };
  }
  return box;
}

function openSettings() {
  const st = L.settings;
  const apply = (rebuild) => { saveLayout(); chart.applyOptions(chartOptions()); if (rebuild) { rebuildMainSeries(); rebuildAllStudies(); computeStudies(); } document.documentElement.dataset.theme = st.theme; renderLegend(); updateLegendValues(); };
  const sel = (k, opts, rebuild) => h('select', { onchange: (e) => { st[k] = e.target.value; apply(rebuild); } }, ...opts.map(([v, l]) => h('option', { value: v, selected: st[k] === v }, l)));
  const chk = (k, rebuild) => h('input', { type: 'checkbox', checked: !!st[k], onchange: (e) => { st[k] = e.target.checked; apply(rebuild); } });
  const col = (k) => h('input', { type: 'color', value: st[k], oninput: (e) => { st[k] = e.target.value; clearTimeout(col.t); col.t = setTimeout(() => apply(true), 80); } });
  const keyIn = h('input', { type: 'password', value: store.get('tdkey', ''), placeholder: 'Free API key', onchange: (e) => { store.set('tdkey', e.target.value.trim()); toast('Key saved in this browser'); } });
  const layoutTxt = h('textarea', { placeholder: 'Paste a layout JSON here to import' });
  const perf = S.perf;
  const body = h('div', { class: 'form' },
    h('div', { class: 'cat' }, 'Appearance'),
    h('label', {}, h('span', {}, 'Theme'), sel('theme', [['dark', 'Dark'], ['light', 'Light']], true)),
    h('label', {}, h('span', {}, 'Up / down color'), h('span', { class: 'row' }, col('up'), col('down'))),
    h('label', {}, h('span', {}, 'Grid lines'), chk('grid')),
    h('label', {}, h('span', {}, 'Last price line'), chk('priceLine', true)),
    h('label', {}, h('span', {}, 'Indicator values in legend'), chk('legendValues')),
    h('div', { class: 'cat' }, 'Scale & time'),
    h('label', {}, h('span', {}, 'Price scale'), sel('scale', [['normal', 'Regular'], ['log', 'Logarithmic'], ['percent', 'Percent'], ['indexed', 'Indexed to 100']])),
    h('label', {}, h('span', {}, 'Magnet (snap crosshair & drawings to OHLC)'), chk('magnet')),
    h('label', {}, h('span', {}, 'Time zone'), sel('tz', [['exchange', 'Exchange / UTC'], ['local', 'My local time (crypto)']])),
    h('label', {}, h('span', {}, 'Right margin (bars)'), h('input', { type: 'number', min: 0, max: 100, value: st.rightOffset, onchange: (e) => { st.rightOffset = +e.target.value || 0; apply(); } })),
    h('div', { class: 'cat' }, 'Data'),
    SERVER ? dataModeBox() : null,
    h('label', {}, h('span', {}, h('span', {}, 'Twelve Data key '), h('a', { href: 'https://twelvedata.com/pricing', target: '_blank', rel: 'noopener' }, '(free)')), keyIn),
    h('label', {}, h('span', {}, 'Refresh stock intraday every 60s (uses API credits)'), chk('tdPoll')),
    h('p', { class: 'muted small' }, 'Crypto streams live from Binance (no key). Stocks, ETFs and FX come from Twelve Data. The free plan gives 800 requests a day and mostly covers US listings. Data is cached in your browser, so revisits load instantly.'),
    h('div', { class: 'cat' }, 'Layout'),
    h('div', { class: 'row wrap' },
      h('button', { class: 'btn', onclick: async () => { try { await navigator.clipboard.writeText(JSON.stringify(L)); toast('Layout copied'); } catch (e) { layoutTxt.value = JSON.stringify(L); toast('Copy the text below'); } } }, 'Copy layout'),
      h('button', { class: 'btn', onclick: () => { try { const n = JSON.parse(layoutTxt.value); if (!n.studies) throw 0; L = Object.assign(DEFAULT_LAYOUT(), n); saveLayout(); location.reload(); } catch (e) { toast('Not a valid layout'); } } }, 'Import layout'),
      h('button', { class: 'btn danger', onclick: () => { L = DEFAULT_LAYOUT(); saveLayout(); location.reload(); } }, 'Reset everything')),
    layoutTxt,
    h('div', { class: 'cat' }, 'Updates'),
    updatesBox(),
    h('div', { class: 'cat' }, 'Performance'),
    h('p', { class: 'muted small mono' }, `Startup to first chart: ${perf.firstPaint ? perf.firstPaint.toFixed(0) + ' ms' : '—'} · Last indicator compute: ${perf.compute?.toFixed(1) ?? '—'} ms (${engine.w ? 'Web Worker' : 'main thread'}) · Draw: ${perf.apply?.toFixed(1) ?? '—'} ms · ${S.bars.length} bars · ${L.studies.length} studies`),
    h('p', { class: 'muted small' }, h('a', { href: 'https://github.com/ckrickie/notenoughcharts', target: '_blank', rel: 'noopener' }, 'Source on GitHub'), ' · MIT license · Charts by ', h('a', { href: 'https://www.tradingview.com/lightweight-charts/', target: '_blank', rel: 'noopener' }, 'TradingView Lightweight Charts™'), ' (Apache 2.0)'));
  modal('Settings', body, { wide: true });
}

// ------------------------------------------------------------------ watchlist
function renderWatch() {
  const list = $('#watchList'); if (!list) return; list.innerHTML = '';
  L.watch.forEach((w, i) => {
    const active = w.src === L.src && w.sym === L.sym;
    const name = w.name || w.sym.replace(/^(BINANCE|STOOQ|TD|FH):/, ''), source = srcTag(w.src, w.sym);
    const select = h('button', { class: 'w-select', 'aria-current': String(active), onclick: () => {
      selectSymbol(w.src, w.sym);
      if (window.innerWidth < 900) { toggleWatch(false); $('#watchBtn').focus(); }
      else list.querySelectorAll('.w-select')[i]?.focus();
    } },
      h('span', { class: 'ell' }, h('b', {}, name), h('span', { class: 'muted small' }, source)),
      h('span', { class: 'w-px', 'data-w': i }));
    const remove = h('button', { class: 'w-x icon-btn', title: 'Remove', 'aria-label': 'Remove ' + name + ' · ' + source, html: icon.x, onclick: () => {
      L.watch.splice(i, 1); saveLayout(); renderWatch();
      (list.querySelectorAll('.w-select')[Math.min(i, L.watch.length - 1)] || $('#addWatch')).focus();
    } });
    list.append(h('div', { class: 'w-row' + (active ? ' on' : '') }, select, remove));
  });
  refreshWatchPrices();
}
async function refreshWatchPrices() {
  const token = S.loadToken, local = localChart();
  const bn = local ? [] : L.watch.filter((w) => w.src === 'bn').map((w) => w.sym);
  let tk = {}; if (bn.length && !S.blocked) try { tk = await PROVIDERS.bn.tickers(bn); } catch (e) {}
  let nq = {};
  if (SERVER && L.src === 'nec') {
    const syms = L.watch.filter((w) => w.src === 'nec' && (!local || localSymbol(w.sym))).map((w) => w.sym);
    if (syms.length) try {
      const j = await api('GET', '/api/quote?symbols=' + encodeURIComponent(syms.join(',')));
      for (const x of j.quotes || [j]) if (!x.error) nq[x.symbol] = x;
    } catch (e) {}
  }
  if (token !== S.loadToken) return;
  L.watch.forEach(async (w, i) => {
    const el = document.querySelector(`[data-w="${i}"]`); if (!el) return;
    let q = w.src === 'bn' ? tk[w.sym] : null;
    if (w.src === 'nec' && nq[w.sym]) { const x = nq[w.sym], b = w.sym === L.sym && S.bars.length > 1 ? S.bars[S.bars.length - 2].close : null; q = { last: x.last, chg: b ? (x.last / b - 1) * 100 : 0 }; }
    if (w.src === 'demo') {
      const { bars } = await PROVIDERS.demo.load(w.sym, '1d'), n = bars.length;
      q = { last: bars[n - 1].close, chg: (bars[n - 1].close / bars[n - 2].close - 1) * 100 };
    }
    // Don't start background simulations just to populate the offline watchlist.
    if (w.src === 'sim' && L.src === 'sim') {
      const m = PROVIDERS.sim.market(w.sym), b = m.bars(86400, 2);
      q = { last: m.quote.last, chg: b.length > 1 ? (m.quote.last / b[0].close - 1) * 100 : 0 };
    }
    if (!q && !local) q = await lastFromCache(w.src, w.sym, '1d');
    if (q) el.innerHTML = `<span>${fmt(q.last, precisionFor(q.last))}</span><span class="${q.chg >= 0 ? 'up' : 'down'} small">${q.chg >= 0 ? '+' : ''}${q.chg.toFixed(2)}%</span>`;
    else el.textContent = local && w.src !== 'sim' && !localSymbol(w.sym) ? 'Needs network' : '—';
  });
}
function toggleWatch(force) {
  const on = force ?? !document.body.classList.contains('watch-open');
  document.body.classList.toggle('watch-open', on);
  $('#watchBtn').setAttribute('aria-expanded', String(on));
  store.set('watchOpen', on); setTimeout(positionLegends, 50);
  if (on) refreshWatchPrices();
}

// ------------------------------------------------------------------ misc UI
function toast(msg, ms = 2500) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), ms); }
function status(html) { const s = $('#status'); s.innerHTML = html ? '⚠️ ' + html : ''; s.classList.toggle('show', !!html); }
function snapshot() {
  const cv = chart.takeScreenshot(true);
  const url = cv.toDataURL('image/png');
  if (inFrame()) { modal('Snapshot', h('div', {}, h('p', { class: 'muted small' }, 'Long-press or right-click the image to save it.'), h('img', { src: url, style: 'width:100%;border-radius:6px' }))); return; }
  const a = h('a', { href: url, download: `${L.sym}_${L.iv}.png` }); document.body.append(a); a.click(); a.remove();
}

function buildUI() {
  document.documentElement.dataset.theme = L.settings.theme;
  $('#symBtn').onclick = openSymbolSearch;
  $('#indBtn').onclick = openIndicators;
  $('#setBtn').onclick = openSettings;
  $('#snapBtn').onclick = snapshot;
  $('#watchBtn').onclick = () => toggleWatch();
  trade = createTrade({ fx: (c, b) => c === b ? 1 : /^(USD|USDT|USDC|FDUSD)$/.test(c) && b === 'EUR' ? usdEurSync() : 1, h, icon, fmt: (x, d) => fmt(x, d), toast, modal, esc, store, server: SERVER, api, nec: PROVIDERS.nec, getL: () => L, getS: () => S, memes: async () => SERVER ? (await api('GET', '/api/memes')).coins : PROVIDERS.sim.memes().list(),
    realMemes: async (kind, network) => kind === 'pump' ? (await api('GET', `/api/pump/feed?sort=${network}&limit=40`)).coins : kind === 'binance' ? (SERVER ? (await api('GET', '/api/memes/binance')).coins : await binanceMemes())
      : SERVER ? (await api('GET', `/api/dex/${kind}?network=${network}`)).pools : await (async () => { const r = await usdToEur(); return (await (kind === 'new' ? dexClient.newPools(network) : dexClient.trending(network))).map((p) => ({ ...p, liquidityEUR: p.liquidityUsd == null ? null : Math.round(p.liquidityUsd * r), mcapEUR: p.mcap == null ? null : Math.round(p.mcap * r) })); })(), onLocalFill: (f) => { if (f.symbol.startsWith('MEME:')) try { PROVIDERS.sim.market(f.symbol).onTrade(f.side, f.qty * f.price); } catch (e) {} }, getMain: () => mainSeries, load: (src, sym, iv) => load(src, sym, iv || (PROVIDERS[src].intervals.includes(L.iv) ? L.iv : '1m')), lastQuote: () => S.lastQuote || (S.bars.length ? (() => { const b = S.bars[S.bars.length - 1]; return { symbol: L.sym, last: b.close, bid: b.close, ask: b.close, time: b.time, ccy: S.meta.currency || 'USD' }; })() : null) });
  for (const b of $('#sideTabs').children) b.onclick = () => { trade.setTab(b.dataset.tab); if (!document.body.classList.contains('watch-open')) toggleWatch(true); };
  $('#tradeBtn').onclick = () => { trade.setTab('trade'); toggleWatch(true); };
  $('#addWatch').onclick = () => { if (L.watch.some((w) => w.src === L.src && w.sym === L.sym) || L.src === 'csv') return toast('Already in the watchlist'); L.watch.push({ src: L.src, sym: L.sym, ...(/^DEX:/.test(L.sym) ? { name: dispSym() } : {}) }); saveLayout(); renderWatch(); toast(dispSym() + ' added'); };
  const typeSel = $('#typeSel'); for (const [v, l] of CHART_TYPES) typeSel.append(h('option', { value: v }, l));
  typeSel.onchange = () => { L.type = typeSel.value; saveLayout(); rebuildMainSeries(); };
  const tb = $('#tools');
  for (const t of TOOLS) tb.append(h('button', { class: 'tool' + (t.id === 'cursor' ? ' on' : ''), 'data-tool': t.id, title: t.label, 'aria-label': t.label, 'aria-pressed': String(t.id === S.tool), onclick: () => setTool(S.tool === t.id ? 'cursor' : t.id) }, t.icon));
  tb.append(h('span', { class: 'tsep' }),
    h('button', { class: 'tool', id: 'stickyTool', title: 'Keep drawing tool active', 'aria-label': 'Keep drawing tool active', 'aria-pressed': 'false', onclick: (e) => {
      const btn = e.currentTarget;
      btn.setAttribute('aria-pressed', String(btn.classList.toggle('on')));
    } }, '🔒'),
    h('button', { class: 'tool', id: 'delDraw', title: 'Delete selected drawing', 'aria-label': 'Delete selected drawing', onclick: deleteSelected }, '🗑'),
    h('button', { class: 'tool', title: 'Remove all drawings', 'aria-label': 'Remove all drawings', onclick: () => { if (!drawings.items.length) return; drawings.set([]); saveDrawings(); toast('Drawings cleared'); } }, '⌫'));
  document.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.isComposing || e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.target.closest('input,textarea,select,dialog,[contenteditable]')) return;
    if (e.key === 'Escape') setTool('cursor');
    if ((e.key === 'Delete' || e.key === 'Backspace') && drawings.selected >= 0) deleteSelected();
    if (e.key === '/') { e.preventDefault(); openSymbolSearch(); }
    if (e.key === 'i') openIndicators();
    if (e.key === 'b') book?.toggle();
  });
  new ResizeObserver(() => positionLegends()).observe($('#chartWrap'));
  if (store.get('watchOpen', window.innerWidth >= 1100)) document.body.classList.add('watch-open');
  $('#watchBtn').setAttribute('aria-expanded', String(document.body.classList.contains('watch-open')));
  setInterval(() => { if (document.body.classList.contains('watch-open') && !document.hidden) refreshWatchPrices(); }, 30000);
}

// ------------------------------------------------------------------ boot
function boot() {
  if (!LC) { status('The chart engine failed to load.'); return; }
  engine.init(); buildUI(); createChart(); bindDrawingPointer();
  for (const st of L.studies) createStudyView(st);
  layoutPanes(); renderLegend();
  trade.render(); trade.start();
  book = createBook({ h, fmt, getL: () => L, getS: () => S, lastQuote: () => S.lastQuote, api, server: !!SERVER, dexClient, toast,
    eurOf: (x, c) => (c === 'EUR' ? x : /^(USD|USDT|USDC|FDUSD)$/.test(c) ? x * usdEurSync() : null),
    prefill: (o) => { trade.prefill(o); toggleWatch(true); toast(`${o.side === 'buy' ? 'Buy' : 'Sell'} limit @ ${o.price} — set the size and send`); }, myOrders: (sym) => trade.myOrders(sym) });
  $('#bookBtn').onclick = () => book.toggle(); book.init();
  orderflow = createOrderflow({ h, fmt, toast, getL: () => L, getS: () => S, saveLayout, api, server: !!SERVER, timeToLogical, ivSec, restyle: rebuildMainSeries, addStudy: (id) => { if (!L.studies.some((x) => x.id === id)) addStudy(id); } });
  orderflow.onMainSeries(mainSeries); if (orderflow.dims()) rebuildMainSeries();
  $('#flowBtn').onclick = (e) => orderflow.openMenu(e.currentTarget);
  if (SERVER) { $('#replayBtn').style.display = ''; $('#replayBtn').onclick = openTickReplay; }
  if (L.src === 'csv') { L.src = 'demo'; L.sym = 'AAPL'; L.iv = '1d'; }
  if (SERVER) { const map = (w) => w.src === 'bn' ? { src: 'nec', sym: 'BINANCE:' + w.sym } : w.src === 'td' ? { src: 'nec', sym: 'TD:' + w.sym } : w.src === 'sim' || w.src === 'dx' ? { ...w, src: 'nec' } : w; Object.assign(L, map(L)); L.watch = L.watch.map(map); }
  load();
  // pane separator drags change pane heights; keep pane legends aligned
  $('#chart').addEventListener('pointerup', () => setTimeout(positionLegends, 30));
}
boot();
window.NEC = { L, S, engine, live: onLiveBar, tick: onLiveTick, get trade() { return trade; }, get book() { return book; }, get orderflow() { return orderflow; }, get chart() { return chart; }, addStudy, removeStudy, load, setTool };
