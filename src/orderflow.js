// Order-flow layer on the main chart: footprint, liquidity heatmap, options-implied cone and Monte Carlo paths.
//
//   Footprint   Binance: every aggregate trade with its aggressor side (websocket + REST backfill by trade id).
//               US tick replay: SIP prints classified by Lee-Ready on the server, point in time.
//   Heatmap     Binance spot book rebuilt locally from a 5000-level snapshot + the 100 ms diff stream (update-id
//               sequenced, re-synced on any gap), sampled once a second. Only from the moment it is switched on:
//               there is no free historical L2.
//   Cone / MC   Deribit ATM implied vol per expiry (BTC, ETH, SOL, XRP, AVAX, TRX, HYPE), total-variance interpolated.
//               Everything else: EWMA realized vol of the loaded bars, labelled as such. Zero drift: no direction.
import { TradeStore, Footprint, LocalBook, niceRow, atmTermStructure, volAt, realizedVol, lognQuantile, mcLogPaths, deribitBook } from './flow.js';

const BN_WS = 'wss://data-stream.binance.vision/stream?streams=';
const BN_REST = 'https://data-api.binance.vision/api/v3/';
const DERIBIT = 'https://www.deribit.com/api/v2/public/';
const YEAR = 365 * 86400;
const QUOTES = /(USDT|USDC|FDUSD|EUR|BTC|ETH|BNB|TRY|BRL|JPY)$/;

