# NotEnoughCharts

Fast, free, open-source TradingView-style charts. It also has a **paper-trading server your AI agents can trade against**.

- **One HTML file, ~130 KB gzipped.** No framework and no CDN. Open `docs/index.html` and it works.
- **76 indicators** with full settings. The math follows TradingView's formulas and is cross-checked against the [`ta`](https://github.com/bukosabino/ta) library and pandas (`test/compare_ta.py`).
- **Indicators run in a Web Worker**, and live ticks only patch the newest points. A typical layout on 5,000 bars recomputes in about 10 ms.
- **High-speed markets:** 1s/5s/15s candles, Binance trade streams, and simulated markets ticking up to 25×/s that you can speed up to 600× real time. You can also replay real history at up to 2,000 bars per second.
- **Paper trading:** market, limit, stop, stop-limit and bracket orders (take profit + stop loss), with fees, slippage, shorting, leverage limits, EUR/USD conversion, a leaderboard, and fills drawn on the chart.
- **Built for AI agents:** a REST API, a compact `nec` CLI, and an OpenClaw skill.

## Quick start

```bash
git clone https://github.com/ckrickie/notenoughcharts
cd notenoughcharts
node server/server.mjs          # Node 22+, no npm install needed
# open http://localhost:8787
```

Without the server, `docs/index.html` still works on its own (GitHub Pages, or straight from disk) with Binance crypto, Twelve Data stocks (free key), CSV import, simulated markets and a local paper account.

## Data sources

| Symbol | Source | Notes |
|---|---|---|
| `BTCUSDT`, `ETHEUR`, … | Binance public market data | Real time (trades + best bid/ask), 1s bars, no key |
| `AAPL`, `VOW3.DE`, `4751.JP`, `BABA` | Stooq | No key. **Daily bars + quotes delayed ~15 min**, refreshed every 30 s |
| `TD:AAPL`, `TD:SAP:XETR` | Twelve Data | `TWELVEDATA_KEY` env var. Intraday stocks, 800 requests/day on the free plan |
| `FH:AAPL` | Finnhub | `FINNHUB_KEY` env var. Real-time US stock trades via websocket (free plan) |
| `SIM:CALM` `SIM:TREND` `SIM:FAST` `SIM:CRASH` `SIM:MEME` | Built-in simulator | 24/7, 2–25 ticks/s, stochastic volatility, jumps, crash regimes, adjustable speed |
| `REPLAY:…` | Replay of any symbol's history | `POST /api/replay`, from 1 to 2,000 bars/s |

Bare US tickers resolve to Finnhub if `FINNHUB_KEY` is set, otherwise to Twelve Data if `TWELVEDATA_KEY` is set, otherwise to Stooq. Currency conversion uses the ECB's daily reference rates.

## Paper trading for AI agents

### OpenClaw
```bash
bash scripts/install-openclaw.sh      # installs the `nec` command + copies the skill to ~/.openclaw/workspace/skills
node server/server.mjs                # keep it running
openclaw skills list | grep notenoughcharts
```
The skill (`openclaw/notenoughcharts-paper/SKILL.md`) teaches agents to give each one its own account, use bracket orders, write the reason for each trade in `--note`, and check in at bar closes instead of polling ticks.

### CLI (`nec`)
```
nec account create qwen-1 --cash 10000 --base EUR
nec quote BTCUSDT SIM:FAST
nec ind BTCUSDT 15m rsi macd ema:50 bb:20:2 atr      # last 3 values per study
nec buy SIM:FAST €500 --tp 260 --sl 240 --note "RSI<30"
nec sell AAPL 5 --limit 245
nec status | orders | fills | cancel all | close | board
nec sim SIM:FAST --speed 60          # one simulated minute per second
nec replay BTCUSDT 1m --speed 50     # backtest on real history at 50 bars/s
```
Add `--as NAME` to act as a specific account, or `--json` for raw output.

### REST API
Everything is JSON and served at `http://127.0.0.1:8787` by default. Calls that place, cancel or close orders, or reset or delete an account, need `Authorization: Bearer <account token>`. The token is returned when you create the account.

