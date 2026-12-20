// Paper-trading panel and chart overlays (fills as markers, positions and orders as price lines).
// Two backends: the NotEnoughCharts server (shared accounts, AI agents) or a local broker in the page.
import { PaperBroker } from './paper.js';
import { bucket } from './bars.js';
import { quoteFromPair, roundTrip, NETWORKS as DEX_NETWORKS } from './dex.js';

export function createTrade(ctx) {
  const { h, icon, fmt, toast, modal, esc, store, server, api, nec } = ctx;
  const LC = window.LightweightCharts;
  const st = {
    tab: store.get('sideTab', 'watch'), side: 'buy', type: 'market', sizeMode: 'qty',
    account: store.get('tradeAccount', null), watched: new Set(store.get('watchAgents', [])),
    summaries: {}, board: [], fills: {}, lines: [], markers: null, timer: null,
    memeMode: store.get('memeMode', 'dex'), memeNet: store.get('memeNet', 'solana'), memeKind: store.get('memeKind', 'trending'), pumpSort: store.get('pumpSort', 'new'), real: null, realKey: '', realT: 0, names: store.get('dexNames', {}),
  };
  const tokens = () => store.get('tokens', {}); // {accountId: {token, name}}

  // ---------------------------------------------------------------- backends
  let local = null, pending = false;
  let saveT; const scheduleSave = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { localStorage.setItem('nec_paper', JSON.stringify(local)); } catch (e) {} }, 500); };

  if (!server) {
    local = new PaperBroker({ fx: ctx.fx, onEvent: (e) => { if (e.type === 'fill') { const f = e.fill; ctx.onLocalFill?.(f); toast(`${f.side === 'buy' ? 'Bought' : 'Sold'} ${f.qty} ${f.symbol} @ ${fmt(f.price)}`); } scheduleSave(); schedule(); } });
    try { local.load(JSON.parse(localStorage.getItem('nec_paper') || 'null')); } catch (e) {}
    if (!Object.keys(local.accounts).length) local.createAccount({ name: 'Me', cash: 10000, base: 'EUR' });
    if (!local.accounts[st.account]) st.account = Object.keys(local.accounts)[0];
  }
  const B = {
    async summary(id) { return server ? api('GET', '/api/accounts/' + id, null, tokens()[id]?.token) : local.summary(id); },
    async board() { return server ? (await api('GET', '/api/leaderboard', null, tokens()[st.account]?.token)).leaderboard : local.leaderboard(); },
    async fills(id) { return server ? (await api('GET', `/api/accounts/${id}/fills?limit=1000`, null, tokens()[id]?.token)).fills : local.fills(id, 1000); },
    async place(id, o) { if (server) return api('POST', `/api/accounts/${id}/orders`, o, tokens()[id]?.token); const q = ctx.lastQuote(); if (q) local.onQuote({ ...q, symbol: o.symbol }); return local.place(id, o); },
    async cancel(id, oid) { return server ? api('DELETE', `/api/accounts/${id}/orders/${oid}`, null, tokens()[id]?.token) : local.cancel(id, oid); },
    async close(id, sym) { return server ? api('POST', `/api/accounts/${id}/close`, { symbol: sym }, tokens()[id]?.token) : local.closePosition(id, sym); },
    async create(o) { if (server) { const a = await api('POST', '/api/accounts', o); const t = tokens(); t[a.id] = { token: a.token, name: a.name }; store.set('tokens', t); return a; } const a = local.createAccount(o); scheduleSave(); return a; },
    async reset(id) { return server ? api('POST', `/api/accounts/${id}/reset`, {}, tokens()[id]?.token) : local.reset(id); },
    canTrade(id) { return !server || !!tokens()[id]; },
  };
  if (server) {
    nec.handlers.fill = (f) => { if (f.account === st.account || st.watched.has(f.account)) { (st.fills[f.account] ||= []).push(f); overlays(); } if (f.account === st.account) toast(`${f.side === 'buy' ? 'Bought' : 'Sold'} ${f.qty} ${f.symbol} @ ${fmt(f.price)}${f.note ? ' · ' + f.note : ''}`); schedule(); };
    nec.handlers.order = () => schedule();
  }

  // ---------------------------------------------------------------- refresh loop
  function schedule() { if (pending) return; pending = true; setTimeout(() => { pending = false; refresh(); }, 150); }
  async function refresh() {
    try {
      if (st.tab === 'memes') {
        if (st.memeMode === 'sim') st.memes = await ctx.memes();
        else { // real markets: refresh every 20 s (GeckoTerminal's free limit is ~10 calls/min)
          const key = st.memeMode === 'binance' ? 'binance' : st.memeMode === 'pump' ? 'pump:' + st.pumpSort : `${st.memeKind}:${st.memeNet}`;
          if (key !== st.realKey || Date.now() - st.realT > (st.memeMode === 'pump' ? 4000 : 20000)) {
            st.realKey = key; st.realT = Date.now();
            try { st.real = await (st.memeMode === 'pump' ? ctx.realMemes('pump', st.pumpSort) : ctx.realMemes(st.memeMode === 'binance' ? 'binance' : st.memeKind, st.memeNet)); st.realErr = null; for (const p of st.real) if (/^DEX:/.test(p.id)) st.names[p.id] = p.name; store.set('dexNames', Object.fromEntries(Object.entries(st.names).slice(-300))); }
            catch (e) { st.realErr = e.message; st.real = st.real || []; st.realT = Date.now() - 10000; }
          }
        }
        const ae = document.activeElement; if (!(ae && box()?.contains(ae) && /INPUT|SELECT/.test(ae.tagName))) render(); return;
      }
      st.board = await B.board();
      if (!st.account || !st.board.some((a) => a.id === st.account)) { st.account = st.board.find((a) => B.canTrade(a.id))?.id || null; store.set('tradeAccount', st.account); }
      const ids = new Set([st.account, ...st.watched].filter(Boolean));
      for (const id of ids) {
        if (st.board.some((a) => a.id === id)) st.summaries[id] = await B.summary(id);
        else { delete st.summaries[id]; delete st.fills[id]; }
      }
      const ae = document.activeElement; if (!(ae && box()?.contains(ae) && /INPUT|SELECT|TEXTAREA/.test(ae.tagName))) render();
      overlays();
    } catch (e) { if (st.tab !== 'watch') renderError(e.message); }
  }
  async function loadFills() {
    const ids = new Set([st.account, ...st.watched].filter(Boolean)); st.fills = {};
    for (const id of ids) { try { st.fills[id] = await B.fills(id); } catch (e) {} }
    overlays();
  }

  // ---------------------------------------------------------------- chart overlays
  function overlays() {
    const series = ctx.getMain(); if (!series) return;
    for (const l of st.lines) { try { series.removePriceLine(l); } catch (e) {} } st.lines = [];
    const sym = ctx.getL().sym, step = ctx.getS().step || 60, markers = [], firstT = ctx.getS().bars[0]?.time ?? 0;
    const names = Object.fromEntries(st.board.map((a) => [a.id, a.name]));
    const ids = [st.account, ...st.watched].filter((x, i, a) => x && a.indexOf(x) === i);
    for (const id of ids) {
      const mine = id === st.account, tag = mine ? '' : (names[id] || '').slice(0, 10) + ' ';
      for (const f of st.fills[id] || []) {
        if (f.symbol !== sym || f.time < firstT) continue;
        const buy = f.side === 'buy';
        markers.push({ time: bucket(f.time, step), position: buy ? 'belowBar' : 'aboveBar', shape: buy ? 'arrowUp' : 'arrowDown', color: buy ? (mine ? '#2962ff' : '#26a69a') : (mine ? '#e91e63' : '#ef5350'), text: `${tag}${buy ? 'B' : 'S'} ${+(+f.qty).toFixed(6)}` });
      }
      const s = st.summaries[id]; if (!s) continue;
      for (const p of s.positions) if (p.symbol === sym) st.lines.push(series.createPriceLine({ price: p.avg, color: mine ? '#2962ff' : '#26a69a', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: `${tag}${p.qty > 0 ? 'LONG' : 'SHORT'} ${+Math.abs(p.qty).toFixed(6)} ${p.unrealized >= 0 ? '+' : ''}${fmt(p.unrealized, 2)}` }));
      for (const o of s.openOrders) if (o.symbol === sym) { const px = o.limit ?? o.stop; if (px) st.lines.push(series.createPriceLine({ price: px, color: o.side === 'buy' ? '#089981' : '#f23645', lineWidth: 1, lineStyle: 1, axisLabelVisible: true, title: `${tag}${o.note === 'take profit' ? 'TP' : o.note === 'stop loss' ? 'SL' : o.type.toUpperCase().replace('_', '-')} ${o.side} ${+o.qty.toFixed(6)}` })); }
    }
    markers.sort((a, b) => a.time - b.time);
    try { if (!st.markers || st.markersSeries !== series) { st.markers?.detach?.(); st.markers = LC.createSeriesMarkers(series, markers); st.markersSeries = series; } else st.markers.setMarkers(markers); } catch (e) {}
  }

  // ---------------------------------------------------------------- UI
  const box = () => document.getElementById('tradePanel');
  function renderError(msg) { const b = box(); if (b) b.innerHTML = `<div class="pad muted">⚠️ ${esc(msg)}</div>`; }
  function render() {
    const tabs = document.getElementById('sideTabs'); if (tabs) for (const b of tabs.children) b.classList.toggle('on', b.dataset.tab === st.tab);
    document.getElementById('watchList').style.display = st.tab === 'watch' ? '' : 'none';
    document.getElementById('addWatch').style.display = st.tab === 'watch' ? '' : 'none';
    const b = box(); b.style.display = st.tab === 'watch' ? 'none' : ''; if (st.tab === 'watch') return;
    b.innerHTML = '';
    if (st.tab === 'trade') b.append(tradeView()); else if (st.tab === 'memes') b.append(memesView()); else b.append(agentsView());
  }
  function tradeView() {
    const wrap = h('div', { class: 'tp' });
    const mineList = st.board.filter((a) => B.canTrade(a.id));
    const sel = h('select', { onchange: (e) => { st.account = e.target.value; store.set('tradeAccount', st.account); loadFills(); refresh(); } },
      ...mineList.map((a) => h('option', { value: a.id, selected: a.id === st.account }, `${a.name} · ${a.base}`)));
    wrap.append(h('div', { class: 'row' }, mineList.length ? sel : h('span', { class: 'muted small grow' }, 'No account yet'), h('button', { class: 'btn small', onclick: newAccount }, '＋ Account')));
    const s = st.summaries[st.account];
    if (!s) { wrap.append(h('p', { class: 'muted small' }, server ? 'Create an account to trade by hand. Agent accounts are under “Agents”.' : '')); return wrap; }
    wrap.append(h('div', { class: 'tp-sum' },
      h('div', {}, h('div', { class: 'muted small' }, 'Equity'), h('b', {}, fmt(s.equity, 2) + ' ' + s.base)),
      h('div', {}, h('div', { class: 'muted small' }, 'Return'), h('b', { class: s.returnPct >= 0 ? 'up' : 'down' }, s.returnPct == null ? '—' : (s.returnPct >= 0 ? '+' : '') + s.returnPct.toFixed(2) + '%')),
      h('div', {}, h('div', { class: 'muted small' }, 'Cash'), h('span', {}, fmt(s.cash, 2))),
      h('div', {}, h('div', { class: 'muted small' }, 'Unrealized'), h('span', { class: s.unrealized >= 0 ? 'up' : 'down' }, fmt(s.unrealized, 2)))));
    wrap.append(ticket(s));
    wrap.append(h('div', { class: 'cat' }, `Positions (${s.positions.length})`));
    for (const p of s.positions) wrap.append(h('div', { class: 'tp-row', onclick: (e) => { if (!e.target.closest('button')) goto(p.symbol); } },
      h('div', {}, h('b', {}, short(p.symbol)), h('div', { class: 'muted small' }, `${+p.qty.toFixed(6)} @ ${fmt(p.avg)}`)),
      h('div', { class: 'r' }, h('div', { class: p.unrealized >= 0 ? 'up' : 'down' }, (p.unrealized >= 0 ? '+' : '') + fmt(p.unrealized, 2)), h('div', { class: 'muted small' }, (p.unrealizedPct >= 0 ? '+' : '') + p.unrealizedPct.toFixed(2) + '%')),
      h('button', { class: 'btn small', onclick: () => act(() => B.close(st.account, p.symbol), 'Closing ' + short(p.symbol)) }, 'Close')));
    if (!s.positions.length) wrap.append(h('div', { class: 'muted small pad0' }, 'Flat.'));
    wrap.append(h('div', { class: 'cat' }, `Open orders (${s.openOrders.length})`));
    for (const o of s.openOrders) wrap.append(h('div', { class: 'tp-row' },
      h('div', {}, h('b', { class: o.side === 'buy' ? 'up' : 'down' }, o.side.toUpperCase() + ' '), short(o.symbol), h('div', { class: 'muted small' }, `${o.type.replace('_', '-')} ${+o.qty.toFixed(6)} @ ${fmt(o.limit ?? o.stop)}${o.note ? ' · ' + o.note : ''}`)),
      h('span'), h('button', { class: 'btn small', onclick: () => act(() => B.cancel(st.account, o.id), 'Canceled') }, '✕')));
    wrap.append(h('div', { class: 'row', style: 'margin-top:12px' }, h('button', { class: 'btn small danger', onclick: () => confirmBox('Reset this account? All positions, orders and history are cleared.', () => act(() => B.reset(st.account), 'Account reset')) }, 'Reset account')));
    return wrap;
  }
  function ticket(s) {
    const L = ctx.getL(), q = ctx.lastQuote(), sym = L.sym;
    const t = h('div', { class: 'ticket' });
    const sideBtns = h('div', { class: 'seg' }, ...['buy', 'sell'].map((sd) => h('button', { class: 'seg-b ' + sd + (st.side === sd ? ' on' : ''), onclick: () => { st.side = sd; render(); } }, sd === 'buy' ? 'Buy' : 'Sell')));
    const typeSel = h('select', { onchange: (e) => { st.type = e.target.value; st.px = undefined; render(); } }, ...[['market', 'Market'], ['limit', 'Limit'], ['stop', 'Stop']].map(([v, l]) => h('option', { value: v, selected: st.type === v }, l)));
    const qty = h('input', { type: 'number', min: 0, step: 'any', value: st.qty ?? '', placeholder: st.sizeMode === 'qty' ? 'Quantity' : 'Amount (' + s.base + ')', oninput: (e) => { st.qty = e.target.value; est(); } });
    const mode = h('button', { class: 'btn small', title: 'Switch between units and money', onclick: () => { st.sizeMode = st.sizeMode === 'qty' ? 'money' : 'qty'; st.qty = ''; render(); } }, st.sizeMode === 'qty' ? 'units' : s.base);
    const px = h('input', { type: 'number', step: 'any', value: st.type === 'market' ? '' : (st.px ?? (q ? +q.last.toPrecision(8) : '')), placeholder: 'Price', style: st.type === 'market' ? 'display:none' : '', oninput: (e) => { st.px = e.target.value; est(); } });
    const tp = h('input', { type: 'number', step: 'any', placeholder: 'Take profit (optional)', value: st.tp ?? '', oninput: (e) => { st.tp = e.target.value; } }), sl = h('input', { type: 'number', step: 'any', placeholder: 'Stop loss (optional)', value: st.sl ?? '', oninput: (e) => { st.sl = e.target.value; } });
    const estEl = h('div', { class: 'muted small' });
    const est = () => { const v = +qty.value, p = +px.value || (q ? (st.side === 'buy' ? q.ask : q.bid) : 0); estEl.textContent = v > 0 && p ? (st.sizeMode === 'qty' ? `≈ ${fmt(v * p, 2)} ${q?.ccy || ''}` : `≈ ${+(v / p).toPrecision(6)} units`) : q ? `bid ${fmt(q.bid)} · ask ${fmt(q.ask)}` : ''; };
    est();
    const submit = h('button', { class: 'btn ' + (st.side === 'buy' ? 'buy' : 'sell') + ' wide', onclick: () => {
      const v = +qty.value; if (!(v > 0)) return toast('Enter a quantity or amount');
      const o = { symbol: sym, side: st.side, type: st.type, note: 'manual' };
      if (st.sizeMode === 'qty') o.qty = v; else o.notional = v;
      if (st.type === 'limit') o.limit = +px.value; if (st.type === 'stop') o.stop = +px.value;
      if (+tp.value) o.tp = +tp.value; if (+sl.value) o.sl = +sl.value;
      st.tp = st.sl = undefined; act(async () => { const r = await B.place(st.account, o); if (r.status === 'rejected') throw new Error('Rejected: ' + r.reason); return r; }, null);
    } }, `${st.side === 'buy' ? 'Buy' : 'Sell'} ${short(sym)}`);
    t.append(sideBtns, h('div', { class: 'row' }, typeSel, px), h('div', { class: 'row' }, qty, mode), h('details', { open: !!(st.tp || st.sl) }, h('summary', { class: 'muted small' }, 'Bracket (TP / SL)'), h('div', { class: 'row' }, tp, sl)), estEl, submit);
    if (!server && !/^SIM:|^REPLAY:|^MEME:/.test(sym) && !['bn', 'dx'].includes(ctx.getL().src)) t.append(h('div', { class: 'muted small' }, 'Orders fill on this symbol’s live price updates. CSV/demo data has none: use a SIM: or crypto symbol.'));
    return t;
  }
  // the board ranks by return, which rewards luck; the verdict says whether a result clears the bar
  const edgeTip = (e) => e && `Edge test: ${e.closedTrades} closed trades, t ${e.tStat ?? '—'} (needs ${e.tNeeded}). Full report: nec report`;
  function agentsView() {
    const wrap = h('div', { class: 'tp' });
    if (!server) {
      wrap.append(h('p', { class: 'small' }, 'AI agents trade through the NotEnoughCharts server. Start it on your PC:'),
        h('pre', { class: 'code' }, 'git clone https://github.com/ckrickie/notenoughcharts\ncd notenoughcharts\nnode server/server.mjs'),
        h('p', { class: 'small' }, 'Then open http://localhost:8787. Agents use the ', h('code', {}, 'nec'), ' CLI or the REST API, and their trades show up here live.'),
        h('a', { href: 'https://github.com/ckrickie/notenoughcharts#paper-trading-for-ai-agents', target: '_blank', rel: 'noopener' }, 'Setup guide (incl. OpenClaw skill)'));
      return wrap;
    }
    wrap.append(h('div', { class: 'muted small' }, 'Tick an account to show its trades and positions on the chart.'));
    wrap.append(h('button', { class: 'btn small danger', title: 'Owner key required in Settings. Stop all accounts.', onclick: () => confirmBox('Stop all accounts? This requests cancellation of open orders. Only the owner can resume accounts.', async () => { try { const r = await api('POST', '/api/kill', {}); toast(r.accounts.some((a) => a.cancelFailed) ? 'Kill switch on. Cancellation incomplete. Check open orders.' : `Kill switch on for ${r.killed} accounts`, 6000); refresh(); } catch (e) { toast(e.message); } }, 'Kill all') }, '⛔ Kill switch (owner only)'));
    st.board.forEach((a, i) => {
      const on = st.watched.has(a.id);
      wrap.append(h('label', { class: 'tp-row ag' },
        h('input', { type: 'checkbox', checked: on, onchange: (e) => { if (e.target.checked) st.watched.add(a.id); else st.watched.delete(a.id); store.set('watchAgents', [...st.watched]); loadFills(); refresh(); } }),
        h('div', {}, h('b', {}, `${i + 1}. ${a.name}${a.route === 'ibkr' ? ' · IBKR' : ''}${a.killed ? ' ⛔' : ''}`), h('div', { class: 'muted small', title: edgeTip(a.edge) }, `${fmt(a.equity, 2)} ${a.base} · ${a.trades} trades${a.winRatePct != null ? ' · ' + a.winRatePct + '% win' : ''} · DD ${a.maxDrawdownPct}%${a.edge ? ' · ' + a.edge.verdict : ''}`)),
        h('b', { class: 'r ' + ((a.returnPct ?? 0) >= 0 ? 'up' : 'down') }, a.returnPct == null ? '—' : (a.returnPct >= 0 ? '+' : '') + a.returnPct.toFixed(2) + '%')));
      const s = st.summaries[a.id];
      if (on && s) for (const p of s.positions) wrap.append(h('div', { class: 'muted small ag-pos', onclick: () => goto(p.symbol) }, `↳ ${short(p.symbol)} ${+p.qty.toFixed(6)} @ ${fmt(p.avg)} (${p.unrealized >= 0 ? '+' : ''}${fmt(p.unrealized, 2)})`));
    });
    if (!st.board.length) wrap.append(h('p', { class: 'muted small' }, 'No accounts yet. In a terminal: nec account create my-agent'));
    wrap.append(h('div', { class: 'cat' }, 'Connect an agent'), h('pre', { class: 'code' }, 'bash scripts/install-openclaw.sh\nnec account create qwen-1 --cash 10000\nnec buy SIM:FAST €500 --tp 260 --sl 240 --as qwen-1'));
    return wrap;
  }
  function memesView() {
    const wrap = h('div', { class: 'tp' });
    const setMode = (k, v) => { st[k] = v; store.set(k, v); st.realKey = ''; st.real = k === 'memeMode' ? null : st.real; render(); refresh(); };
    if (!server && st.memeMode === 'pump') st.memeMode = 'dex';
    wrap.append(h('div', { class: 'seg seg' + (server ? 4 : 3) }, ...[...(server ? [['pump', 'Pump']] : []), ['dex', 'DEX live'], ['binance', 'Binance'], ['sim', 'Simulated']].map(([k, l]) => h('button', { class: 'seg-b' + (st.memeMode === k ? ' on' : ''), onclick: () => setMode('memeMode', k) }, l))));
    if (st.memeMode === 'sim') {
      wrap.append(h('div', { class: 'muted small' }, 'Simulated meme coins on an AMM pool. A new one launches every few minutes. Most of them rug. Fates stay hidden until they hit; the stats are your only hints.'));
      const list = st.memes || [];
      for (const c of list) {
        const dead = c.status === 'dead', badge = dead ? '🪦' : c.status === 'moon' ? '🚀' : c.status === 'launch' ? '🆕' : c.status === 'fade' ? '📉' : '';
        wrap.append(h('div', { class: 'tp-row meme' + (dead ? ' dead' : ''), onclick: () => goto(c.symbol) },
          h('div', {}, h('b', {}, `${badge} ${c.symbol.slice(5)}`), h('div', { class: 'muted small' }, `${c.ageMin} min · liq ${fmt(c.liquidityEUR, 0)} € · ${c.holders} holders`),
            h('div', { class: 'small' }, h('span', { title: 'Liquidity pool locked?' }, c.lpLocked ? '🔒 LP' : '🔓 LP'), ` · dev ${c.devWalletPct}% · tax ${c.buyTaxPct}/${c.sellTaxPct}%${c.renounced ? ' · renounced' : ''}`),
            c.revealed ? h('div', { class: 'small ' + (c.revealed === 'moon' ? 'up' : 'down') }, 'Fate: ' + c.revealed + (c.events?.length ? ' — ' + c.events[c.events.length - 1].text : '')) : null),
          h('b', { class: 'r ' + (c.changeFromLaunchPct >= 0 ? 'up' : 'down') }, (c.changeFromLaunchPct >= 0 ? '+' : '') + fmt(c.changeFromLaunchPct, 1) + '%'), h('span')));
      }
      if (!list.length) wrap.append(h('div', { class: 'muted small' }, 'Loading launchpad…'));
      return wrap;
    }
    const pc = (x) => x == null ? '—' : (x >= 0 ? '+' : '') + (Math.abs(x) >= 1000 ? fmt(x, 0) : fmt(x, 1)) + '%';
    const eur = (x) => x == null ? '—' : x >= 1e6 ? fmt(x / 1e6, 1) + 'M €' : x >= 1e3 ? fmt(x / 1e3, 0) + 'k €' : fmt(x, 0) + ' €';
    const age = (t) => { if (!t) return '?'; const m = (Date.now() / 1000 - t) / 60; return m < 2 ? Math.round(m * 60) + ' s' : m < 60 ? Math.round(m) + ' min' : m < 2880 ? Math.round(m / 60) + ' h' : Math.round(m / 1440) + ' d'; };
    if (st.memeMode === 'pump') {
      wrap.append(h('div', { class: 'seg seg4' }, ...[['new', 'New'], ['hot', 'Active'], ['graduating', 'Near grad.'], ['mcap', 'Mcap']].map(([k, l]) => h('button', { class: 'seg-b' + (st.pumpSort === k ? ' on' : ''), onclick: () => setMode('pumpSort', k) }, l))));
      wrap.append(h('div', { class: 'muted small' }, 'Real pump.fun launches (live, delayed ~1 s). Orders work like pump.fun: fixed token amount, max SOL cost from your slippage, they land after 0.5–4 s and can fail, get dropped or get sandwiched. Agents only see aliases, never names.'));
      for (const c of st.real || []) wrap.append(h('div', { class: 'tp-row meme', onclick: () => goto(c.symbol) },
        h('div', {}, h('b', {}, c.name ? c.name.slice(0, 28) : c.symbol), h('div', { class: 'muted small' }, `${c.status === 'curve' ? 'curve ' + fmt(c.curvePct, 1) + '%' : c.status} · mcap ${eur(c.mcapEUR)} · ${age(Date.now() / 1000 - c.ageSec)} · dev ${c.devBuyPct}%`),
          c.dex ? h('div', { class: 'small' }, `5m buys/sells ${c.dex.buysM5 ?? '—'}/${c.dex.sellsM5 ?? '—'} · 1h vol ${c.dex.volH1Sol ?? '—'} SOL`) : null),
        h('b', { class: 'r ' + ((c.fromAthPct ?? 0) >= -10 ? 'up' : 'down') }, c.fromAthPct == null ? '—' : fmt(c.fromAthPct, 0) + '%'), h('span')));
    } else if (st.memeMode === 'binance') {
      wrap.append(h('div', { class: 'muted small' }, 'Real meme coins on Binance spot. Fills use the live bid/ask plus Binance\'s 0.10% taker fee. Round trip = spread + 2 × fee.'));
      for (const c of st.real || []) wrap.append(h('div', { class: 'tp-row meme', onclick: () => goto(c.id) },
        h('div', {}, h('b', {}, c.name), h('div', { class: 'muted small' }, `24h vol ${eur(c.volEUR24)} · spread ${c.spreadBps ?? '—'} bp · round trip ${c.roundTripPct ?? '—'}%`)),
        h('b', { class: 'r ' + (c.chg24 >= 0 ? 'up' : 'down') }, pc(c.chg24)), h('span')));
    } else {
      wrap.append(h('div', { class: 'meme-ctl' },
        h('select', { onchange: (e) => setMode('memeNet', e.target.value) }, ...['solana', 'base', 'bsc', 'eth', 'arbitrum'].map((n) => h('option', { value: n, ...(n === st.memeNet ? { selected: '' } : {}) }, DEX_NETWORKS[n].name))),
        h('div', { class: 'seg' }, ...[['trending', 'Trending'], ['new', 'New pools']].map(([k, l]) => h('button', { class: 'seg-b' + (st.memeKind === k ? ' on' : ''), onclick: () => setMode('memeKind', k) }, l)))));
      wrap.append(h('div', { class: 'muted small' }, 'Real pools, right now (GeckoTerminal / DexScreener). Paper swaps pay the pool fee, gas, price impact vs. real liquidity and token taxes; GoPlus honeypots can\'t be sold. “RT” = cost of buying and instantly selling 100 €.'));
      for (const p of st.real || []) {
        const q = quoteFromPair({ ...p, labels: [] }, {}), rt = p.liquidityUsd >= 500 ? Math.min(100, roundTrip(q, 108).pct) : null, risky = !(p.liquidityUsd >= 5000);
        wrap.append(h('div', { class: 'tp-row meme' + (risky ? ' dead' : ''), onclick: () => goto(p.id) },
          h('div', {}, h('b', {}, p.name), h('div', { class: 'muted small' }, `${p.dex} · ${age(p.created)} · liq ${eur(p.liquidityEUR)} · mcap ${eur(p.mcapEUR)}`),
            h('div', { class: 'small' }, `1h ${pc(p.chg?.h1)} · vol 24h ${eur(p.vol?.h24 != null && p.liquidityEUR && p.liquidityUsd ? p.vol.h24 * p.liquidityEUR / p.liquidityUsd : null)} · fee ${q.feeBps / 100}% · `, h('span', { class: rt == null || rt > 5 ? 'down' : '' }, `RT ${rt == null ? 'no liquidity' : rt >= 100 ? '≥100%' : rt + '%'}`))),
          h('b', { class: 'r ' + ((p.chg?.h24 ?? 0) >= 0 ? 'up' : 'down') }, pc(p.chg?.h24)), h('span')));
      }
    }
    if (st.realErr) wrap.append(h('div', { class: 'small down' }, st.realErr));
    else if (!st.real) wrap.append(h('div', { class: 'muted small' }, 'Loading…'));
    else if (!st.real.length) wrap.append(h('div', { class: 'muted small' }, 'Nothing here right now.'));
    return wrap;
  }
  const short = (s) => /^DEX:/.test(s) ? (st.names[s] || (ctx.getL().sym === s && ctx.getS().meta?.name) || 'DEX ' + s.split(':')[2].slice(0, 6) + '…') : s.replace(/^(BINANCE|STOOQ|TD|FH|ALP|IB):/, '');
  const goto = (sym) => /^PUMP:/.test(sym) ? ctx.load('nec', sym, '15s') : ctx.load(server ? 'nec' : /^(SIM|MEME):/.test(sym) ? 'sim' : /^DEX:/.test(sym) ? 'dx' : 'bn', server ? sym : sym.replace(/^BINANCE:/, ''));
  const confirmBox = (msg, yes, label = 'Reset') => { const close = modal('Are you sure?', h('div', {}, h('p', {}, msg), h('div', { class: 'row end' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), h('button', { class: 'btn danger', onclick: () => { close(); yes(); } }, label)))); };
  async function act(fn, okMsg) { try { const r = await fn(); if (okMsg) toast(okMsg); else if (r?.status) toast(`${r.side?.toUpperCase() || ''} ${r.qty ?? ''} → ${r.status}${r.avgFill ? ' @ ' + fmt(r.avgFill) : ''}`); } catch (e) { toast(e.message, 4000); } loadFills(); refresh(); }
  function newAccount() {
    const name = h('input', { type: 'text', placeholder: 'Name, e.g. manual or qwen-1' }), cash = h('input', { type: 'number', value: 10000 }), base = h('select', {}, ...['EUR', 'USD'].map((c) => h('option', { value: c }, c)));
    const lev = h('input', { type: 'number', value: 1, min: 1, max: 20 }), short_ = h('input', { type: 'checkbox', checked: true });
    const close = modal('New paper account', h('div', { class: 'form' },
      h('label', {}, h('span', {}, 'Name'), name), h('label', {}, h('span', {}, 'Starting cash'), cash), h('label', {}, h('span', {}, 'Currency'), base),
      h('label', {}, h('span', {}, 'Max leverage'), lev), h('label', {}, h('span', {}, 'Allow short selling'), short_),
      h('div', { class: 'row end' }, h('button', { class: 'btn primary', onclick: async () => {
        try { const a = await B.create({ name: name.value.trim(), cash: +cash.value, base: base.value, leverage: +lev.value, allowShort: short_.checked }); st.account = a.id; store.set('tradeAccount', a.id); close(); toast('Account created'); refresh(); }
        catch (e) { toast(e.message, 4000); }
      } }, 'Create'))));
  }

  // ---------------------------------------------------------------- public
  return {
    /** from the order book: limit order at a clicked price */
    prefill({ side, type, price }) { st.side = side; st.type = type; st.px = +(+price).toPrecision(10); st.tab = 'trade'; store.set('sideTab', 'trade'); render(); refresh(); },
    /** your open orders on a symbol, for markers in the order book */
    myOrders(sym) { const s = st.summaries[st.account]; return (s?.openOrders || []).filter((o) => o.symbol === sym && (o.limit || o.stop)).map((o) => ({ side: o.side, type: o.type, qty: o.qty - (o.filled || 0), price: o.limit ?? o.stop })); },
    setTab(tab) { st.tab = tab; store.set('sideTab', tab); render(); if (tab !== 'watch') refresh(); },
    get tab() { return st.tab; },
    onSymbol() { const sym = ctx.getL().sym; if (st.lastSym && st.lastSym !== sym) { st.px = undefined; st.tp = st.sl = undefined; } st.lastSym = sym; loadFills(); refresh(); },
    onMainSeries() { st.markers = null; overlays(); },
    onQuote(q) { if (local) local.onQuote(q); },
    start() { refresh(); loadFills(); clearInterval(st.timer); st.timer = setInterval(() => { if (!document.hidden && (st.tab !== 'watch' || st.watched.size || st.account)) refresh(); }, server ? 2000 : 1000); },
    render,
  };
}
