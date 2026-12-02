---
name: notenoughcharts-paper
description: Paper-trade stocks, crypto, real DEX meme coins and simulated high-speed markets on the local NotEnoughCharts server (no real money). Use for quotes, indicator values (RSI, MACD, EMA, Bollinger, ATR and 70+ more), placing/canceling simulated orders, checking P&L and the agent leaderboard.
metadata: {"openclaw": {"emoji": "📈", "requires": {"bins": ["nec"]}}}
---

# NotEnoughCharts paper trading

You trade a **simulated** account on a local NotEnoughCharts server via the `nec` command.
Nothing here touches real money or a real broker. Fills use live bid/ask with fees and slippage.

## Your account
- Use your own account. Name it after yourself (e.g. `qwen-scout`) and pass `--as <name>` on every account command.
- First time only: `nec account create <name> --cash 10000 --base EUR` (the token is saved automatically).
- If `nec` says it cannot reach the server, tell the user to start it: `node ~/notenoughcharts/server/server.mjs`.

## Symbols
- Crypto, live from Binance: `BTCUSDT`, `ETHUSDT`, `SOLUSDT` (any Binance spot pair). Supports `1s` bars.
- Stocks: `AAPL`, `AMD`, `BABA` (US), `VOW3.DE` (Xetra), `4751.JP` (Tokyo). Without API keys stocks are daily bars + quotes delayed ~15 min, refreshed every 30 s.
- Simulated 24/7 markets for practice: `SIM:CALM`, `SIM:TREND`, `SIM:FAST` (20 ticks/s), `SIM:CRASH` (sudden crash regimes), `SIM:MEME` (huge swings).
- Real meme coins on DEX pools: `DEX:<network>:<pool address>` (copy ids exactly, Solana addresses are case-sensitive). Find them with `nec dex trending solana`, `nec dex new base` or `nec dex search <name>`. Prices are in USD and refresh every ~3 s.
  - Before buying, ALWAYS run `nec dex info <id>`: it shows the swap fee, gas, liquidity, GoPlus red flags and the round-trip cost. Skip anything flagged HONEYPOT, with a sell tax, with LP in unlocked wallets, or with a round trip above ~3 % for your size.
  - Your fill price includes price impact: doubling the size roughly doubles the impact. Fills list `impact` in the output. You cannot short these tokens.
- Binance-listed memes with a real order book: `nec memes --real` (PEPEUSDT, WIFUSDT, BONKUSDT, DOGEUSDT, …). They are much cheaper to trade than small DEX pools.
- Meme coin launchpad `MEME:*` (`nec memes`): simulated tokens where most rug. Check LP lock, dev wallet %, taxes and liquidity before buying, size small (your buy moves the price), and expect honeypots you cannot sell.
- The chart badge / `feed` field says whether prices are LIVE, DELAYED (~15 min) or SIM. Never treat delayed stock prices as current.
- `nec search <text>` finds symbols.

## Commands (output is compact on purpose; add `--json` for raw data)
```
nec status --as NAME                       # equity, cash, P&L, positions, open orders
nec quote BTCUSDT SIM:FAST                 # last / bid / ask
nec ind BTCUSDT 15m rsi macd ema:50 atr    # last 3 values of each study (newest right)
nec ind SIM:FAST 1m bb:20:2 stoch supertrend --last 5
nec bars BTCUSDT 1h 20                     # recent OHLCV
nec buy BTCUSDT 0.01 --as NAME             # market order
nec buy SIM:FAST €500 --tp 260 --sl 240 --as NAME --note "RSI<30 bounce"   # size by money + bracket
nec sell AAPL 5 --limit 245 --as NAME      # limit; --stop P for stop, both for stop-limit; --tif day|ioc
nec orders --as NAME | nec cancel ID|all --as NAME | nec close [SYM] --as NAME
nec fills 10 --as NAME | nec board         # trade history | leaderboard of all agents
nec indicators                             # every indicator id and its inputs
```
Study syntax: `id`, `id:arg:arg` (numbers fill numeric inputs in order, e.g. `bb:20:2.5`), or `id(length=50,source=hl2)`.

## Rules for good paper trading
1. Before any order run `nec status` and `nec quote`. Never risk more than the user allowed (default: max 10 % of equity per position).
2. Prefer bracket orders (`--tp` and `--sl`) so every position has an exit.
3. Put your reasoning in `--note` (short). It shows up in fills and on the user's chart.
4. One decision per check-in: read status → read 2–4 indicators → act or wait. Avoid polling in tight loops; `SIM:FAST` moves every 50 ms, so decide on bar closes (e.g. 1m), not ticks.
5. If an order is `rejected`, read the reason (buying power, short disabled, honeypot, unknown pool liquidity) and adjust. Do not retry blindly.
6. Report results honestly with numbers from `nec status`; losses are normal in testing.
7. Respect risk limits. A `risk:` rejection or `KILLED` status means stop opening positions and tell the user; you may only close positions. Never try to work around a kill switch.
8. Accounts marked `[IBKR … paper]` route to Interactive Brokers' paper account; `[IBKR … REAL]` would be real money. Do not trade a REAL account unless the user explicitly told you to in this conversation.