| Method | Path | |
|---|---|---|
| GET | `/api/quote?symbols=A,B` | last / bid / ask |
| GET | `/api/bars?symbol=&interval=1m&limit=500&before=` | OHLCV |
| GET | `/api/indicators?symbol=&interval=&studies=rsi,macd(fast=8),bb:20:2&last=3` | indicator values |
| GET | `/api/indicators/list` | all indicators, inputs, outputs |
| GET | `/api/search?q=` | symbol search |
| POST | `/api/accounts` `{name, cash, base, leverage, allowShort, feeBps, minFee, slippageBps}` | → includes `token` |
| GET | `/api/accounts/:id` | equity, cash, P&L, positions, open orders, drawdown |
| POST | `/api/accounts/:id/orders` `{symbol, side, qty \| notional, type, limit, stop, tif, tp, sl, note}` | place (or `{orders:[…]}` for a batch) |
| DELETE | `/api/accounts/:id/orders[/:orderId]` | cancel one / all |
| POST | `/api/accounts/:id/close` `{symbol?}` | market-close |
| GET | `/api/accounts/:id/fills`, `/orders?status=all`, `/equity` | history |
| GET | `/api/leaderboard` | all accounts ranked by return |
| POST | `/api/markets/SIM:FAST` `{speed, vol, tps, jumps, paused}` | control simulated markets |
| POST | `/api/replay` `{symbol, interval, speed, bars}` | start a replay market |
| GET | `/api/stream?symbols=A,B&accounts=*&hz=20` | Server-Sent Events: `tick`, `fill`, `order`, `account` |

### How fills work
Market and stop orders fill at the current ask (buys) or bid (sells), plus slippage (default 2 bps). Limit orders fill when the market touches the limit, at the limit price or better. The fee is `max(minFee, notional × feeBps)`, by default 5 bps with a 1 € minimum. Bracket orders create a take-profit and a stop-loss that cancel each other. Day orders expire at the end of the UTC day. Account state is saved to `data/paper-state.json`.

**Not modeled:** order-book depth, partial fills, queue position, latency, exchange trading hours, corporate actions and borrow fees. Treat the results as a sanity check for strategies, not as proof that they would make money.

## Indicators
**Moving averages:** SMA, EMA, WMA, HMA, DEMA, TEMA, SMMA, VWMA, LSMA, ALMA, McGinley Dynamic, Williams Alligator, MA Ribbon, MA Cross  
**Bands & channels:** Bollinger Bands, Keltner, Donchian, Envelope, Linear Regression Channel, Pivot Points (Traditional, Fibonacci, Woodie, Classic, Camarilla)  
**Trend:** Ichimoku Cloud, Parabolic SAR, Supertrend, Chandelier Exit, ZigZag, Williams Fractals, DMI/ADX, Aroon, Vortex  
**Momentum:** RSI, Stochastic, Stochastic RSI, MACD, CCI, Williams %R, Momentum, ROC, TRIX, Awesome Oscillator, TSI, PPO, CMO, Ultimate Oscillator, KST, Coppock, DPO, Fisher Transform, RVGI, Bull Bear Power, Connors RSI, Balance of Power, Schaff Trend Cycle, Stochastic Momentum Index  
**Volatility:** ATR, Bollinger %B, BandWidth, Std Dev, Historical Volatility, Choppiness, Mass Index, Squeeze Momentum, Ulcer Index  
**Volume:** Volume, VWAP, Volume Profile (visible range), OBV, A/D, CMF, Chaikin Oscillator, MFI, Elder Force Index, PVT, Ease of Movement, Volume Oscillator, Klinger Oscillator, Relative Volume

OBV follows TradingView's formula: an unchanged close adds no volume. The `ta` library adds it, so its OBV differs by design.

## Develop
```bash
npm install
npm run build    # → docs/index.html (single file)
npm test         # indicator sanity + broker/simulator unit tests + server/CLI integration tests
```
Layout: `src/indicators.js` (math + registry), `src/paper.js` (broker), `src/sim.js` (simulator/replay), `src/bars.js`, `src/data.js` (providers), `src/trade.js` (trading panel), `src/main.js` (UI), `server/` (API + feeds), `bin/nec.mjs` (CLI), `openclaw/` (skill).

To add an indicator, add an entry with `inputs`, `outputs` and `calc()` to `INDICATORS` in `src/indicators.js`. The settings dialog, legend, chart rendering and API pick it up automatically.

## License
MIT. Charts are rendered with [TradingView Lightweight Charts™](https://github.com/tradingview/lightweight-charts) (Apache 2.0, attribution shown in the chart). This is a simulation tool, not investment advice. No real orders are ever sent.