export function createOrderflow({ h, fmt, toast, getL, getS, saveLayout, api, server, timeToLogical, ivSec, restyle, addStudy }) {
  const cfg = () => (getL().of ||= { fp: false, hm: false, cone: false, mc: false, ratio: 3, row: 0, horizon: 60 });
  const S = { gen: 0, series: null, chart: null, req: null, store: new TradeStore(), idLo: Infinity, idHi: -Infinity, fp: null, fpKey: '', book: new LocalBook(), cols: [], img: null, imgDirty: true,
    hmRow: 0, status: {}, backfill: null, ws: null, wsKey: '', vol: null, mcPaths: null, mcKey: '', replay: null, timers: [] };

  // ---------------------------------------------------------------- which data this symbol has
  const bnSym = () => { const L = getL(); if (L.src === 'bn') return L.sym.toUpperCase(); return /^BINANCE:/.test(L.sym) ? L.sym.slice(8) : null; };
  const replaySym = () => { const s = getL().sym; return server && /^REPLAY:.*T$/.test(s) ? s : null; };
  const baseCoin = () => { const b = bnSym(); return b ? b.replace(QUOTES, '') : null; };
  const sec = () => ivSec(getL().iv);

  // ---------------------------------------------------------------- primitive (drawn inside the chart's render loop)
  const prim = {
    attached({ chart, series, requestUpdate }) { S.chart = chart; S.series = series; S.req = requestUpdate; },
    detached() { S.series = null; },
    updateAllViews() {},
    paneViews() { return this._v ||= [
      { zOrder: () => 'bottom', renderer: () => ({ draw: (t) => safe(() => drawHeatmap(t)) }) },
      { zOrder: () => 'normal', renderer: () => ({ draw: (t) => safe(() => { drawCone(t); drawFootprint(t); }) }) },
    ]; },
  };
  const safe = (f) => { try { f(); } catch (e) { if (!safe.warned) { safe.warned = true; console.warn('orderflow draw', e); } } };
  const redraw = () => S.req?.();
  let rafPending = 0; const kick = () => { if (!rafPending) rafPending = requestAnimationFrame(() => { rafPending = 0; redraw(); }); };

  const ts = () => S.chart.timeScale();
  const xOfIdx = (i) => ts().logicalToCoordinate(i);
  // the chart maps whole bar indexes only; a time inside a bar is interpolated from the bar's left edge
  const xOfTime = (t) => { const l = timeToLogical(t), i = Math.floor(l), a = ts().logicalToCoordinate(i), b = ts().logicalToCoordinate(i + 1); return a == null || b == null ? null : a + (l - i - 0.5) * (b - a); };
  const yOf = (p) => S.series.priceToCoordinate(p);
  const visible = () => { const r = ts().getVisibleLogicalRange(); return r ? [Math.max(0, Math.floor(r.from) - 1), Math.ceil(r.to) + 1] : null; };
  const pricePerPx = () => { const a = S.series.coordinateToPrice(0), b = S.series.coordinateToPrice(100); return a == null || b == null ? null : Math.abs(a - b) / 100; };
  const fmtQ = (x) => x >= 1e6 ? (x / 1e6).toFixed(1) + 'M' : x >= 1e4 ? (x / 1e3).toFixed(0) + 'k' : x >= 1000 ? (x / 1e3).toFixed(1) + 'k' : x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x >= 1 ? x.toFixed(2) : x >= 0.01 ? x.toPrecision(2).replace(/^0\./, '.') : x > 0 ? '<.01' : '0';

  // ---------------------------------------------------------------- footprint
  function fpRow(bars, sp) {
    const c = cfg(); if (c.row > 0) return c.row;
    const ppx = pricePerPx(); if (!ppx) return null;
    const last = bars[bars.length - 1]?.close || 1, tick = 10 ** (Math.floor(Math.log10(last)) - 5);
    // wide bars: ≥ 13 px per row so the numbers fit; narrow bars: ~5 px rows for the mini profile
    return niceRow(ppx * (sp >= 62 ? 13 : 5), tick);
  }
  function footprintFor(sc, row) {
    if (replaySym()) return S.replay?.fp && S.replay.key === sc + '|' + row ? S.replay.fp : (pollReplay(sc, row), S.replay?.fp || null);
    if (!bnSym() || !S.store.n) return null;
    const key = sc + '|' + row; if (S.fpKey !== key) { S.fp = new Footprint(sc, row); S.fpKey = key; }
    S.fp.feed(S.store); S.fp.from = Math.ceil(S.store.first / sc) * sc; // bars that started before the first trade we hold are partial
    return S.fp;
  }
  function drawFootprint(target) {
    if (!cfg().fp || !S.series) return;
    const bars = getS().bars, vis = visible(); if (!bars.length || !vis) return;
    const sc = sec(); if (sc > 4 * 3600) { S.status.fp = 'footprint: use an interval of 4h or less'; return; }
    const x0 = xOfIdx(vis[0]), x1 = xOfIdx(vis[0] + 1); if (x0 == null || x1 == null) return;
    const sp = Math.abs(x1 - x0), row = fpRow(bars, sp); if (!row) return;
    const F = footprintFor(sc, row); if (!F) return; F.ratio = cfg().ratio;
    const rowPx = Math.abs(yOf(0) - yOf(row)) || Math.abs(row / (pricePerPx() || 1));
    const L = getL(), up = L.settings.up, dn = L.settings.down, ratio = cfg().ratio;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      // visible-range max cell for a common colour scale
      const list = []; let maxCell = 0;
      for (let i = vis[0]; i <= Math.min(vis[1], bars.length - 1); i++) { const b = F.get(bars[i].time); if (!b) continue; if (!F.complete(bars[i].time)) continue; list.push([i, b]); if (b.stats.maxCell > maxCell) maxCell = b.stats.maxCell; }
      if (!list.length) return;
      const text = sp >= 62 && rowPx >= 11, cells = sp >= 6;
      const fs = Math.min(11, Math.max(9, rowPx - 3)) | 0, fN = `${fs}px ui-monospace, SFMono-Regular, Menlo, monospace`, fB = 'bold ' + fN; ctx.textBaseline = 'middle';
      for (const [i, b] of list) {
        const st = b.stats, xc = xOfIdx(i); if (xc == null || xc < -sp || xc > mediaSize.width + sp) continue;
        const half = sp * 0.46;
        for (const r of st.rows) {
          const yA = yOf(r.price + row), yB = yOf(r.price); if (yA == null || yB == null) continue;
          const top = Math.min(yA, yB), hh = Math.max(1, Math.abs(yB - yA) - (rowPx > 4 ? 1 : 0));
          if (top > mediaSize.height || top + hh < 0) continue;
          if (text) {
            ctx.globalAlpha = 0.12 + 0.55 * Math.sqrt(r.bid / maxCell); ctx.fillStyle = dn; ctx.fillRect(xc - half, top, half - 0.5, hh);
            ctx.globalAlpha = 0.12 + 0.55 * Math.sqrt(r.ask / maxCell); ctx.fillStyle = up; ctx.fillRect(xc + 0.5, top, half - 0.5, hh);
            ctx.globalAlpha = 1;
            ctx.font = r.sellImb ? fB : fN; ctx.fillStyle = r.sellImb ? '#ff6b7f' : '#d1d4dc'; ctx.textAlign = 'right'; ctx.fillText(fmtQ(r.bid), xc - 3, top + hh / 2);
            ctx.font = r.buyImb ? fB : fN; ctx.fillStyle = r.buyImb ? '#4be3b5' : '#d1d4dc'; ctx.textAlign = 'left'; ctx.fillText(fmtQ(r.ask), xc + 3, top + hh / 2);
          } else if (cells) { // narrow bars: each price row as one cell, colour = who was more aggressive there, strength = volume
            const tot = r.bid + r.ask, d = (r.ask - r.bid) / (tot || 1);
            ctx.globalAlpha = 0.18 + 0.72 * Math.sqrt(tot / (st.maxCell * 2 || 1)) * (0.4 + 0.6 * Math.abs(d));
            ctx.fillStyle = r.buyImb ? '#00e5a0' : r.sellImb ? '#ff3d5a' : d >= 0 ? up : dn; ctx.fillRect(xc - half, top, half * 2, hh);
          }
          if (r === st.poc && (text || sp >= 14)) { ctx.globalAlpha = 1; ctx.strokeStyle = '#ffb300'; ctx.lineWidth = 1; ctx.strokeRect(xc - half + 0.5, top + 0.5, half * 2 - 1, hh - 1); }
        }
        ctx.globalAlpha = 1;
        if (text) { const bar = bars[i], yo = yOf(bar.open), yc = yOf(bar.close), yh = yOf(bar.high), yl = yOf(bar.low), xk = xc - half - 6;
          if (yo != null && yc != null && yh != null && yl != null) { ctx.fillStyle = bar.close >= bar.open ? up : dn; ctx.fillRect(xk, Math.min(yh, yl), 1, Math.abs(yl - yh)); ctx.fillRect(xk - 1.5, Math.min(yo, yc), 4, Math.max(1, Math.abs(yc - yo))); } }
        // stacked imbalances: a stripe on the bar's edge (buy right, sell left)
        for (const [a, z] of st.stackedBuy) { const ya = yOf(z), yb = yOf(a); if (ya != null && yb != null) { ctx.fillStyle = '#00e5a0'; ctx.fillRect(xc + half + 1, Math.min(ya, yb), 2, Math.abs(yb - ya)); } }
        for (const [a, z] of st.stackedSell) { const ya = yOf(z), yb = yOf(a); if (ya != null && yb != null) { ctx.fillStyle = '#ff3d5a'; ctx.fillRect(xc - half - 3, Math.min(ya, yb), 2, Math.abs(yb - ya)); } }
        if (sp >= 26) { // bar delta under the low
          const lowRow = st.rows[0], y = yOf(lowRow.price); if (y != null) { ctx.textAlign = 'center'; ctx.fillStyle = st.delta >= 0 ? up : dn; ctx.font = 'bold 10px ui-monospace, Menlo, monospace'; ctx.fillText((st.delta >= 0 ? '+' : '−') + fmtQ(Math.abs(st.delta)), xc, y + 9); }
        }
      }
      ctx.globalAlpha = 1; ctx.textAlign = 'left';
    });
    S.status.fp = `footprint · rows ${fmt(row)} · ${replaySym() ? 'Lee-Ready classified SIP prints' : 'Binance aggressor side'}${S.backfill ? ' · ' + S.backfill : ''}${text0(sp, rowPx)}`;
  }
  const text0 = (sp, rowPx) => sp < 62 || rowPx < 11 ? ' · zoom in for numbers' : '';

  // ---------------------------------------------------------------- heatmap (resting liquidity over time)
  const CMAP = (() => { // transparent → deep blue → cyan → yellow → orange → white
    const stops = [[0, 0, 0, 0, 0], [0.08, 20, 40, 120, 110], [0.3, 0, 150, 220, 170], [0.55, 240, 230, 50, 200], [0.8, 255, 120, 0, 225], [1, 255, 255, 255, 240]], lut = new Uint8ClampedArray(256 * 4);
    for (let i = 0; i < 256; i++) { const x = i / 255; let k = 1; while (k < stops.length - 1 && stops[k][0] < x) k++; const a = stops[k - 1], b = stops[k], w = (x - a[0]) / (b[0] - a[0] || 1); for (let c = 0; c < 4; c++) lut[i * 4 + c] = a[c + 1] + (b[c + 1] - a[c + 1]) * w; }
    return lut;
  })();
  function sample() {
    if (!cfg().hm || !S.book.ready || !S.book.synced) return;
    const [bb, ba] = S.book.best(); if (!(bb > 0) || !(ba > bb)) return;
    const mid = (bb + ba) / 2; if (!S.hmRow) S.hmRow = niceRow(mid * 0.00005);
    const row = S.hmRow, span = 0.015, k0 = Math.floor(mid * (1 - span) / row), n = Math.ceil(mid * 2 * span / row);
    S.cols.push({ t: Math.floor(Date.now() / 1000), k0, v: S.book.rows(row, k0, n), bb, ba });
    if (S.cols.length > 3600) S.cols.splice(0, S.cols.length - 3600);
    S.imgDirty = true; kick();
  }
  function buildImage(pLo, pHi) {
    const cols = S.cols; if (!cols.length) return null;
    let kmin = Infinity, kmax = -Infinity; for (const c of cols) { kmin = Math.min(kmin, c.k0); kmax = Math.max(kmax, c.k0 + c.v.length - 1); }
    const H = Math.min(4000, kmax - kmin + 1), W = cols.length;
    // colour scale on a log axis between the typical level (median → dark) and the walls (99.5th percentile → white),
    // taken from the latest columns, so ordinary depth stays in the background and only real size lights up
    // only the price range on screen counts: depth near the price is always thicker than far away
    const vals = [], kLo = Math.floor(pLo / S.hmRow), kHi = Math.ceil(pHi / S.hmRow);
    for (const c of cols.slice(-60)) for (let j = Math.max(0, kLo - c.k0); j <= Math.min(c.v.length - 1, kHi - c.k0); j++) if (c.v[j] > 0) vals.push(c.v[j]);
    vals.sort((a, b) => a - b); const med = vals[Math.floor(vals.length * 0.6)] || 1, ref = Math.max(vals[Math.floor(vals.length * 0.995)] || 0, med * 4), lo = Math.log(med), span = Math.max(1e-9, Math.log(ref) - lo);
    const cv = S.img?.canvas?.width === W && S.img.canvas.height === H ? S.img.canvas : Object.assign(document.createElement('canvas'), { width: W, height: H });
    const g = cv.getContext('2d'), im = g.createImageData(W, H), d = im.data;
    for (let x = 0; x < W; x++) { const c = cols[x]; for (let j = 0; j < c.v.length; j++) { const v = c.v[j]; if (!(v > 0)) continue; const y = kmax - (c.k0 + j); if (y < 0 || y >= H) continue; const z = (Math.log(v) - lo) / span; if (z <= 0) continue; const li = Math.min(255, Math.round(255 * z)) * 4, o = (y * W + x) * 4; d[o] = CMAP[li]; d[o + 1] = CMAP[li + 1]; d[o + 2] = CMAP[li + 2]; d[o + 3] = CMAP[li + 3]; } }
    g.putImageData(im, 0, 0);
    return { canvas: cv, kmin, kmax, t0: cols[0].t, t1: cols[cols.length - 1].t + 1, ref };
  }
  function drawHeatmap(target) {
    if (!cfg().hm || !S.series || !S.cols.length) return;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const pTop = S.series.coordinateToPrice(0), pBot = S.series.coordinateToPrice(mediaSize.height); if (pTop == null || pBot == null) return;
      const vkey = Math.round(Math.log(Math.abs(pTop - pBot)) * 8) + '|' + Math.round((pTop + pBot) / 2 / Math.abs(pTop - pBot) * 4);
      if (S.imgDirty || S.imgKey !== vkey) { S.img = buildImage(Math.min(pTop, pBot), Math.max(pTop, pBot)); S.imgDirty = false; S.imgKey = vkey; }
      const I = S.img; if (!I) return;
      const xa = xOfTime(I.t0), xb = xOfTime(I.t1), ya = yOf((I.kmax + 1) * S.hmRow), yb = yOf(I.kmin * S.hmRow);
      if (xa == null || xb == null || ya == null || yb == null) return;
      ctx.imageSmoothingEnabled = false; ctx.globalAlpha = 0.9;
      ctx.drawImage(I.canvas, 0, 0, I.canvas.width, I.canvas.height, xa, ya, Math.max(1, xb - xa), yb - ya);
      ctx.globalAlpha = 1;
      // best bid / ask trail
      ctx.lineWidth = 1;
      for (const [k, col] of [['bb', '#26a69a'], ['ba', '#ef5350']]) { ctx.strokeStyle = col; ctx.beginPath(); let first = true; for (const c of S.cols) { const x = xOfTime(c.t + 0.5), y = yOf(c[k]); if (x == null || y == null) continue; first ? ctx.moveTo(x, y) : ctx.lineTo(x, y); first = false; } ctx.stroke(); }
      // large aggressive trades: one bubble per second and side, area ∝ size
      if (S.store.n) {
        const from = S.store.lower(I.t0), agg = new Map();
        for (let i = from; i < S.store.n; i++) { const k = Math.floor(S.store.t[i]) * 2 + (S.store.s[i] > 0 ? 1 : 0); const a = agg.get(k); if (a) { a.q += S.store.q[i]; a.pq += S.store.q[i] * S.store.p[i]; } else agg.set(k, { q: S.store.q[i], pq: S.store.q[i] * S.store.p[i] }); }
        const sizes = [...agg.values()].map((a) => a.q).sort((a, b) => a - b), cut = sizes[Math.floor(sizes.length * 0.9)] || Infinity, big = sizes[sizes.length - 1] || 1;
        for (const [k, a] of agg) { if (a.q < cut) continue; const x = xOfTime(Math.floor(k / 2) + 0.5), y = yOf(a.pq / a.q); if (x == null || y == null) continue; const r = 2 + 9 * Math.sqrt(a.q / big); ctx.beginPath(); ctx.arc(x, y, r, 0, 7); ctx.fillStyle = k % 2 ? 'rgba(38,166,154,.55)' : 'rgba(239,83,80,.55)'; ctx.fill(); ctx.strokeStyle = 'rgba(255,255,255,.6)'; ctx.stroke(); }
      }
    });
    S.status.hm = `heatmap · rows ${fmt(S.hmRow)} · ${S.cols.length}s recorded · colour 100 % = ${fmtQ(S.img?.ref || 0)} ${bnSym()?.replace(QUOTES, '') || ''}`;
  }

  // ---------------------------------------------------------------- cone + Monte Carlo
  async function loadVol() {
    const gen = S.gen, base = baseCoin(), d = base && deribitBook(base);
    if (d) {
      try {
        const r = await fetch(`${DERIBIT}get_book_summary_by_currency?currency=${d.currency}&kind=option`), j = await r.json();
        const curve = atmTermStructure(j.result || [], d.prefix);
        if (gen !== S.gen) return; if (curve.length) { S.vol = { kind: 'implied', curve, src: `Deribit ${base} options, ATM IV by expiry`, at: Date.now() }; S.mcKey = ''; kick(); return; }
      } catch (e) { if (gen === S.gen) S.status.cone = 'Deribit not reachable: ' + e.message; }
    }
    if (gen !== S.gen) return;
    const bars = getS().bars, closes = bars.slice(-300).map((b) => b.close), sc = sec(), crypto = !!bnSym() || /^(DEX|PUMP|SIM):/.test(getL().sym);
    const iv = realizedVol(closes, sc, 0.94, crypto);
    S.vol = iv > 0 ? { kind: 'realized', curve: [{ T: 1, iv }], src: `realized vol (EWMA of the last ${closes.length} ${getL().iv} bars) — no listed options for this symbol`, at: Date.now(), crypto } : null; S.mcKey = ''; kick();
  }
  const yearsPerBar = () => { const sc = sec(); if (!S.vol || S.vol.kind === 'implied' || S.vol.crypto) return sc / YEAR; return sc >= 86400 ? sc / 86400 / 252 : sc / (252 * 6.5 * 3600); };
  function drawCone(target) {
    const c = cfg(); if (!(c.cone || c.mc) || !S.series || !S.vol) return;
    const bars = getS().bars, n = bars.length; if (!n) return;
    const H = Math.max(5, c.horizon | 0), S0 = bars[n - 1].close, yb = yearsPerBar(), sig = (T) => volAt(S.vol.curve, T);
    const xAt = (k) => xOfIdx(n - 1 + k);
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      if (c.mc) {
        const steps = Math.min(H, 240), stride = H / steps, key = [S.vol.at, H, steps, yb].join('|');
        if (S.mcKey !== key) { S.mcPaths = mcLogPaths((T) => sig(T), yb * stride, steps, 220, 20261208); S.mcKey = key; }
        ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.lineWidth = 1; ctx.strokeStyle = 'rgba(255, 64, 200, 0.10)';
        for (let p = 0; p < 220; p++) { ctx.beginPath(); for (let k = 0; k <= steps; k++) { const x = xAt(k * stride), y = yOf(S0 * Math.exp(S.mcPaths[p * (steps + 1) + k])); if (x == null || y == null) continue; k ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.stroke(); }
        ctx.restore();
      }
      if (c.cone) {
        const band = (z1, z2, fill) => { ctx.beginPath(); for (let k = 0; k <= H; k++) { const T = k * yb, x = xAt(k), y = yOf(lognQuantile(S0, sig(T), T, z1)); if (x != null && y != null) k ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } for (let k = H; k >= 0; k--) { const T = k * yb, x = xAt(k), y = yOf(lognQuantile(S0, sig(T), T, z2)); if (x != null && y != null) ctx.lineTo(x, y); } ctx.closePath(); ctx.fillStyle = fill; ctx.fill(); };
        band(-2, 2, 'rgba(255, 105, 180, 0.08)'); band(-1, 1, 'rgba(255, 105, 180, 0.14)');
        ctx.setLineDash([4, 4]); ctx.strokeStyle = 'rgba(255,255,255,.45)'; ctx.beginPath(); for (let k = 0; k <= H; k++) { const T = k * yb, x = xAt(k), y = yOf(lognQuantile(S0, sig(T), T, 0)); if (x != null && y != null) k ? ctx.lineTo(x, y) : ctx.moveTo(x, y); } ctx.stroke(); ctx.setLineDash([]);
        const T = H * yb, s = sig(T), xe = xAt(H); ctx.font = '10px sans-serif'; ctx.fillStyle = '#ff9fd6'; ctx.textAlign = 'right';
        if (xe != null) for (const [z, lbl] of [[2, '+2σ'], [1, '+1σ'], [-1, '−1σ'], [-2, '−2σ']]) { const p = lognQuantile(S0, s, T, z), y = yOf(p); if (y != null && y > 8 && y < mediaSize.height - 4) ctx.fillText(`${lbl} ${fmt(p)} (${((p / S0 - 1) * 100).toFixed(1)}%)`, Math.min(xe, mediaSize.width - 60) - 2, y - 3); }
        ctx.textAlign = 'left';
      }
      const x0 = xAt(1); if (x0 != null) { ctx.font = '10px sans-serif'; ctx.fillStyle = 'rgba(255,159,214,.9)'; ctx.fillText(`${S.vol.kind === 'implied' ? 'options-implied' : 'realized'} σ ${(sig(H * yb) * 100).toFixed(0)}%/yr · ${H} bars · zero drift — width, not direction`, x0 + 2, 14); }
    });
    S.status.cone = `${S.vol.src}${S.vol.kind === 'implied' ? ' · ' + S.vol.curve.slice(0, 4).map((x) => `${fmtT(x.T)} ${(x.iv * 100).toFixed(0)}%`).join(' · ') : ''}`;
  }
  const fmtT = (T) => { const d = T * 365; return d < 1 ? Math.round(d * 24) + 'h' : d < 60 ? Math.round(d) + 'd' : Math.round(d / 30) + 'mo'; };

  // ---------------------------------------------------------------- Binance streams (aggTrade for footprint/bubbles, diff depth for the heatmap)
  function addTrades(list) { // list: [{a id, T ms, p, q, m}] ascending by id
    const st = S.store, older = [];
    for (const x of list) {
      if (x.a > S.idHi) { st.push(x.T / 1000, +x.p, +x.q, x.m ? -1 : 1); S.idHi = x.a; if (S.idLo === Infinity) S.idLo = x.a; }
      else if (x.a < S.idLo) older.push(x);
    }
    if (older.length) { st.prepend(older.map((x) => [x.T / 1000, +x.p, +x.q, x.m ? -1 : 1])); S.idLo = older[0].a; }
  }
  async function backfill(sym, gen) {
    const want = () => { const b = getS().bars; const v = visible(); const i = v ? Math.max(0, v[0]) : Math.max(0, b.length - 120); return (b[i]?.time ?? Date.now() / 1000 - 3600) - sec(); };
    let reqs = 0; const MAX = 160;
    try {
      if (S.idLo === Infinity) { const l = await (await fetch(`${BN_REST}aggTrades?symbol=${sym}&limit=1000`)).json(); if (gen !== S.gen) return; if (Array.isArray(l)) addTrades(l); reqs++; }
      while (gen === S.gen && S.store.first > want() && reqs < MAX && S.idLo > 0) {
        const ids = [1, 2, 3, 4].map((k) => S.idLo - 1000 * k).filter((x) => x >= 0);
        const pages = await Promise.all(ids.map((id) => fetch(`${BN_REST}aggTrades?symbol=${sym}&fromId=${id}&limit=1000`).then((r) => r.json())));
        if (gen !== S.gen) return; reqs += ids.length;
        for (const l of pages) { if (!Array.isArray(l)) throw new Error(l?.msg || 'bad response'); addTrades(l.filter((x) => x.a < S.idLo)); }
        S.backfill = `history from ${new Date(S.store.first * 1000).toTimeString().slice(0, 5)}`; kick();
      }
      S.backfill = S.store.first > want() ? `trades held from ${new Date(S.store.first * 1000).toTimeString().slice(0, 5)} (history budget used)` : '';
    } catch (e) { if (gen === S.gen) S.backfill = 'history: ' + e.message; }
    kick();
  }
  function connect() {
    const c = cfg(), sym = bnSym(), needT = c.fp || c.hm, needD = c.hm, key = sym && (needT || needD) ? `${sym}|${needT}|${needD}` : '';
    if (key === S.wsKey) return; S.wsKey = key;
    try { S.ws?.close(); } catch (e) {} S.ws = null; clearInterval(S.sampler); S.sampler = null;
    if (!key) return;
    const s = sym.toLowerCase(), gen = S.gen, streams = [needT && `${s}@aggTrade`, needD && `${s}@depth@100ms`].filter(Boolean).join('/');
    let snapping = false, lastSnap = 0;
    const snap = async () => {
      if (snapping || Date.now() - lastSnap < 3000) return; snapping = true; lastSnap = Date.now();
      try { const j = await (await fetch(`${BN_REST}depth?symbol=${sym}&limit=5000`)).json(); if (gen === S.gen && j.lastUpdateId) { const r = S.book.snapshot(j); if (r === 'gap') setTimeout(snap, 3000); } } catch (e) { S.status.hm = 'book snapshot failed: ' + e.message; }
      snapping = false;
    };
    let ws; const open = () => {
      try { ws = S.ws = new WebSocket(BN_WS + streams); } catch (e) { toast('Binance websocket blocked here'); return; }
      ws.onopen = () => { if (needD) { S.book = new LocalBook(); setTimeout(snap, 300); } };
      ws.onmessage = (e) => {
        if (gen !== S.gen) return; const m = JSON.parse(e.data), d = m.data;
        if (m.stream.endsWith('aggTrade')) { addTrades([d]); if (cfg().fp) kick(); }
        else if (S.book.diff(d) === 'gap') snap();
      };
      ws.onclose = () => { if (S.ws === ws && gen === S.gen) setTimeout(() => { if (S.ws === ws) open(); }, 2000); };
    };
    open();
    if (needT && gen === S.gen) backfill(sym, gen);
    if (needD) S.sampler = setInterval(sample, 1000);
  }

  // ---------------------------------------------------------------- tick replay footprint (server-side Lee-Ready)
  let replayBusy = false;
  async function pollReplay(sc, row) {
    const sym = replaySym(); if (!sym || replayBusy) return; const key = sc + '|' + row;
    if (S.replay && S.replay.key === key && Date.now() - S.replay.at < 1000) return;
    replayBusy = true; const gen = S.gen;
    try { const j = await api('GET', `/api/quant/footprint?symbol=${encodeURIComponent(sym)}&sec=${sc}&row=${row}&n=300`); if (gen === S.gen) { const F = new Footprint(sc, row).load(j.bars); F.from = -Infinity; S.replay = { key, fp: F, at: Date.now() }; kick(); } }
    catch (e) { S.status.fp = 'footprint: ' + e.message; }
    replayBusy = false;
  }

  // ---------------------------------------------------------------- lifecycle
  function reset() {
    S.gen++; try { S.ws?.close(); } catch (e) {} S.ws = null; S.wsKey = ''; clearInterval(S.sampler); S.sampler = null;
    S.store = new TradeStore(); S.idLo = Infinity; S.idHi = -Infinity; S.fp = null; S.fpKey = ''; S.book = new LocalBook(); S.cols = []; S.img = null; S.hmRow = 0; S.backfill = null; S.vol = null; S.mcKey = ''; S.replay = null; S.status = {};
  }
  function apply() {
    const c = cfg(); connect();
    if ((c.cone || c.mc) && !S.vol) loadVol();
    const ro = rightOffset();
    if (S.chart && ts().options().rightOffset !== ro) { ts().applyOptions({ rightOffset: ro }); if (c.cone || c.mc) ts().scrollToRealTime(); }
    renderStatus(); kick();
  }
  const rightOffset = () => { const c = cfg(); return c.cone || c.mc ? Math.max(getL().settings.rightOffset, (c.horizon | 0) + 4) : getL().settings.rightOffset; };
  let symKey = '';
  const statusEl = () => document.getElementById('ofStatus');
  function renderStatus() {
    const el = statusEl(); if (!el) return; const c = cfg(), parts = [];
    if (c.fp) parts.push(S.status.fp || (bnSym() || replaySym() ? 'footprint: loading trades…' : 'footprint: needs a Binance pair or a tick replay (aggressor side per trade)'));
    if (c.hm) parts.push(bnSym() ? (S.status.hm || 'heatmap: syncing the order book…') : 'heatmap: needs a Binance pair (free full-depth book)');
    if (c.cone || c.mc) parts.push(S.status.cone || 'loading volatility…');
    el.textContent = parts.join('   |   '); el.style.display = parts.length ? '' : 'none';
  }
  setInterval(() => { renderStatus(); if ((cfg().cone || cfg().mc) && S.vol && Date.now() - S.vol.at > 60000) loadVol(); }, 1000);

  return {
    prim,
    dims: () => cfg().fp,
    rightOffset,
    onMainSeries(series) { series.attachPrimitive(prim); },
    onSymbol() { const k = getL().src + '|' + getL().sym; if (k !== symKey) { symKey = k; reset(); } else S.vol = S.vol?.kind === 'realized' ? null : S.vol; S.mcKey = ''; apply(); },
    onBars() { kick(); },
    openMenu(anchor) {
      const c = cfg(), set = (k, v) => { c[k] = v; saveLayout(); if (k === 'fp') restyle(); apply(); draw(); };
      const box = h('div', { class: 'of-menu' }); const close = () => { box.remove(); document.removeEventListener('mousedown', out); };
      const out = (e) => { if (!box.contains(e.target) && e.target !== anchor) close(); };
      const row = (k, title, note) => h('label', { class: 'of-row' }, h('input', { type: 'checkbox', checked: !!c[k], onchange: (e) => set(k, e.target.checked) }), h('span', {}, h('b', {}, title), h('div', { class: 'muted small' }, note)));
      const draw = () => {
        box.innerHTML = '';
        box.append(h('div', { class: 'of-head' }, h('b', {}, 'Order flow'), h('span', { class: 'muted small' }, bnSym() ? 'Binance · real aggressor side + full book' : replaySym() ? 'tick replay · Lee-Ready classified' : 'limited for this symbol')),
          row('fp', 'Footprint', 'bid × ask volume per price level, imbalances ≥ ' + c.ratio + '× (diagonal), POC box, bar delta'),
          row('hm', 'Liquidity heatmap', 'resting limit orders over time (Bookmap style) + big trade bubbles. Records from now on'),
          row('cone', 'Implied-vol cone', '±1σ/±2σ range the options market prices in (Deribit); realized vol otherwise'),
          row('mc', 'Monte Carlo paths', '220 random paths with that volatility — shows the spread, not a forecast'),
          h('div', { class: 'of-set' },
            h('label', {}, 'Imbalance ', h('select', { onchange: (e) => set('ratio', +e.target.value) }, ...[2, 2.5, 3, 4, 5].map((r) => h('option', { value: r, selected: r === c.ratio }, r + '×')))),
            h('label', {}, 'Row ', h('input', { type: 'number', min: 0, step: 'any', value: c.row || '', placeholder: 'auto', style: 'width:70px', onchange: (e) => set('row', Math.max(0, +e.target.value || 0)) })),
            h('label', {}, 'Cone ', h('input', { type: 'number', min: 5, max: 500, value: c.horizon, style: 'width:56px', onchange: (e) => set('horizon', Math.max(5, Math.min(500, +e.target.value || 60))) }), ' bars')),
          h('button', { class: 'btn small', onclick: () => { addStudy('delta'); addStudy('cvd'); close(); } }, '+ Delta and CVD panes'));
      };
      draw(); document.body.append(box);
      const r = anchor.getBoundingClientRect(); box.style.top = r.bottom + 4 + 'px'; box.style.left = Math.max(8, Math.min(window.innerWidth - 340, r.left - 120)) + 'px';
      setTimeout(() => document.addEventListener('mousedown', out));
    },
    set(k, v) { cfg()[k] = v; saveLayout(); if (k === 'fp') restyle(); apply(); },
    _state: S,
  };
}
