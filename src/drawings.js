// Drawing tools rendered as a Lightweight Charts series primitive (drawn inside the chart's own
// render loop, so they stay glued to price/time while panning and zooming).

export const TOOLS = [
  { id: 'cursor', label: 'Cursor', icon: '↖' },
  { id: 'trend', label: 'Trend line', icon: '╱', pts: 2 },
  { id: 'ray', label: 'Ray', icon: '⟋', pts: 2 },
  { id: 'hline', label: 'Horizontal line', icon: '─', pts: 1 },
  { id: 'vline', label: 'Vertical line', icon: '│', pts: 1 },
  { id: 'rect', label: 'Rectangle', icon: '▭', pts: 2 },
  { id: 'fib', label: 'Fib retracement', icon: 'ℱ', pts: 2 },
  { id: 'measure', label: 'Measure', icon: '⇕', pts: 2 },
];
const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIB_COLORS = ['#787b86', '#f23645', '#ff9800', '#4caf50', '#089981', '#00bcd4', '#787b86'];

export class Drawings {
  constructor(ctx) {
    this.ctx = ctx; // { timeToLogical, logicalToTime, fmt, onChange }
    this.items = []; this.preview = null; this.selected = -1; this.color = '#2962ff';
    this._view = { renderer: () => ({ draw: (t) => this._draw(t) }), zOrder: () => 'top' };
  }
  attached({ chart, series, requestUpdate }) { this.chart = chart; this.series = series; this.requestUpdate = requestUpdate; }
  detached() { this.chart = null; }
  updateAllViews() {}
  paneViews() { return [this._view]; }
  update() { this.requestUpdate?.(); }

  set(items) { this.items = items || []; this.selected = -1; this.preview = null; this.update(); }

  _xy(pt) {
    const ts = this.chart.timeScale();
    const x = ts.logicalToCoordinate(this.ctx.timeToLogical(pt.t));
    const y = this.series.priceToCoordinate(pt.p);
    return [x, y];
  }

  _draw(target) {
    if (!this.chart) return;
    target.useMediaCoordinateSpace(({ context: c, mediaSize: size }) => {
      const all = this.preview ? [...this.items, this.preview] : this.items;
      all.forEach((d, idx) => {
        const sel = idx === this.selected;
        c.save();
        c.strokeStyle = d.color || this.color; c.fillStyle = d.color || this.color;
        c.lineWidth = sel ? 2.5 : 1.5; c.font = '11px -apple-system, Segoe UI, Roboto, sans-serif';
        const P = d.pts.map((p) => this._xy(p));
        if (P.some(([x, y]) => x == null || y == null)) { c.restore(); return; }
        const [[x1, y1], [x2, y2] = [x1, y1]] = P;
        switch (d.type) {
          case 'trend': line(c, x1, y1, x2, y2); break;
          case 'ray': line(c, x1, y1, x1 + (x2 - x1) * 1000, y1 + (y2 - y1) * 1000); break;
          case 'hline': line(c, 0, y1, size.width, y1); label(c, this.ctx.fmt(d.pts[0].p), size.width - 6, y1 - 4, 'right'); break;
          case 'vline': line(c, x1, 0, x1, size.height); break;
          case 'rect': c.globalAlpha = 0.12; c.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)); c.globalAlpha = 1; c.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)); break;
          case 'fib': {
            const [a, b] = d.pts, l = Math.min(x1, x2), r = Math.max(x1, x2);
            FIB.forEach((f, i) => {
              const price = b.p + (a.p - b.p) * f, y = this.series.priceToCoordinate(price);
              c.strokeStyle = FIB_COLORS[i]; c.fillStyle = FIB_COLORS[i]; line(c, l, y, r, y);
              label(c, `${f} (${this.ctx.fmt(price)})`, l + 4, y - 3, 'left');
            });
            c.strokeStyle = '#787b86'; c.setLineDash([4, 4]); line(c, x1, y1, x2, y2); break;
          }
          case 'measure': {
            const [a, b] = d.pts, ch = b.p - a.p, pct = (ch / a.p) * 100, up = ch >= 0;
            c.fillStyle = up ? 'rgba(41,98,255,.15)' : 'rgba(242,54,69,.15)';
            c.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
            c.strokeStyle = up ? '#2962ff' : '#f23645'; line(c, (x1 + x2) / 2, y1, (x1 + x2) / 2, y2);
            const bars = Math.round(this.ctx.timeToLogical(b.t) - this.ctx.timeToLogical(a.t));
            const txt = `${up ? '+' : ''}${this.ctx.fmt(ch)} (${up ? '+' : ''}${pct.toFixed(2)}%) · ${bars} bars`;
            c.font = '12px -apple-system, Segoe UI, Roboto, sans-serif';
            const w = c.measureText(txt).width + 12, bx = (x1 + x2) / 2 - w / 2, by = up ? Math.min(y1, y2) - 24 : Math.max(y1, y2) + 4;
            c.fillStyle = up ? '#2962ff' : '#f23645'; roundRect(c, bx, by, w, 20, 4); c.fill();
            c.fillStyle = '#fff'; c.textBaseline = 'middle'; c.fillText(txt, bx + 6, by + 10); break;
          }
        }
        if (sel) { c.fillStyle = '#fff'; c.strokeStyle = d.color || this.color; P.forEach(([x, y]) => { c.beginPath(); c.arc(x, y, 4, 0, 7); c.fill(); c.stroke(); }); }
        c.restore();
      });
    });
  }

  /** Index of the drawing closest to (x, y) within 7px, or -1. */
  hit(x, y) {
    if (!this.chart) return -1;
    let best = -1, bd = 7;
    this.items.forEach((d, i) => {
      const P = d.pts.map((p) => this._xy(p)); if (P.some(([a, b]) => a == null || b == null)) return;
      const [[x1, y1], [x2, y2] = [x1, y1]] = P; let dist;
      switch (d.type) {
        case 'hline': dist = Math.abs(y - y1); break;
        case 'vline': dist = Math.abs(x - x1); break;
        case 'rect': case 'measure': case 'fib': {
          const inX = x >= Math.min(x1, x2) - 4 && x <= Math.max(x1, x2) + 4, inY = y >= Math.min(y1, y2) - 4 && y <= Math.max(y1, y2) + 4;
          dist = inX && inY ? (d.type === 'rect' ? Math.min(Math.abs(x - x1), Math.abs(x - x2), Math.abs(y - y1), Math.abs(y - y2)) : 0) : 99; break;
        }
        case 'ray': { const far = x2 + (x2 - x1) * 1000, farY = y2 + (y2 - y1) * 1000; dist = segDist(x, y, x1, y1, far, farY); break; }
        default: dist = segDist(x, y, x1, y1, x2, y2);
      }
      if (dist < bd) { bd = dist; best = i; }
    });
    return best;
  }
}

function line(c, x1, y1, x2, y2) { c.beginPath(); c.moveTo(x1, y1); c.lineTo(x2, y2); c.stroke(); }
function label(c, t, x, y, align) { c.textAlign = align; c.fillText(t, x, y); }
function roundRect(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
function segDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1, L = dx * dx + dy * dy; let t = L ? ((px - x1) * dx + (py - y1) * dy) / L : 0; t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
