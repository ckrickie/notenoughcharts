// Order book + trades tape, docked right of the chart. Uses the best data each market offers for free:
//   Binance            real L2 book (20 levels @100 ms over websocket, 1000 levels via REST when grouped) + every trade
//   DEX pools          AMM "book": exact depth from the pool's reserves at each price step + recent swaps (GeckoTerminal)
//   pump.fun (PUMP:)   exact bonding-curve depth (virtual reserves) — trades only with a PumpPortal key
//   MEME sim           AMM depth from the simulated pool
//   stocks / others    top of book only (bid/ask) — depth needs IBKR + a paid Level 2 subscription
import { parseDexId } from './dex.js';

const BN_WS = 'wss://data-stream.binance.vision/stream?streams=';
const BN_REST = 'https://data-api.binance.vision/api/v3/';
const AMM_STEPS = [0.1, 0.25, 0.5, 1, 2, 3, 5, 7.5, 10, 15, 25, 50]; // % away from the pool price

/** depth of a constant-product pool (quote reserve Q, base reserve B) at ±steps% — sizes in base, totals in quote */
export function ammLadder(Q, B, fee = 0, steps = AMM_STEPS) {
  // rows: [price, base tokens in this step, quote spent/received in this step]; the panel cumulates them
  const p = Q / B, k = Q * B, asks = [], bids = [];
  let pq = Q, pb = B;
  for (const s of steps) { const q2 = Q * Math.sqrt(1 + s / 100), b2 = k / q2; asks.push([p * (1 + s / 100), pb - b2, (q2 - pq) * (1 + fee)]); pq = q2; pb = b2; }
  pq = Q; pb = B;
  for (const s of steps) { if (s >= 100) break; const q2 = Q * Math.sqrt(1 - s / 100), b2 = k / q2; bids.push([p * (1 - s / 100), b2 - pb, (pq - q2) * (1 - fee)]); pq = q2; pb = b2; }
  return { mid: p, asks, bids };
}
/** group raw [price, size] levels into buckets of `g` (bids floor, asks ceil) */
export function groupLevels(levels, g, side) {
  if (!g) return levels; const m = new Map();
  for (const [p, q] of levels) { const k = side === 'bid' ? Math.floor(p / g + 1e-9) * g : Math.ceil(p / g - 1e-9) * g; m.set(k, (m.get(k) || 0) + q); }
  return [...m].sort((a, b) => (side === 'bid' ? b[0] - a[0] : a[0] - b[0]));
}
const tickOptions = (p) => { if (!(p > 0)) return [0]; const e = Math.floor(Math.log10(p)) - 4; return [0, ...[1, 10, 100, 1000].map((m) => +(10 ** e * m).toPrecision(1))]; };

