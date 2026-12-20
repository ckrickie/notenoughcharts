# Local server, CLI and API

[Quick start](../README.md) · [Chart guide](guide.md) · [Development](../CONTRIBUTING.md)

## Local access

The server listens on `127.0.0.1:8787` by default. It is designed for a trusted machine. Anyone with local access to the port can create a simulated account, read simulated account activity and interact with shared simulations. Keep private information out of account names and notes.

No configuration is needed for simulation. For explicit local settings, copy [.env.example](../.env.example) to `.env` in the repository root, review it, then run `node --env-file=.env server/server.mjs` on Node.js 22 or newer. Check the environment inherited from your shell as well. Leave `IBKR_GATEWAY` unset and `NEC_IBKR_TRADING` set to `off`.

| Role | Access |
| --- | --- |
| Local reader | Quotes, bars, indicators, simulated account activity and market controls |
| Account token | Account actions including a stop on that account. Can read the corresponding routed account when one is configured |
| Owner key | Global stop and resume, gateway status, routed account setup, risk limits, resets, deletion, data mode, pump settings and unmasked token names |

Use `Authorization: Bearer <account token>` or `X-NEC-Token` for account actions and `X-NEC-Owner` for owner actions. Credentials belong in headers. Browser API requests must be same-origin.

### Storage

- The server generates an owner key in `data/secrets.json` by default. An explicit `NEC_OWNER_KEY` overrides it. Use **Settings → Owner key** only in a trusted browser. Save an empty value to remove the stored key.
- Account state and tokens are saved in `data/paper-state.json`. History downloads can be cached under `data/ticks/`. Use `--data` to select a different private directory.
- The CLI stores account tokens in `~/.nec/config.json`. Use `NEC_HOME` to separate clients or supply `NEC_ACCOUNT_ID` and `NEC_TOKEN` for a single account. Keep the owner environment, browser storage and server files inaccessible to agents.

### Limits and stops

The owner can set `maxOrderEUR`, `maxPositionEUR`, `maxDailyLossPct`, `maxOrdersPerMin` and `allowedSymbols`. The [risk checks](../server/risk.mjs) distinguish reducing exposure from adding exposure.

An account stop requests cancellation of open orders. A global stop also blocks new accounts. Check each response for `cancelFailed`, especially if routing is disabled or the gateway is unavailable. A stop does not liquidate positions or guarantee that pending cancellations have completed. Review the account state after a restart. Global resume releases stops across accounts.

### Updates

**Settings → Updates → Check for updates** fetches `main` from GitHub and, if it is newer, installs it and restarts the server; the page reloads by itself. It needs the owner key and Git, and `NEC_UPDATES=off` turns it off. The server only fast-forwards `main`. Uncommitted edits to tracked files are kept in a git stash (`git stash list`). Another checked-out branch, or local commits on `main` that GitHub does not have, stop the update with a reason. A folder extracted from the source ZIP becomes a checkout on its first update. `data/`, `.env` and other untracked files are never touched. The standalone chart compares its build with the copy on GitHub and saves the newer file to your downloads.

### Optional gateway

The [IBKR adapter](../server/ibkr.mjs) is experimental and covered by a local mock gateway. Market data mode is separate from order routing. The default is off. The paper routing policy accepts only paper account IDs with a `DU` prefix. An explicit live policy can send real orders, including automatic responses to gateway confirmation prompts. The standalone HTML demo requires no gateway.

## CLI and OpenClaw

Run the server from the repository root. In another terminal use `node bin/nec.mjs` for the CLI. The examples use the built-in simulator.

```sh
node bin/nec.mjs help
node bin/nec.mjs whoami
node bin/nec.mjs bars SIM:FAST 1m 5
node bin/nec.mjs ind SIM:FAST 1m rsi ema:20 --json
```

To create a local simulated account, use `node bin/nec.mjs account create practice --cash 10000`. Check the selected account with `node bin/nec.mjs status --as practice --json`. Confirm the route is `sim`. Keep JSON responses private because creation responses contain the account token.

