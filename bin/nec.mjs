#!/usr/bin/env node
// nec — tiny CLI for the NotEnoughCharts paper-trading server. Built for AI agents:
// short commands, compact one-line-per-item output, --json for raw data.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HELP = `nec — NotEnoughCharts (simulated by default, check routing before use)

  nec quote SYM [SYM…]                 last/bid/ask
  nec bars SYM [interval] [n]          OHLCV, default 1h 20
  nec ind SYM [interval] STUDY…        latest indicator values, e.g. nec ind BTCUSDT 15m rsi macd ema:50 bb:20:2
  nec indicators                       list all indicator ids and inputs
  nec flow SYM [interval] [n]          footprint per bar: delta, CVD, POC, imbalances (Binance pairs, tick replays)
           [--rows] [--row 5] [--ratio 3]   --rows prints every price level as bid×ask
  nec cone SYM [interval] [horizon]    options-implied (Deribit) or realized ±1σ/±2σ range [--above PRICE → probability]
  nec search TEXT                      find symbols
  nec account create NAME [--cash 10000] [--base EUR] [--leverage 1] [--no-short] [--fee-bps 5] [--slippage-bps 2]
  nec account use NAME | list | delete NAME | reset [--cash N]
  nec status                           cash, equity, P&L, positions, open orders
  nec buy SYM QTY [--limit P] [--stop P] [--tp P] [--sl P] [--tif gtc|day|ioc] [--note TEXT]
  nec sell SYM QTY [...same]           (QTY can be "€500" or "500eur" to size by money)
  nec close [SYM|all]                  market-close positions
  nec orders [--all] | cancel ID|all | fills [n] | equity
  nec report [--trades N]              closed trades, costs and an edge-or-luck verdict (N = list the newest trades)
  nec board                            leaderboard of visible accounts, with each one's verdict
  nec markets | sim SYM [--speed X] [--vol V] [--tps N] [--pause|--resume]
  nec memes                            simulated meme coin launchpad (most of them rug)
  nec memes --real                     real meme coins on Binance (spread, 0.10% fee)
  nec dex trending|new [network]       real DEX pools right now (default solana; eth, base, bsc, …)
  nec dex search TEXT [--network N]    find a pool → id DEX:<network>:<pool>
  nec dex info DEX:…                   price, liquidity, swap fee, network fee, honeypot/tax flags, round-trip cost
  nec pump feed [new|hot|graduating|mcap]   REAL pump.fun launches (names hidden, aliases PUMP:XXXXXX)
  nec pump info PUMP:X                 curve %, mcap, dev buy, activity, fee
  nec pump buy PUMP:X 0.1 [--slip 10] [--prio 0.0005] [--protect]   spend 0.1 SOL (or "€5"); waits for the tx result
  nec pump sell PUMP:X 50%|all|TOKENS [--slip 10] [--prio …]
  nec pump config | status             execution model (latency, fees, sandwich odds)
  nec quant replay AAPL [--date YYYY-MM-DD] [--from 09:25] [--to 10:30] [--speed 1] [--latency 150] [--paused]
                                       replay a past US session tick by tick (Alpaca SIP, point in time); trade it with buy/sell
  nec quant info|news|tape REPLAY:…    replay clock, headlines published so far, last prints
  nec quant run STRATEGY.mjs AAPL [--date …] [--from …] [--to …] [--latency 150] [--cash 100000] [--csv fills.csv]
                                       headless backtest at full speed (millions of events/s), same execution model
  nec limits [--max-order 500] [--max-position 2000] [--max-daily-loss 3] [--max-orders-per-min 10] [--symbols A,B]
  nec kill [--all] | unkill            stop your account. Global stop, unkill, limits and reset require owner access
  nec whoami                           agent or owner?   Owner commands read NEC_OWNER_KEY from the environment
  nec mode [delayed|live]              data mode (live is locked until IBKR is connected)
  nec ibkr                             Interactive Brokers gateway + trading lock status (owner only)
  nec replay SYM [interval] [--speed BARS_PER_SEC] [--bars N]
  nec watch SYM [seconds]              stream ticks

Symbols: BTCUSDT (Binance live), SIM:FAST (simulated, 20 ticks/s), MEME:… (rug-pull sim), AAPL / VOW3.DE / 4751.JP (stocks, delayed).
IBKR-routed account: nec account create NAME --ibkr DU1234567 (requires owner access and paper routing on the server)
Global: --json  --as NAME (act as another saved account)  NEC_URL (default http://127.0.0.1:8787)`;

const argv = process.argv.slice(2);
const flags = {}, pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) { const k = a.slice(2); const nx = argv[i + 1]; if (nx != null && !nx.startsWith('--')) { flags[k] = nx; i++; } else flags[k] = true; }
  else pos.push(a);
}
const CFG_DIR = process.env.NEC_HOME || path.join(os.homedir(), '.nec'), CFG = path.join(CFG_DIR, 'config.json');
const cfg = (() => { try { return JSON.parse(fs.readFileSync(CFG, 'utf8')); } catch (e) { return { accounts: {} }; } })();
const saveCfg = () => { fs.mkdirSync(CFG_DIR, { recursive: true }); fs.writeFileSync(CFG, JSON.stringify(cfg, null, 2), { mode: 0o600 }); };
const BASE = (process.env.NEC_URL || cfg.url || 'http://127.0.0.1:8787').replace(/\/$/, '');
const asName = flags.as || process.env.NEC_ACCOUNT || cfg.current;
const selected = () => {
  if (process.env.NEC_ACCOUNT_ID && process.env.NEC_TOKEN) return { id: process.env.NEC_ACCOUNT_ID, token: process.env.NEC_TOKEN, name: asName };
  return asName && cfg.accounts[asName];
};
const me = () => {
  const a = selected(); if (!a) die(asName ? `no saved account "${asName}" — run: nec account create ${asName}` : 'no account selected — run: nec account create NAME');
  return a;
};
function die(msg) { console.error('error: ' + msg); process.exit(1); }

