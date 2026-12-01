# NotEnoughCharts

Fast, free, open-source TradingView-style charts. It also has a **paper-trading server your AI agents can trade against**.

- **One HTML file, ~130 KB gzipped.** No framework and no CDN. Open `docs/index.html` and it works.
- **76 indicators** with full settings. The math follows TradingView's formulas and is cross-checked against the [`ta`](https://github.com/bukosabino/ta) library and pandas (`test/compare_ta.py`).
- **Indicators run in a Web Worker**, and live ticks only patch the newest points. A typical layout on 5,000 bars recomputes in about 10 ms.
- **High-speed markets:** 1s/5s/15s candles, Binance trade streams, and simulated markets ticking up to 25×/s that you can speed up to 600× real time. You can also replay real history at up to 2,000 bars per second.
- **Paper trading:** market, limit, stop, stop-limit and bracket orders (take profit + stop loss), with fees, slippage, shorting, leverage limits, EUR/USD conversion, a leaderboard, and fills drawn on the chart.
- **Built for AI agents:** a REST API, a compact `nec` CLI, and an OpenClaw skill. Risk limits and a kill switch are included.
- **Meme coin launchpad** 🪦: simulated tokens on an AMM pool with hidden fates (rug pull, honeypot, soft rug, slow bleed, moon), buy/sell taxes and real price impact.
- **Interactive Brokers ready:** market data and order routing through IBKR's Client Portal Gateway. **Locked by default**; can be unlocked for paper accounts only.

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
| `ALP:AAPL` | Alpaca (free key) | Full-market US bars + real bid/ask, delayed 15 min |
| `IB:VOW3.DE`, `IB:AAPL` | Interactive Brokers gateway | Delayed free, real-time with subscriptions |
| `MEME:…` | Meme launchpad (simulated) | Rug pulls included |
| `SIM:CALM` `SIM:TREND` `SIM:FAST` `SIM:CRASH` `SIM:MEME` | Built-in simulator | 24/7, 2–25 ticks/s, stochastic volatility, jumps, crash regimes, adjustable speed |
| `REPLAY:…` | Replay of any symbol's history | `POST /api/replay`, from 1 to 2,000 bars/s |

Bare US tickers resolve to Finnhub if `FINNHUB_KEY` is set, otherwise to Twelve Data if `TWELVEDATA_KEY` is set, otherwise to Stooq. Currency conversion uses the ECB's daily reference rates.

## Data modes

| Mode | What you get | Cost |
|---|---|---|
| **Delayed** (default) | Crypto real-time (Binance). Stocks ~15 min delayed: Stooq (daily, worldwide), or Alpaca's full-market SIP feed incl. real bid/ask if `ALPACA_KEY_ID`/`ALPACA_SECRET_KEY` are set (free account), or IBKR's free delayed data when the gateway is logged in | free |
| **Live** 🔒 | Stocks through Interactive Brokers in real time | IBKR market data subscriptions |

Live mode stays **locked** until the IBKR gateway is configured and logged in (`nec mode live`, or the switch in Settings). The chart header shows a **LIVE / DELAYED / SIM / EOD** badge for every symbol, so you always know what you're looking at.

## Interactive Brokers (prepared, locked)

1. Install Java and run IBKR's **Client Portal Gateway** on the same machine as NotEnoughCharts. Log in at `https://localhost:5000` (a paper account is fine).
2. Start NotEnoughCharts with `IBKR_GATEWAY=https://localhost:5000`. Stocks like `AAPL`, `VOW3.DE`, `4751.JP` and `0700.HK` now come from IBKR: delayed for free, real-time with subscriptions. You can also write `SYMBOL@EXCHANGE` (e.g. `VOW3@IBIS`).
3. **Order routing is OFF by default.** `NEC_IBKR_TRADING=paper` allows routing to IBKR **paper** accounts (IDs starting with `DU`) only. `NEC_IBKR_TRADING=live` would allow real-money accounts. Don't do that until a bot has proven itself on paper.
4. Create a routed account: `nec account create ib-bot --ibkr DU1234567`. It gets safe default limits: max 1,000 € per order, 5,000 € per position, 3 % daily loss (then the kill switch fires), 10 orders/minute. Bracket orders go to IBKR as real parent/child orders, and IBKR's confirmation prompts are answered automatically.

The IBKR client was tested against a mock gateway, not a real IBKR account. Expect small fixes on the first real connection.

## Risk limits & kill switch

Every account can have limits: `maxOrderEUR`, `maxPositionEUR`, `maxDailyLossPct`, `maxOrdersPerMin`, `allowedSymbols`. Orders that reduce or close a position always pass, so an agent can still get flat.
```
nec limits --max-order 500 --max-daily-loss 3 --max-orders-per-min 5 --as qwen-1
nec kill --as qwen-1        # cancel its orders, block new positions
nec kill --all              # every account (also the ⛔ button in the Agents tab)
nec unkill --as qwen-1
```

## Meme coin launchpad 🪦

`MEME:*` symbols are fully simulated tokens on a constant-product pool (x·y = k). A new one launches every few simulated minutes.
- **Hidden fates:** rug pull (~40 %: dev dumps, liquidity pulled, −90 to −99 %), honeypot (price climbs, but you can't sell), soft rug (dev dumps in chunks), slow bleed, and the rare moon.
- **Hints** like a real degen sees them: LP locked/unlocked, dev wallet %, buy/sell tax, holders, liquidity, age. They correlate with the fate, but noisily.
- **Your own trades move the pool** (price impact grows with order size vs liquidity), taxes are charged, and AMM tokens can't be shorted.

`nec memes` lists them; the **Memes** tab shows them in the app. Speed them up with `nec sim MEME:XYZ --speed 600`.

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
| GET | `/api/memes`, `/api/memes/:symbol` | meme coin launchpad (public stats; fate hidden until it happens) |
| GET/POST | `/api/mode` `{mode: delayed \| live}` | data mode (live locked without IBKR) |
| GET | `/api/ibkr` | gateway status, trading lock, IBKR accounts |
| POST | `/api/accounts` `{name, route: "ibkr", ibAccount, limits}` | IBKR-routed account (needs `NEC_IBKR_TRADING`) |
| POST | `/api/accounts/:id/limits` | set risk limits (token) |
| POST | `/api/accounts/:id/kill`, `/unkill`, `/api/kill` | kill switch |
| GET | `/api/stream?symbols=A,B&accounts=*&hz=20` | Server-Sent Events: `tick`, `fill`, `order`, `account` |

### How fills work
Market and stop orders fill at the current ask (buys) or bid (sells), plus slippage (default 2 bps). Limit orders fill when the market touches the limit, at the limit price or better. The fee is `max(minFee, notional × feeBps)`, by default 5 bps with a 1 € minimum. Bracket orders create a take-profit and a stop-loss that cancel each other. Day orders expire at the end of the UTC day. Account state is saved to `data/paper-state.json`.

Meme coins also add AMM price impact and token taxes, and honeypot sells revert. Risk limits are checked before every order.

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