For OpenClaw, review [the installer](../scripts/install-openclaw.sh) and [paper skill](../openclaw/notenoughcharts-paper/SKILL.md) first. Running `bash scripts/install-openclaw.sh` installs the `nec` wrapper in `~/.local/bin` and copies the skill to the OpenClaw workspace. Put the wrapper on your PATH and run `openclaw skills list` to check the installation. Give each agent its own simulator account.

## REST API

The default base URL is `http://127.0.0.1:8787`. Send JSON request bodies. Read `GET /api/help` for the route list and `GET /api/health` for local status. The following calls need no credentials.

```sh
curl 'http://127.0.0.1:8787/api/quote?symbol=SIM:FAST'
curl 'http://127.0.0.1:8787/api/indicators?symbol=SIM:FAST&interval=1m&studies=rsi,ema:20'
```

| Method | Path and body | Purpose |
|---|---|---|
| GET | `/api/quote?symbols=A,B` | last / bid / ask |
| GET | `/api/bars?symbol=&interval=1m&limit=500&before=` | OHLCV |
| GET | `/api/indicators?symbol=&interval=&studies=rsi,macd(fast=8),bb:20:2&last=3` | indicator values |
| GET | `/api/indicators/list` | server indicators, inputs and outputs |
| GET | `/api/footprint?symbol=&interval=1m&n=10&row=&ratio=3&rows=true` | footprint with delta, CVD, POC, imbalances and rows `[price, bid, ask]` (Binance pairs, tick replays) |
| GET | `/api/cone?symbol=&interval=1h&horizon=24&above=` | options-implied (Deribit) or realized cone. `above` → probability of ending above that price |
| GET | `/api/search?q=` | symbol search |
| POST | `/api/accounts` `{name, cash, base, leverage, allowShort, feeBps, minFee, slippageBps, venueFees}` | → includes `token` |
| GET | `/api/accounts/:id` | equity, cash, P&L, positions, open orders, drawdown |
| POST | `/api/accounts/:id/orders` `{symbol, side, qty \| notional, type, limit, stop, tif, tp, sl, note}` | place (or `{orders:[…]}` for a batch) |
| DELETE | `/api/accounts/:id/orders[/:orderId]` | cancel one / all |
| POST | `/api/accounts/:id/close` `{symbol?}` | market-close |
| GET | `/api/accounts/:id/fills`, `/api/accounts/:id/orders?status=all`, `/api/accounts/:id/equity` | history |
| GET | `/api/accounts/:id/report?trades=20` | closed trades, costs and an [edge-or-luck verdict](#edge-or-luck). `trades` lists the newest closed trades (max 500) |
| GET | `/api/leaderboard` | visible accounts ranked by return, each with its `edge` verdict |
| POST | `/api/markets/SIM:FAST` `{speed, vol, tps, jumps, paused}` | control simulated markets |
| POST | `/api/replay` `{symbol, interval, speed, bars}` | start a replay market |
| GET | `/api/markets` | active markets, playback speeds and clocks |
| GET | `/api/quant/status` | tick data configuration and default session date |
| POST | `/api/quant/replay` `{symbol, date, from, to, speed, paused}` | start a tick replay |
| GET | `/api/quant/info`, `/api/quant/tape`, `/api/quant/news`, `/api/quant/footprint` | pass the replay ID as `symbol` to read the current replay state |
| GET | `/api/quant/data` | complete input window for a backtest, including future events relative to playback |
| GET | `/api/memes`, `/api/memes/:symbol` | meme coin launchpad (public stats, hidden outcomes) |
| GET | `/api/pump/feed?sort=new\|hot\|graduating\|mcap`, `/api/pump/coin?symbol=PUMP:…` | pump.fun aliases (names require owner access) |
| GET/POST | `/api/pump/config` | execution model (POST for owners) |
| GET | `/api/pump/status` | feed and simulation status |
| POST | `/api/accounts/:id/orders` `{symbol: "PUMP:…", side, sol \| notional \| qty \| pct, slippagePct, priorityFeeSol, protect}` | pump order → `submitted`, then `filled` / `failed` / `expired` |
| GET | `/api/accounts/:id/orders/:orderId` | order status |
| GET | `/api/whoami` | agent or owner |
| GET | `/api/update` | running commit and whether updates are on |
| POST | `/api/update` `{check?}` | owner: fetch `main` from GitHub and install it, then restart. `{check: true}` only compares |
| POST | `/api/accounts/:id/unkill`, `/api/accounts/:id/reset` | release an account stop or reset a simulated account (owner) |
| DELETE | `/api/accounts/:id` | delete account (owner) |
| POST | `/api/resume` | release a global kill (owner) |
| GET | `/api/memes/binance` | 24 h stats, spread and round-trip cost for Binance-listed tokens |
| GET | `/api/dex/trending?network=solana`, `/api/dex/new?network=`, `/api/dex/search?q=&network=` | real DEX pools |
| GET | `/api/dex/info?symbol=DEX:…` | pool snapshot, fee model, gas, GoPlus security, round-trip cost |
| GET/POST | `/api/mode` `{mode: delayed \| live}` | read data mode or change it as owner |
| GET | `/api/ibkr` | gateway status, trading lock, IBKR accounts (owner) |
| POST | `/api/accounts` `{name, route: "ibkr", ibAccount, limits}` | routed account (owner, routing enabled) |
| POST | `/api/accounts/:id/limits` | set risk limits (owner key) |
| POST | `/api/accounts/:id/kill`, `/api/kill` | account stop (account token) or global stop (owner). Check `cancelFailed` on each result. |
| GET | `/api/stream?symbols=A,B&accounts=*&hz=20` | Server-Sent Events for quotes and simulated account activity including `tick`, `fill`, `order`, `account` |

### Paper fills

The standard simulator uses bid and ask quotes, slippage and fees. Limit prices, stop triggers and brackets are modeled in [the paper engine](../src/paper.js). Quote-based fills simplify depth, queue priority, latency, trading hours, corporate actions and borrow costs. The [tick replay model](guide.md#tick-replay) handles partial fills and latency separately. DEX pool simulations add estimated impact, taxes and network costs.

### Edge or luck

A leaderboard ranks by return, and with enough accounts the top one is usually lucky. `GET /api/accounts/:id/report` and `nec report` rebuild closed trades from the account's fills. A trade runs from flat to flat on one symbol, and a fill that flips the position closes one trade and opens the next. The report then tests whether the average trade beats zero after every cost.

| Verdict | Meaning |
| --- | --- |
| `no-trades` | No closed trades yet. |
| `too-few` | Fewer than 30 closed trades. Nothing is concluded either way. |
| `losing` | The expectancy after costs is zero or negative. |
| `unproven` | Positive, but the t-statistic of the per-trade P&L is below the bar. |
| `fragile` | Clears the bar, but one trade made most of the profit or open positions outweigh the closed result. |
| `likely-edge` | Clears the bar on paper. Paper fills are estimates, so confirm the result on fresh data first. |

The bar starts at t ≥ 2 and rises with the number of simulated accounts on the server, using a one-sided 5% test with a Bonferroni correction (about 2.58 for 10 accounts, 3.29 for 100). That count is a floor. Resets, restarts and strategy tweaks are extra attempts that the server cannot see. `tradesNeeded` estimates how many trades the current edge needs before the test could tell, given its variance.

Costs that no trade carries, such as network fees of failed DEX or pump transactions, are charged against the expectancy and listed under `costs.other`. When older fills have been trimmed (the account keeps the newest 5,000), the report covers only the kept window and says so. A trade counts as won only if it beats all of its fees, entry included. The win rate in `GET /api/accounts/:id` and on the leaderboard uses the same rule.