export function createBook({ h, fmt, getL, getS, lastQuote, api, server, dexClient, eurOf, prefill, myOrders, toast }) {
  const el = document.getElementById('book'); if (!el) return { onSymbol() {}, onTick() {} };
  const st = { gen: 0, open: false, key: '', stop: null, kind: '', note: '', bids: [], asks: [], mid: null, tape: [], group: 0, rows: 12, dirty: false, ccy: '', unit: '', totalLabel: 'Total', ammMode: false, err: '' };
  const fmtQ = (x) => x == null ? '' : Number.isInteger(x) && x < 1e4 ? String(x) : x >= 1e9 ? fmt(x / 1e9, 2) + 'B' : x >= 1e6 ? fmt(x / 1e6, 2) + 'M' : x >= 1e4 ? fmt(x / 1e3, 1) + 'k' : x >= 1 ? fmt(x, x >= 100 ? 0 : 2) : String(+x.toPrecision(3));
  const fmtP = (p) => !(p > 0) ? '—' : p >= 1000 ? fmt(p, 2) : p >= 1 ? fmt(p, 4) : String(+p.toPrecision(5));
  const fmtEur = (x) => x == null ? '' : x >= 1e6 ? fmt(x / 1e6, 2) + 'M €' : x >= 1e3 ? fmt(x / 1e3, 1) + 'k €' : fmt(x, x >= 10 ? 0 : 2) + ' €';

  // ---------------------------------------------------------------- DOM (built once per symbol, updated in place)
  let rowsAsk = [], rowsBid = [], midEl, imbEl, tapeEl, headEl, noteEl, groupSel;
  function build() {
    el.innerHTML = '';
    groupSel = h('select', { title: 'Group price levels', onchange: (e) => { st.group = +e.target.value; restart(); } });
    headEl = h('div', { class: 'bk-head' }, h('b', {}, 'Order book'), h('span', { class: 'muted small grow', id: 'bkKind' }), groupSel, h('button', { class: 'icon-btn', title: 'Close', onclick: () => toggle(false) }, '✕'));
    const cols = h('div', { class: 'bk-row bk-cols muted small' }, h('span', {}, 'Price'), h('span', {}, 'Size'), h('span', {}, st.totalLabel));
    const mk = (side) => { const r = h('div', { class: 'bk-row ' + side, onclick: () => { const p = +r.dataset.p; if (p > 0) prefill({ side: side === 'bid' ? 'buy' : 'sell', type: 'limit', price: p }); } }, h('i', { class: 'bk-bar' }), h('span', { class: 'p' }), h('span', { class: 's' }), h('span', { class: 't' })); return r; };
    rowsAsk = Array.from({ length: st.rows }, () => mk('ask')); rowsBid = Array.from({ length: st.rows }, () => mk('bid'));
    midEl = h('div', { class: 'bk-mid' }); imbEl = h('div', { class: 'bk-imb', title: 'Bid vs ask size in view' }, h('i'), h('span', { class: 'small' }));
    noteEl = h('div', { class: 'muted small bk-note' }); tapeEl = h('div', { class: 'bk-tape' });
    el.append(headEl, cols, h('div', { class: 'bk-asks' }, ...[...rowsAsk].reverse()), midEl, h('div', { class: 'bk-bids' }, ...rowsBid), imbEl, noteEl, h('div', { class: 'bk-sub muted small' }, 'Trades'), tapeEl);
  }
  function setGroups(p) { const opts = tickOptions(p); if (groupSel.options.length === opts.length && +groupSel.options[1]?.value === opts[1]) return; groupSel.innerHTML = ''; for (const o of opts) groupSel.append(h('option', { value: o, selected: o === st.group }, o ? 'group ' + fmtP(o) : 'raw')); }

  // ---------------------------------------------------------------- render (≤ 10 fps)
  let raf = 0, lastR = 0;
  const kick = () => { st.dirty = true; if (!raf && st.open) raf = requestAnimationFrame(paint); };
  function paint() {
    raf = 0; if (!st.open || !st.dirty) return; const now = performance.now(); if (now - lastR < 100) { raf = requestAnimationFrame(paint); return; } lastR = now; st.dirty = false;
    document.getElementById('bkKind').textContent = st.kind;
    const asks = st.asks.slice(0, st.rows), bids = st.bids.slice(0, st.rows), mine = myOrders(getL().sym) || [];
    let ca = 0, cb = 0; const cumA = asks.map((l) => (ca += l[2] ?? l[1] * l[0])), cumB = bids.map((l) => (cb += l[2] ?? l[1] * l[0])), max = Math.max(ca, cb) || 1;
    const fill = (rows, lv, cum, side) => rows.forEach((r, i) => {
      const l = lv[i]; r.style.visibility = l ? '' : 'hidden'; if (!l) return; r.dataset.p = l[0];
      r.children[1].textContent = fmtP(l[0]); r.children[2].textContent = fmtQ(l[1]); r.children[3].textContent = st.ammMode ? eurTxt(cum[i]) : fmtQ(cum[i]);
      r.children[0].style.width = (cum[i] / max * 100).toFixed(1) + '%';
      const lo = side === 'bid' ? (lv[i + 1]?.[0] ?? -Infinity) : (lv[i - 1]?.[0] ?? -Infinity), hi = l[0];
      const m = mine.filter((o) => (side === 'bid' ? o.side === 'buy' && o.price <= hi && o.price > lo : o.side === 'sell' && o.price <= hi && o.price > lo));
      r.classList.toggle('mine', !!m.length); r.title = m.length ? m.map((o) => `your ${o.side} ${o.type} ${fmtQ(o.qty)} @ ${fmtP(o.price)}`).join('\n') : (st.ammMode ? `${eurTxt(cum[i])} of buying/selling moves the price here` : 'click: limit order at this price');
    });
    fill(rowsAsk, asks, cumA, 'ask'); fill(rowsBid, bids, cumB, 'bid');
    const [rb, ra] = st.group && st.best ? st.best : [], ba = ra || asks[0]?.[0], bb = rb || bids[0]?.[0], mid = st.mid ?? (ba && bb ? (ba + bb) / 2 : null);
    midEl.innerHTML = ''; midEl.append(h('b', { class: st.lastSide === 'sell' ? 'down' : 'up' }, fmtP(st.last ?? mid)), h('span', { class: 'muted small' }, st.ammMode ? `pool price · fee ${st.fee}%` : ba && bb ? `spread ${fmtP(ba - bb)} (${((ba - bb) / mid * 1e4).toFixed(1)} bp)` : ''));
    const tb = bids.reduce((s, l) => s + l[1], 0), ta = asks.reduce((s, l) => s + l[1], 0), sh = tb + ta ? tb / (tb + ta) : 0.5;
    imbEl.firstChild.style.width = (sh * 100).toFixed(1) + '%'; imbEl.lastChild.textContent = st.ammMode ? 'symmetric pool depth (AMM)' : `bids ${(sh * 100).toFixed(0)}% · asks ${((1 - sh) * 100).toFixed(0)}% of size shown`;
    noteEl.textContent = st.err || st.note;
    if (st.tapeDirty) { st.tapeDirty = false; const big = median(st.tape.map((t) => t.q * t.p)) * 5; tapeEl.innerHTML = '';
      for (const t of st.tape.slice(0, 60)) tapeEl.append(h('div', { class: 'bk-tr ' + (t.side === 'buy' ? 'up' : 'down') + (t.q * t.p > big && big > 0 ? ' big' : '') }, h('span', {}, fmtP(t.p)), h('span', {}, fmtQ(t.q)), h('span', { class: 'muted', title: st.nyClock ? 'New York time' : '' }, st.nyClock ? new Date(t.t * 1000).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour12: false }) : new Date(t.t * 1000).toTimeString().slice(0, 8))));
      if (!st.tape.length) tapeEl.append(h('div', { class: 'muted small' }, st.tapeNote || 'no trades yet')); }
    if (st.dirty) raf = requestAnimationFrame(paint);
  }
  const eurTxt = (x) => { const e = st.ccy === 'SOL' ? (st.solEur ? x * st.solEur : null) : eurOf(x, st.ccy); return e == null ? fmtQ(x) + ' ' + st.ccy : fmtEur(e); };
  const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
  const addTrades = (list, gen = st.gen) => { if (gen !== st.gen) return; st.tape = [...list, ...st.tape].sort((a, b) => b.t - a.t).slice(0, 120); st.tapeDirty = true; st.last = st.tape[0]?.p ?? st.last; st.lastSide = st.tape[0]?.side; kick(); };

  // ---------------------------------------------------------------- sources
  const timers = new Set(); const every = (ms, f) => { f(); const t = setInterval(f, ms); timers.add(t); return t; };
  function binance(raw) {
    const s = raw.toLowerCase(), gen = st.gen; let ws, closed = false, rest = null;
    st.kind = 'Binance · live L2'; st.note = 'Real order book: 20 levels every 100 ms (grouped: 1000 levels every 1.5 s). Click a level for a limit order.'; st.totalLabel = 'Total';
    const onDepth = (d) => { if (gen !== st.gen || !d?.bids) return; st.best = [+d.bids[0]?.[0], +d.asks[0]?.[0]]; st.bids = groupLevels(d.bids.map(([p, q]) => [+p, +q]), st.group, 'bid'); st.asks = groupLevels(d.asks.map(([p, q]) => [+p, +q]), st.group, 'ask'); st.mid = null; setGroups(st.bids[0]?.[0]); kick(); };
    if (st.group) rest = every(1500, async () => { try { const r = await fetch(`${BN_REST}depth?symbol=${raw}&limit=1000`); onDepth(await r.json()); st.err = ''; } catch (e) { st.err = 'Binance not reachable: ' + e.message; kick(); } });
    fetch(`${BN_REST}trades?symbol=${raw}&limit=60`).then((r) => r.json()).then((l) => Array.isArray(l) && addTrades(l.map((t) => ({ p: +t.price, q: +t.qty, t: t.time / 1000, side: t.isBuyerMaker ? 'sell' : 'buy' })), gen)).catch(() => {});
    const connect = () => {
      try { ws = new WebSocket(BN_WS + `${s}@aggTrade` + (st.group ? '' : `/${s}@depth20@100ms`)); } catch (e) { st.err = 'websocket blocked here'; return kick(); }
      ws.onmessage = (e) => { if (closed || gen !== st.gen) return; const m = JSON.parse(e.data); if (m.stream.endsWith('aggTrade')) { const d = m.data; addTrades([{ p: +d.p, q: +d.q, t: d.T / 1000, side: d.m ? 'sell' : 'buy' }], gen); } else onDepth(m.data); };
      ws.onerror = () => { st.err = 'live book not reachable from this page (works on GitHub Pages / the local server)'; kick(); };
      ws.onclose = () => { if (!closed) setTimeout(connect, 2000); };
    };
    connect();
    return () => { closed = true; try { ws?.close(); } catch (e) {} clearInterval(rest); };
  }
  function ammBook({ Q, B, fee, ccy, kind, note }, gen = st.gen) { if (gen !== st.gen) return; const l = ammLadder(Q, B, fee); st.asks = l.asks; st.bids = l.bids; st.mid = l.mid; st.ammMode = true; st.ccy = ccy; st.fee = +(fee * 100).toFixed(2); st.kind = kind; st.note = note; st.totalLabel = 'Cum. €'; kick(); }
  function dex(id) {
    const r = parseDexId(id), gen = st.gen; st.tapeNote = 'loading swaps (GeckoTerminal, refreshed every 20 s)…';
    const t1 = every(3000, async () => { try { const p = await dexClient.info(id), q = p;
      const fee = (q.quote?.feeBps ?? 30) / 1e4, Q = q.quote?.liquidity ?? (p.liquidityUsd || 0) / 2; if (!(Q > 0) || !(p.priceUsd > 0)) { st.err = 'pool liquidity unknown'; return kick(); }
      ammBook({ Q, B: Q / p.priceUsd, fee, ccy: 'USD', kind: `${p.dex} · AMM depth`, note: `No order book on a DEX: each row shows how much buying/selling (incl. ${(fee * 100).toFixed(2)}% fee) moves the pool price to that level.${q?.quote?.venue?.concentrated ? ' Concentrated liquidity: real depth near the price is usually deeper.' : ''}` }, gen); st.err = ''; } catch (e) { st.err = e.message; kick(); } });
    const t2 = every(20000, async () => { try { addTrades(await dexClient.trades(id), gen); st.tapeNote = ''; } catch (e) { st.tapeNote = 'swaps unavailable: ' + e.message; st.tapeDirty = true; kick(); } });
    return () => { clearInterval(t1); clearInterval(t2); };
  }
  function pump(sym) {
    st.tapeNote = 'Individual pump.fun trades need a PumpPortal key on the server (PUMPPORTAL_KEY).';
    let last = null; const gen = st.gen;
    const t = every(2000, async () => { if (gen !== st.gen) return; try { const c = await api('GET', '/api/pump/coin?symbol=' + sym); const solEur = c.mcapEUR && c.mcapSol ? c.mcapEUR / c.mcapSol : null; st.solEur = solEur;
      if (gen !== st.gen) return;
      if (c.status === 'amm') ammBook({ Q: c.poolSol, B: c.poolSol / c.priceSol, fee: c.feePct / 100, ccy: 'SOL', kind: 'PumpSwap · AMM depth', note: 'Graduated: depth from the PumpSwap pool.' });
      else { const vS = (c.curveSol || 0) + 30; ammBook({ Q: vS, B: vS / c.priceSol, fee: 0.0125, ccy: 'SOL', kind: `pump.fun curve · ${c.curvePct}%`, note: `Exact bonding-curve depth (virtual reserves). Sells can go all the way down; buys stop when the curve sells out. Data ${c.dataAgeSec}s old.` }); }
      if (last && c.priceSol !== last) addTrades([{ p: c.priceSol, q: 0, t: Date.now() / 1000, side: c.priceSol > last ? 'buy' : 'sell' }]); last = c.priceSol; st.err = ''; } catch (e) { st.err = e.message; kick(); } });
    return () => clearInterval(t);
  }
  function quoteOnly(sym, src) {
    const tick = /^REPLAY:.*T$/.test(sym);
    st.kind = tick ? 'replay · NBBO' : /^(SIM|REPLAY):/.test(sym) ? 'simulated · top of book' : 'top of book';
    st.note = tick ? 'Consolidated best bid/ask with displayed sizes, as it was at the replay clock. Deeper levels are not in the free data: big orders fill against later quotes.' : /^(SIM|REPLAY):/.test(sym) ? 'Simulated market: only best bid/ask exist.' : 'Free stock data has no depth. A real order book needs IBKR plus a Level 2 market data subscription.';
    st.tapeNote = 'trades appear as they print'; st.nyClock = tick;
    // tick replays: the real individual prints from the replay tape (New York time), not chart volume per update
    const t2 = tick ? every(300, async () => { try { const j = await api('GET', `/api/quant/tape?symbol=${encodeURIComponent(sym)}&n=60`); if (j.quote) { st.asks = [[j.quote.ask, j.quote.askSize]]; st.bids = [[j.quote.bid, j.quote.bidSize]]; st.mid = null; } st.tape = j.trades.map((x) => ({ p: x.p, q: x.q, t: x.t, side: x.p >= (st.asks[0]?.[0] ?? Infinity) ? 'buy' : x.p <= (st.bids[0]?.[0] ?? 0) ? 'sell' : st.lastTapeSide || 'buy' })); st.tapeDirty = true; st.last = j.trades[0]?.p ?? st.last; kick(); } catch (e) {} }) : null;
    const t = every(250, () => { const q = lastQuote(); if (!q || tick) return;
      if (q.liquidity > 0 && /^MEME:/.test(sym)) return ammBook({ Q: q.liquidity, B: q.liquidity / q.last, fee: 0.01, ccy: q.ccy || 'EUR', kind: 'meme sim · AMM depth', note: 'Simulated AMM pool. Taxes come on top of the fee.' });
      st.asks = q.ask ? [[q.ask, q.askSize ?? null]] : []; st.bids = q.bid ? [[q.bid, q.bidSize ?? null]] : []; st.mid = null; if (!tick) st.last = q.last; kick(); });
    return () => { clearInterval(t); clearInterval(t2); };
  }
  function start() {
    const L = getL(), sym = L.sym, src = L.src; st.gen++; st.nyClock = false; st.best = null; st.bids = []; st.asks = []; st.tape = []; st.tapeDirty = true; st.err = ''; st.ammMode = false; st.mid = null; st.last = null; st.tapeNote = ''; st.totalLabel = 'Total';
    build();
    const bn = src === 'bn' ? sym : /^BINANCE:/.test(sym) ? sym.slice(8) : null;
    st.stop = bn ? binance(bn) : /^DEX:/.test(sym) ? dex(sym) : /^PUMP:/.test(sym) && server ? pump(sym) : quoteOnly(sym, src);
    if (!groupSel.options.length) setGroups(lastQuote()?.last);
    kick();
  }
  function restart() { stop(); start(); }
  function stop() { st.stop?.(); st.stop = null; for (const t of timers) clearInterval(t); timers.clear(); }
  function toggle(on = !st.open) {
    st.open = on; document.body.classList.toggle('book-open', on); try { localStorage.setItem('nec_book', on ? '1' : ''); } catch (e) {}
    if (on) { st.group = 0; st.key = getL().src + '|' + getL().sym; start(); } else stop();
    window.dispatchEvent(new Event('resize'));
  }
  return {
    toggle, get open() { return st.open; },
    onSymbol() { const L = getL(), k = L.src + '|' + L.sym; if (k === st.key) return; st.key = k; if (st.open) { st.group = 0; restart(); } },
    /** ticks from the chart's own feed (non-Binance symbols): show them on the tape */
    onTick(q) { if (!st.open || !q || /^BINANCE:/.test(q.symbol) || /^REPLAY:.*T$/.test(q.symbol) || getL().src === 'bn' || /^DEX:/.test(q.symbol)) return; if (q.size > 0) addTrades([{ p: q.last, q: q.size, t: q.time, side: q.last >= (q.ask ?? q.last) ? 'buy' : 'sell' }]); },
    init() { let on = false; try { on = localStorage.getItem('nec_book') === '1'; } catch (e) {} if (on) toggle(true); },
  };
}