async function api(method, p, body, auth) {
  let res;
  try { res = await fetch(BASE + p, { method, redirect: 'error', headers: { 'content-type': 'application/json', ...(auth ? { authorization: 'Bearer ' + auth } : {}), ...(process.env.NEC_OWNER_KEY ? { 'x-nec-owner': process.env.NEC_OWNER_KEY } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
  catch (e) { die(`cannot reach ${BASE} — is the server running? (node server/server.mjs)`); }
  const j = await res.json().catch(() => ({ error: 'bad response ' + res.status }));
  if (!res.ok) die(j.error || res.status);
  return j;
}
const out = (j, text) => { if (flags.json) console.log(JSON.stringify(j, null, 0)); else console.log(typeof text === 'function' ? text(j) : text); };
const n = (x, d) => x == null ? '—' : (Math.abs(x) >= 1000 ? x.toLocaleString('en-US', { maximumFractionDigits: d ?? 2 }) : d != null ? (+x).toFixed(d) : Math.abs(x) >= 1 || x === 0 ? (+x).toFixed(2) : String(+(+x).toPrecision(4)));
const pct = (x) => x == null ? '—' : (x >= 0 ? '+' : '') + (+x).toLocaleString('en-US', { maximumFractionDigits: 2, minimumFractionDigits: 2 }) + '%';
const qf = (x) => String(+(+x).toFixed(6));
const sgn = (x) => (x >= 0 ? '+' : '') + n(x);
const time = (t) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ');

function orderBody(side) {
  const [sym, q] = [pos[1], pos[2]]; if (!sym || !q) die(`usage: nec ${side} SYM QTY [--limit P] [--stop P]`);
  const money = String(q).match(/^(?:€|eur)?([\d.]+)(?:€|eur)?$/i);
  const b = { symbol: sym, side };
  if (/€|eur/i.test(q) && money) b.notional = +money[1]; else b.qty = +q;
  for (const k of ['limit', 'stop', 'tp', 'sl']) if (flags[k] != null) b[k] = +flags[k];
  if (flags.tif) b.tif = flags.tif; if (flags.note) b.note = flags.note; if (flags.type) b.type = flags.type;
  return b;
}
const fmtOrder = (o) => `${o.id} ${o.side.toUpperCase()} ${qf(o.qty)} ${o.symbol} ${o.type}${o.limit ? ' lim ' + n(o.limit) : ''}${o.stop ? ' stop ' + n(o.stop) : ''} → ${o.status}${o.avgFill ? ' @ ' + n(o.avgFill) : ''}${o.reason ? ' (' + o.reason + ')' : ''}${o.waiting ? ' (' + o.waiting + ')' : ''}`;
const fmtStatus = (s) => [
  `${s.killed ? '[KILLED: ' + s.killed + '] ' : ''}${s.route === 'ibkr' ? '[IBKR ' + s.ibAccount + (s.paper ? ' paper' : ' REAL') + '] ' : ''}${s.name} [${s.base}] equity ${n(s.equity)} (${pct(s.returnPct)}) cash ${n(s.cash)} uPnL ${sgn(s.unrealized)} rPnL ${sgn(s.realized)} fees ${n(s.fees)} maxDD ${n(s.maxDrawdownPct)}% bp ${n(s.buyingPower)}`,
  ...s.positions.map((p) => `  POS ${p.symbol} ${qf(p.qty)} @ ${n(p.avg)} now ${n(p.price)} ${p.ccy} value ${n(p.value)} uPnL ${sgn(p.unrealized)} (${pct(p.unrealizedPct)})${p.stale ? ' [no live quote]' : ''}`),
  ...s.openOrders.map((o) => '  ORD ' + fmtOrder(o)),
  s.positions.length || s.openOrders.length ? '' : '  (flat, no open orders)',
].filter(Boolean).join('\n');

const dur = (s) => s == null ? '—' : s < 90 ? Math.round(s) + 's' : s < 5400 ? Math.round(s / 60) + 'm' : s < 172800 ? n(s / 3600, 1) + 'h' : n(s / 86400, 1) + 'd';
const fmtReport = (r) => {
  const t = r.trades, e = r.edge, c = r.costs, b = r.base, pf = t.profitFactor ?? (t.grossProfit > 0 ? '∞' : null);
  return [
    `${r.account} [${b}] equity ${n(r.result.equity)} (${pct(r.result.returnPct)}) · max DD ${n(r.result.maxDrawdownPct)}% · now ${n(r.result.drawdownPct)}% below peak${r.result.openPositions ? ` · ${r.result.openPositions} open (uPnL ${sgn(r.result.unrealized)})` : ''}`,
    `${t.closed} closed trades · net ${t.net == null ? '—' : sgn(t.net)} ${b} · win ${t.winRatePct == null ? '—' : n(t.winRatePct) + '%'} · avg win ${t.avgWin == null ? '—' : sgn(t.avgWin)} · avg loss ${t.avgLoss == null ? '—' : sgn(t.avgLoss)} · payoff ${n(t.payoff)} · profit factor ${pf == null ? '—' : typeof pf === 'string' ? pf : n(pf)} · avg hold ${dur(t.avgHoldSec)}`,
    `costs ${n(c.total)} ${b}${c.pctOfGross != null ? ` (${n(c.pctOfGross, 0)}% of gross profit)` : ''}${c.other ? ` incl. ${n(c.other)} outside trades` : ''}`,
    `expectancy ${e.expectancy == null ? '—' : sgn(e.expectancy)} ${b}/trade after all costs · t ${e.tStat == null ? '—' : n(e.tStat)} (needs ≥ ${n(e.tNeeded)} with ${e.tests} account${e.tests > 1 ? 's' : ''})${e.tradesNeeded ? ` · ~${e.tradesNeeded.toLocaleString('en-US')} trades to tell at this edge` : ''}`,
    `VERDICT ${e.verdict}: ${e.summary}`,
    ...e.flags.map((f) => '  ! ' + f.message),
    r.bySymbol.length ? 'by symbol: ' + r.bySymbol.slice(0, 6).map((s) => `${s.symbol} ${sgn(s.pnl)} (${s.trades})`).join(' · ') : '',
    ...(r.recent || []).map((x) => `  ${x.closed != null ? time(x.closed) : '?'} ${x.side.toUpperCase().padEnd(5)} ${x.symbol} ${qf(x.qty)} held ${dur(x.holdSec)} pnl ${sgn(x.pnl)}${x.returnPct != null ? ' (' + pct(x.returnPct) + ')' : ''} fees ${n(x.fees)}${x.partial ? ' [start trimmed]' : ''}`),
  ].filter(Boolean).join('\n');
};

const cmd = pos[0];
switch (cmd) {
  case undefined: case 'help': case '-h': console.log(HELP); break;
  case 'quote': {
    if (!pos[1]) die('usage: nec quote SYM [SYM…]');
    const j = await api('GET', '/api/quote?symbols=' + encodeURIComponent(pos.slice(1).join(',')));
    const qs = j.quotes || [j];
    out(j, qs.map((q) => q.error ? `${q.symbol} error: ${q.error}` : `${q.symbol} ${n(q.last)} ${q.ccy} bid ${n(q.bid)} ask ${n(q.ask)} ${time(q.time)}${q.delayed ? ' (delayed)' : ''}`).join('\n'));
    break;
  }
  case 'bars': {
    const j = await api('GET', `/api/bars?symbol=${encodeURIComponent(pos[1] || die('usage: nec bars SYM [interval] [n]'))}&interval=${pos[2] || '1h'}&limit=${pos[3] || 20}`);
    out(j, `${j.symbol} ${j.interval} (${j.ccy}) time,open,high,low,close,volume\n` + j.bars.map((b) => [time(b.time), n(b.open), n(b.high), n(b.low), n(b.close), Math.round(b.volume)].join(',')).join('\n'));
    break;
  }
  case 'flow': case 'footprint': {
    const sym = pos[1] || die('usage: nec flow SYM [interval] [n] [--rows] [--row R] [--ratio 3]');
    const j = await api('GET', `/api/footprint?symbol=${encodeURIComponent(sym)}&interval=${pos[2] || '1m'}&n=${pos[3] || 10}&rows=${!!flags.rows}${flags.row ? '&row=' + flags.row : ''}${flags.ratio ? '&ratio=' + flags.ratio : ''}`);
    out(j, `${j.symbol} ${j.interval} rows ${j.row} · imbalance ${j.ratio}× · ${j.method}\n` + j.bars.map((b) => `${time(b.time)}${b.complete ? '' : '*'} Δ ${sgn(b.delta)} vol ${n(b.volume)} CVD ${sgn(b.cvd)} POC ${n(b.poc)}${b.stackedBuy.length ? ' STACKED BUY ' + b.stackedBuy.map((z) => n(z[0]) + '–' + n(z[1])).join(',') : ''}${b.stackedSell.length ? ' STACKED SELL ' + b.stackedSell.map((z) => n(z[0]) + '–' + n(z[1])).join(',') : ''} imb buy ${b.buyImbalances.length} sell ${b.sellImbalances.length}`
      + (b.rows ? '\n' + [...b.rows].reverse().map((r) => `    ${n(r[0]).padStart(12)}  ${n(r[1]).padStart(10)} × ${n(r[2]).padEnd(10)}${r[0] === b.poc ? ' POC' : ''}${b.buyImbalances.includes(r[0]) ? ' buy-imb' : ''}${b.sellImbalances.includes(r[0]) ? ' sell-imb' : ''}`).join('\n') : '')).join('\n') + '\n(* = bar still open; bid = sold into the bid, ask = bought from the ask)');
    break;
  }
  case 'cone': {
    const sym = pos[1] || die('usage: nec cone SYM [interval] [horizon bars] [--above PRICE]');
    const j = await api('GET', `/api/cone?symbol=${encodeURIComponent(sym)}&interval=${pos[2] || '1h'}&horizon=${pos[3] || 24}${flags.above ? '&above=' + flags.above : ''}`);
    out(j, `${j.symbol} ${n(j.price)} ${j.ccy} · ${j.source}\n` + j.cone.map((c) => `+${c.bars} bars (${time(c.time)}): σ ${c.sigmaAnnualPct}%/yr → ±1σ ${c.movePct1Sigma}%  −2σ ${n(c.minus2)}  −1σ ${n(c.minus1)}  +1σ ${n(c.plus1)}  +2σ ${n(c.plus2)}`).join('\n') + (j.probAbovePct != null ? `\nP(above ${flags.above} at the horizon) ≈ ${j.probAbovePct}%` : '') + '\n' + j.note);
    break;
  }
  case 'ind': case 'indicators': {
    if (cmd === 'indicators' || !pos[1]) { const j = await api('GET', '/api/indicators/list'); out(j, j.indicators.map((d) => `${d.id.padEnd(11)} ${d.name}${d.overlay ? ' (overlay)' : ''} | ${d.inputs.join(' ')} | out: ${d.outputs.join(',')}`).join('\n')); break; }
    const ivs = ['1s', '5s', '15s', '1m', '5m', '15m', '30m', '1h', '2h', '4h', '1d', '1w', '1M'];
    let iv = '1h', studies = pos.slice(2); if (ivs.includes(pos[2])) { iv = pos[2]; studies = pos.slice(3); }
    const j = await api('GET', `/api/indicators?symbol=${encodeURIComponent(pos[1])}&interval=${iv}&last=${flags.last || 3}&studies=${encodeURIComponent((studies.length ? studies : ['rsi', 'macd']).join(','))}`);
    out(j, `${j.symbol} ${j.interval} close ${j.close.map((x) => n(x)).join(' → ')}  (last ${j.close.length} bars, newest right)\n` + j.studies.map((s) => s.error ? `${s.spec}: error ${s.error}` : `${s.spec.padEnd(10)} ` + Object.entries(s.outputs).map(([k, v]) => `${k}=${v.map((x) => x == null ? '—' : n(x, Math.abs(x) < 1 ? 4 : 2)).join('→')}`).join('  ')).join('\n'));
    break;
  }
  case 'search': { const j = await api('GET', '/api/search?q=' + encodeURIComponent(pos.slice(1).join(' '))); out(j, j.results.map((r) => `${r.id.padEnd(22)} ${r.type || ''} ${r.name || ''}`).join('\n') || 'no results'); break; }
  case 'account': {
    const sub = pos[1];
    if (sub === 'create') {
      const name = pos[2] || die('usage: nec account create NAME');
      const j = await api('POST', '/api/accounts', { name, ...(flags.ibkr ? { route: 'ibkr', ibAccount: flags.ibkr === true ? undefined : flags.ibkr } : {}), cash: flags.cash ? +flags.cash : undefined, base: flags.base, leverage: flags.leverage ? +flags.leverage : undefined, allowShort: !flags['no-short'], feeBps: flags['fee-bps'] != null ? +flags['fee-bps'] : undefined, slippageBps: flags['slippage-bps'] != null ? +flags['slippage-bps'] : undefined });
      cfg.accounts[name] = { id: j.id, token: j.token, name }; cfg.current = name; cfg.url = BASE; saveCfg();
      out(j, j.route === 'ibkr' ? `created ${name} → IBKR ${j.ibAccount} (${j.paper ? 'paper' : 'REAL MONEY'}); limits ${JSON.stringify(j.limits)}; now active.` : `created ${name} (${j.id}) with ${n(j.cash)} ${j.base}; now active. Token saved in ${CFG}`);
    } else if (sub === 'use') { const name = pos[2]; if (!cfg.accounts[name]) die(`unknown saved account ${name}. Saved: ${Object.keys(cfg.accounts).join(', ') || 'none'}`); cfg.current = name; saveCfg(); console.log('active account: ' + name); }
    else if (sub === 'list' || !sub) { const j = await api('GET', '/api/accounts', null, selected()?.token); out(j, j.accounts.map((a) => `${a.name === cfg.current ? '*' : ' '} ${a.name.padEnd(16)} ${a.id} equity ${n(a.equity)} ${a.base} ${pct(a.returnPct)}${cfg.accounts[a.name] ? '' : '  (no token here)'}`).join('\n') || 'no accounts'); }
    else if (sub === 'delete') { const a = cfg.accounts[pos[2]] || die('unknown saved account'); await api('DELETE', '/api/accounts/' + a.id, null, a.token); delete cfg.accounts[pos[2]]; if (cfg.current === pos[2]) delete cfg.current; saveCfg(); console.log('deleted ' + pos[2]); }
    else if (sub === 'reset') { const a = me(); const j = await api('POST', `/api/accounts/${a.id}/reset`, { cash: flags.cash ? +flags.cash : undefined }, a.token); out(j, fmtStatus); }
    else die('usage: nec account create|use|list|delete|reset');
    break;
  }
  case 'status': case 'positions': case 'balance': { const a = me(); const j = await api('GET', '/api/accounts/' + a.id, null, a.token); out(j, fmtStatus); break; }
  case 'buy': case 'sell': { const a = me(); const j = await api('POST', `/api/accounts/${a.id}/orders`, orderBody(cmd), a.token); out(j, fmtOrder); break; }
  case 'close': { const a = me(); const j = await api('POST', `/api/accounts/${a.id}/close`, pos[1] && pos[1] !== 'all' ? { symbol: pos[1] } : {}, a.token); out(j, j.orders.map(fmtOrder).join('\n') || 'nothing to close'); break; }
  case 'orders': { const a = me(); const j = await api('GET', `/api/accounts/${a.id}/orders?status=${flags.all ? 'all' : 'open'}`, null, a.token); out(j, j.orders.map(fmtOrder).join('\n') || 'no open orders'); break; }
  case 'cancel': { const a = me(); const j = await api('DELETE', `/api/accounts/${a.id}/orders` + (pos[1] && pos[1] !== 'all' ? '/' + pos[1] : ''), null, a.token); out(j, `canceled ${j.canceled}`); break; }
  case 'fills': { const a = me(); const j = await api('GET', `/api/accounts/${a.id}/fills?limit=${pos[1] || 20}`, null, a.token); out(j, j.fills.map((f) => `${time(f.time)} ${f.side.toUpperCase()} ${qf(f.qty)} ${f.symbol} @ ${n(f.price)} fee ${n(f.fee)}${f.costs?.impactBps ? ' impact ' + f.costs.impactBps + 'bp' : ''}${f.realized ? ' realized ' + sgn(f.realized) : ''}${f.note ? ' [' + f.note + ']' : ''}`).join('\n') || 'no fills'); break; }
  case 'equity': { const a = me(); const j = await api('GET', `/api/accounts/${a.id}/equity`, null, a.token); out(j, j.equity.slice(-30).map((e) => `${time(e.t)} ${n(e.v)}`).join('\n')); break; }
  case 'report': { const a = me(); const j = await api('GET', `/api/accounts/${a.id}/report?trades=${Math.max(0, +flags.trades || 0)}`, null, a.token); out(j, fmtReport); break; }
  case 'board': case 'leaderboard': { const j = await api('GET', '/api/leaderboard', null, selected()?.token); out(j, j.leaderboard.map((a, i) => `${i + 1}. ${a.name.padEnd(16)} ${pct(a.returnPct).padStart(8)} equity ${n(a.equity)} ${a.base} maxDD ${n(a.maxDrawdownPct)}% trades ${a.trades}${a.winRatePct != null ? ' win ' + n(a.winRatePct) + '%' : ''}${a.edge ? ` · ${a.edge.verdict}${a.edge.tStat != null ? ` t ${n(a.edge.tStat)}/${n(a.edge.tNeeded)}` : ''}` : ''}`).join('\n') || 'no accounts'); break; }
  case 'markets': { const j = await api('GET', '/api/markets'); out(j, j.markets.map((m) => `${m.symbol} speed ${m.speed}${m.unit ? ' ' + m.unit : 'x'}${m.paused ? ' PAUSED' : ''}${m.regime ? ' regime ' + m.regime : ''}${m.progress != null ? ' ' + Math.round(m.progress * 100) + '%' : ''}`).join('\n') || 'no simulated markets running'); break; }
  case 'sim': {
    const sym = pos[1] || die('usage: nec sim SIM:FAST [--speed 60] [--vol 1.5] [--tps 50] [--pause|--resume]');
    const b = {}; for (const k of ['speed', 'vol', 'drift', 'tps', 'jumps', 'spreadBps']) if (flags[k] != null) b[k] = +flags[k];
    if (flags.pause) b.paused = true; if (flags.resume) b.paused = false;
    const j = await api('POST', '/api/markets/' + encodeURIComponent(sym.includes(':') ? sym : 'SIM:' + sym), b); out(j, JSON.stringify(j)); break;
  }
  case 'replay': {
    const j = await api('POST', '/api/replay', { symbol: pos[1] || die('usage: nec replay SYM [interval] [--speed N]'), interval: pos[2] || '1m', speed: flags.speed ? +flags.speed : 10, bars: flags.bars ? +flags.bars : 2000 });
    out(j, `replay running as ${j.id}: ${j.bars} bars at ${j.speed} bars/sec. Trade it like any symbol.`); break;
  }
  case 'watch': {
    const sym = pos[1] || die('usage: nec watch SYM [seconds]'); const secs = +(pos[2] || 10);
    const res = await fetch(`${BASE}/api/stream?symbols=${encodeURIComponent(sym)}&hz=${flags.hz || 5}`).catch(() => die('cannot reach ' + BASE));
    const reader = res.body.getReader(), dec = new TextDecoder(); let buf = '';
    setTimeout(() => { reader.cancel(); process.exit(0); }, secs * 1000);
    for (;;) {
      const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value, { stream: true });
      let i; while ((i = buf.indexOf('\n\n')) >= 0) { const chunk = buf.slice(0, i); buf = buf.slice(i + 2); const ev = chunk.match(/^event: (.+)$/m)?.[1], data = chunk.match(/^data: (.+)$/m)?.[1]; if (ev === 'tick') { const t = JSON.parse(data); console.log(flags.json ? data : `${new Date(t.t * 1000).toISOString().slice(11, 23)} ${t.s} ${n(t.p)} bid ${n(t.b)} ask ${n(t.a)}${t.v ? ' vol ' + t.v : ''}`); } }
    }
    break;
  }
  case 'memes': if (flags.real) { const j = await api('GET', '/api/memes/binance'); out(j, j.coins.map((c) => `${c.id.padEnd(22)} ${n(c.last).padStart(12)} ${pct(c.chg24).padStart(8)} vol24 ${n(c.volEUR24 / 1e6, 1)}M€ spread ${n(c.spreadBps, 1)}bp fee ${c.feeBps}bp → round trip ${n(c.roundTripPct, 3)}%`).join('\n')); break; } else { const j = await api('GET', '/api/memes'); out(j, j.coins.map((c) => `${c.symbol.padEnd(20)} ${c.status.padEnd(8)} ${String(c.ageMin).padStart(4)}m liq ${n(c.liquidityEUR, 0).padStart(8)}€ ${pct(c.changeFromLaunchPct).padStart(9)} LP ${c.lpLocked ? 'locked' : 'UNLOCKED'} dev ${c.devWalletPct}% tax ${c.buyTaxPct}/${c.sellTaxPct}% holders ${c.holders}${c.revealed ? ' → ' + c.revealed : ''}`).join('\n')); break; }
  case 'dex': {
    const sub = pos[1], eur = (x) => x == null ? '—' : x >= 1e6 ? n(x / 1e6, 1) + 'M€' : x >= 1e3 ? n(x / 1e3, 0) + 'k€' : n(x, 0) + '€';
    const age = (t) => { if (!t) return '?'; const m = (Date.now() / 1000 - t) / 60; return m < 60 ? Math.round(m) + 'm' : m < 2880 ? Math.round(m / 60) + 'h' : Math.round(m / 1440) + 'd'; };
    const row = (p) => `${p.id}\n   ${p.name.padEnd(22)} ${String(p.dex).padEnd(12)} $${n(p.priceUsd)} 1h ${pct(p.chg?.h1)} 24h ${pct(p.chg?.h24)} liq ${eur(p.liquidityEUR)} mcap ${eur(p.mcapEUR)} age ${age(p.created)}`;
    if (sub === 'trending' || sub === 'new') { const j = await api('GET', `/api/dex/${sub}?network=${pos[2] || flags.network || 'solana'}`); out(j, j.pools.map(row).join('\n') || 'none'); break; }
    if (sub === 'search') { const j = await api('GET', `/api/dex/search?q=${encodeURIComponent(pos.slice(2).join(' '))}&network=${flags.network || 'all'}`); out(j, j.pools.map(row).join('\n') || 'no pools'); break; }
    if (sub === 'info') {
      const j = await api('GET', '/api/dex/info?symbol=' + encodeURIComponent(pos[2] || die('usage: nec dex info DEX:<network>:<pool>')));
      const s = j.security, rt = (r) => `${r.pct}% (fees ${r.parts.swapFees}% + impact ${r.parts.impact}% + taxes ${r.parts.taxes}% + network ${r.parts.network}%)`;
      out(j, [`${j.name} on ${j.dex} (${j.network})  ${j.url || ''}`, `price $${n(j.priceUsd)}  liquidity $${n(j.liquidityUsd, 0)}  mcap $${n(j.mcap, 0)}  24h vol $${n(j.vol?.h24, 0)}  24h ${pct(j.chg?.h24)}`,
        `swap fee ${j.fee.swapBps / 100}% (${j.fee.source})  network ≈ $${j.fee.networkUsd}/swap${j.fee.concentrated ? '  [concentrated liquidity: real depth near price is usually deeper than modelled]' : ''}`,
        s ? `security (${s.source}): ${s.canSell === false ? 'CANNOT SELL — honeypot' : 'sellable'}${s.taxBuy || s.taxSell ? ` tax ${(s.taxBuy * 100).toFixed(1)}/${(s.taxSell * 100).toFixed(1)}%` : ''}${s.flags.length ? '  ⚠ ' + s.flags.join('; ') : '  no red flags found'}` : 'security: no data',
        `round trip 100 USD: ${rt(j.roundTrip100)}`, `round trip 1000 USD: ${rt(j.roundTrip1000)}`].join('\n'));
      break;
    }
    die('usage: nec dex trending|new [network] | search TEXT | info DEX:<network>:<pool>');
  }
  case 'limits': {
    const a = me(); const map = { 'max-order': 'maxOrderEUR', 'max-position': 'maxPositionEUR', 'max-daily-loss': 'maxDailyLossPct', 'max-orders-per-min': 'maxOrdersPerMin', symbols: 'allowedSymbols' };
    const b = {}; for (const [f, k] of Object.entries(map)) if (flags[f] != null) b[k] = flags[f] === 'off' ? null : flags[f];
    if (!Object.keys(b).length) { const s = await api('GET', '/api/accounts/' + a.id, null, a.token); out(s, 'limits: ' + JSON.stringify(s.limits || {}) + (s.killed ? '  KILLED: ' + s.killed : '')); break; }
    const j = await api('POST', `/api/accounts/${a.id}/limits`, b, a.token); out(j, 'limits: ' + JSON.stringify(j.limits)); break;
  }
  case 'whoami': { const j = await api('GET', '/api/whoami'); out(j, `${j.owner ? 'OWNER' : 'agent'} · ${j.note}${j.halted ? ' · GLOBAL KILL: ' + j.halted : ''}`); break; }
  case 'resume': { const j = await api('POST', '/api/resume', {}); out(j, 'global kill switch released'); break; }
  case 'quant': {
    const sub = pos[1];
    if (sub === 'status') { const j = await api('GET', '/api/quant/status'); out(j, `Alpaca: ${j.alpaca} · default date ${j.defaultDate} · ${j.note}`); break; }
    if (sub === 'replay') {
      const sym = pos[2] || die('usage: nec quant replay AAPL [--date YYYY-MM-DD] [--from 09:25] [--to 10:30] [--speed 1]');
      if (!flags.json) console.log('loading every trade and quote (first time per window can take a while, then it is cached)…');
      const j = await api('POST', '/api/quant/replay', { symbol: sym, date: flags.date, from: flags.from, to: flags.to, speed: flags.speed != null ? +flags.speed : 1, latencyMs: flags.latency != null ? +flags.latency : undefined, paused: !!flags.paused, startAt: flags.start });
      out(j, `${j.id} · ${j.underlying} ${j.date} ${j.window} · ${j.events.trades.toLocaleString('en-US')} trades, ${j.events.quotes.toLocaleString('en-US')} quotes · clock ${j.nyTime} NY · speed ${j.speed}x${j.paused ? ' (paused)' : ''}\nexecution: latency ${j.execution.latencyMs}±${j.execution.jitterMs} ms · ${j.execution.commission} · SEC $${j.execution.secFeePerMillion}/M · TAF $${j.execution.tafPerShare}/share\ntrade it: nec buy ${j.id} 10 | nec sell ${j.id} 10 --limit 201.5 · control: nec sim ${j.id} --speed 5 | --pause | --resume`);
      break;
    }
    if (['info', 'news', 'tape'].includes(sub)) {
      const sym = pos[2] || die(`usage: nec quant ${sub} REPLAY:…`), j = await api('GET', `/api/quant/${sub}?symbol=${encodeURIComponent(sym)}&n=${flags.n || 30}`);
      const t = (ms) => new Date(ms).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour12: false });
      out(j, sub === 'info' ? `${j.symbol} · ${j.nyTime} NY · ${(j.progress * 100).toFixed(1)}% · speed ${j.speed}x${j.paused ? ' paused' : ''}${j.done ? ' · FINISHED' : ''}`
        : sub === 'news' ? (j.news.length ? j.news.map((x) => `${t(x.time)} ${x.source || ''}: ${x.headline}`).join('\n') : 'no headlines published yet (as of the replay clock)')
        : j.trades.map((x) => `${t(x.t * 1000)}.${String(Math.floor(x.t * 1000 % 1000)).padStart(3, '0')} ${x.p} × ${x.q} ${x.x}${x.c && x.c !== '@' ? ' [' + x.c + ']' : ''}`).join('\n'));
      break;
    }
    if (sub === 'run') {
      const file = pos[2], sym = pos[3]; if (!file || !sym) die('usage: nec quant run STRATEGY.mjs AAPL [--date …] [--from 09:30] [--to 10:30]');
      const { backtest } = await import(new URL('../src/tickreplay.js', import.meta.url));
      const strat = (await import(path.resolve(file))).default || die('strategy file must `export default { onBar(bar, ctx) {…} }`');
      if (!flags.json) console.error('loading ticks…');
      const data = await api('GET', `/api/quant/data?symbol=${encodeURIComponent(sym)}&date=${flags.date || ''}&from=${flags.from || '09:25'}&to=${flags.to || '10:30'}`);
      const r = backtest(data, strat, { cash: +(flags.cash || 100000), latencyMs: +(flags.latency ?? 150), jitterMs: +(flags.jitter ?? 60), commission: flags.commission || 'ibkr-fixed', seed: +(flags.seed || 42) });
      if (flags.csv) fs.writeFileSync(flags.csv, 'time_ny,side,qty,price,fee_usd,liquidity,slippage_bps,tag\n' + r.fills.map((f) => [new Date(f.time).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour12: false }), f.side, f.qty, f.price, f.fee, f.liquidity, f.slippageBps, f.tag || ''].join(',')).join('\n'));
      out(r, [`${r.symbol} ${r.date} ${r.window}: ${r.events.toLocaleString('en-US')} events in ${r.ms} ms (${(r.eventsPerSec / 1e6).toFixed(1)} M/s)`,
        `P&L ${sgn(r.pnl)} USD (${pct(r.returnPct)}) · fees ${n(r.fees)} USD · max drawdown ${r.maxDrawdownPct}% · ${r.fills.length} fills · open position ${r.openPosition}`,
        `assumptions: latency ${r.assumptions.latencyMs}±${r.assumptions.jitterMs} ms · ${r.assumptions.commission} · SEC $${r.assumptions.secFeePerMillion}/M · TAF $${r.assumptions.tafPerShare}/share`,
        ...r.logs.slice(-15), flags.csv ? 'fills written to ' + flags.csv : ''].filter(Boolean).join('\n'));
      break;
    }
    die('usage: nec quant status|replay|info|news|tape|run');
  }
  case 'pump': {
    const sub = pos[1], sol = (x) => x == null ? '—' : n(x, x >= 10 ? 1 : 3) + ' SOL';
    const age = (s) => s < 120 ? s + 's' : s < 7200 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h';
    const row = (c) => `${c.symbol}${c.name ? ' ' + JSON.stringify(c.name).slice(0, 30) : ''}  ${c.status === 'curve' ? 'curve ' + n(c.curvePct, 1) + '%' : c.status}  mcap ${sol(c.mcapSol)}${c.mcapEUR != null ? ' (' + n(c.mcapEUR, 0) + ' €)' : ''}  age ${age(c.ageSec)}  dev ${n(c.devBuyPct, 1)}%${c.devSoldPct ? ' (sold ' + c.devSoldPct + '%)' : ''}  ath ${pct(c.fromAthPct)}${c.dex ? `  5m b/s ${c.dex.buysM5 ?? '—'}/${c.dex.sellsM5 ?? '—'}  1h vol ${sol(c.dex.volH1Sol)}` : ''}${c.trades ? `  trades ${c.trades.count} (${c.trades.traders} wallets)` : ''}  data ${c.dataAgeSec}s old`;
    if (!sub || sub === 'feed') { const j = await api('GET', `/api/pump/feed?sort=${pos[2] || flags.sort || 'new'}&limit=${flags.limit || 20}`); out(j, [j.note, ...j.coins.map(row), j.hint || ''].filter(Boolean).join('\n')); break; }
    if (sub === 'info') { const j = await api('GET', '/api/pump/coin?symbol=' + (pos[2] || die('usage: nec pump info PUMP:XXXXXX'))); out(j, row(j) + `\n  price ${j.priceSol} SOL · curve holds ${sol(j.curveSol ?? j.poolSol)} · fee ${j.feePct}% per side`); break; }
    if (sub === 'status') { const j = await api('GET', '/api/pump/status'); out(j, `${j.source} · websocket ${j.websocket} · ${j.coins} coins tracked\nexec: view delay ${j.exec.viewDelayMs} ms · latency ~${j.exec.latencyMedianMs} ms · default slippage ${j.exec.slippagePct}% · priority ${j.exec.priorityFeeSol} SOL · sandwich odds ${j.exec.sandwichRate}`); break; }
    if (sub === 'config') {
      const kv = Object.fromEntries(pos.slice(2).map((x) => x.split('=')).filter((x) => x.length === 2).map(([k, v]) => [k, +v]));
      const j = Object.keys(kv).length ? await api('POST', '/api/pump/config', kv) : await api('GET', '/api/pump/config'); out(j, Object.entries(j).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join('\n')); break;
    }
    if (sub === 'buy' || sub === 'sell') {
      const a = me(), sym = pos[2], amt = String(pos[3] || (sub === 'sell' ? 'all' : '')); if (!sym || !amt) die(`usage: nec pump ${sub} PUMP:XXXXXX ${sub === 'buy' ? '0.1 (SOL) | €5' : '50% | all | TOKENS'}`);
      const b = { symbol: sym, side: sub, note: flags.note, slippagePct: flags.slip != null ? +flags.slip : undefined, priorityFeeSol: flags.prio != null ? +flags.prio : undefined, protect: !!flags.protect };
      const eur = amt.match(/^€(.+)$|^(.+?)(€|eur)$/i);
      if (sub === 'buy') { if (eur) b.notional = +(eur[1] || eur[2]); else b.sol = +amt.replace(/sol$/i, ''); }
      else if (amt === 'all') b.pct = 100; else if (amt.endsWith('%')) b.pct = +amt.slice(0, -1); else b.qty = +amt;
      let o = await api('POST', `/api/accounts/${a.id}/orders`, b, a.token);
      if (o.status === 'rejected') { out(o, `REJECTED: ${o.reason}`); break; }
      if (!flags.json) console.log(`sent ${sub} ${sym} · ${o.pump?.maxSolCost != null ? 'max ' + sol(o.pump.maxSolCost) : 'min ' + sol(o.pump?.minSolOutput)} · data was ${o.pump?.viewAgeSec}s old · waiting for it to land…`);
      for (let i = 0; i < 120 && o.status === 'submitted'; i++) { await new Promise((r) => setTimeout(r, 250)); o = await api('GET', `/api/accounts/${a.id}/orders/${o.id}`, null, a.token); }
      if (o.status === 'filled') { const f = (await api('GET', `/api/accounts/${a.id}/fills?limit=5`, null, a.token)).fills.find((x) => x.order === o.id); out({ order: o, fill: f }, `FILLED ${f.side} ${n(f.qty, 0)} tokens for ${sol(f.costs.sol)} (avg ${(+f.price).toPrecision(4)} SOL) · fees ${n(f.fee)} € · landed after ${f.costs.latencyMs} ms${f.costs.sandwichSol ? ` · SANDWICHED: lost ${sol(f.costs.sandwichSol)}` : ''}`); }
      else out(o, `${o.status.toUpperCase()}: ${o.reason}${o.cost ? ` · paid ${n(o.cost)} € in network fees anyway` : ''}`);
      break;
    }
    die('usage: nec pump feed|info|buy|sell|config|status');
  }
  case 'kill': { if (flags.all) { const j = await api('POST', '/api/kill', {}); out(j, `kill switch on for ${j.killed} account(s)` + (j.accounts.some((a) => a.cancelFailed) ? ' — cancellation incomplete, check open orders' : '')); } else { const a = me(); const j = await api('POST', `/api/accounts/${a.id}/kill`, { reason: flags.reason || 'manual (cli)' }, a.token); out(j, `kill switch on for ${j.account} · ${j.canceled} orders canceled` + (j.cancelFailed ? ' — cancellation incomplete, check open orders' : '')); } break; }
  case 'unkill': { const a = me(); const j = await api('POST', `/api/accounts/${a.id}/unkill`, {}, a.token); out(j, 'kill switch released'); break; }
  case 'mode': { const j = pos[1] ? await api('POST', '/api/mode', { mode: pos[1] }) : await api('GET', '/api/mode'); out(j, `data mode: ${j.mode}${j.live.locked ? '  (live locked: ' + j.live.reason + ')' : '  (live available)'}`); break; }
  case 'ibkr': { const j = await api('GET', '/api/ibkr'); out(j, `gateway: ${j.configured ? (j.gateway.authenticated ? 'logged in' : j.gateway.reachable ? 'reachable, not logged in' : 'not reachable') : 'not configured (IBKR_GATEWAY)'}\ntrading: ${j.trading.toUpperCase()} — ${j.note}${j.accounts ? '\naccounts: ' + j.accounts.map((a) => a.id + (a.paper ? ' (paper)' : ' (REAL)')).join(', ') : ''}`); break; }
  default: die(`unknown command "${cmd}". Run: nec help`);
}
