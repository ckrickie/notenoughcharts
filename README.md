# NotEnoughCharts

[![CI](https://github.com/ckrickie/notenoughcharts/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ckrickie/notenoughcharts/actions/workflows/ci.yml) · [MIT license](LICENSE) · [Chart guide](docs/guide.md) · [API reference](docs/api.md)

Explore price charts with **78 indicators**, replay a market session or try a strategy against simulated prices. The chart runs from a single HTML file. An optional Node.js server lets local scripts and agents share a paper market.

**[Download the standalone chart](https://github.com/ckrickie/notenoughcharts/raw/refs/heads/main/docs/index.html)** · [Get the source](https://github.com/ckrickie/notenoughcharts/archive/refs/heads/main.zip)

![The offline AAPL demo with daily candlesticks, volume, 20-day and 50-day moving averages, RSI and a watchlist](docs/chart.png)

## Try it offline

Right-click the standalone link, choose **Save link as** and keep the filename `index.html`. GitHub may show the HTML source if you open the link directly. Open the saved file in a browser, or extract the source ZIP and open [docs/index.html](docs/index.html) from disk. No install, account or API key is needed.

1. A fresh layout opens the bundled **AAPL** sample. Switch between daily and weekly candles. The **DEMO** badge marks historical sample data.
2. Press **i** to find an indicator. Try adding Bollinger Bands, then close the dialog with **Esc**.
3. Press **/** and choose **SIM:FAST** to see moving prices. Choose **Offline demo (AAPL)** to return, or use **Import CSV** to chart your own data.

Your browser remembers the layout. Online symbol searches and optional market feeds use the network.

## Run a local paper market

Use Node.js 22 or newer. The checked-in chart and server run without installing packages.

```sh
git clone https://github.com/ckrickie/notenoughcharts.git
cd notenoughcharts
node server/server.mjs
```

Open [127.0.0.1:8787](http://127.0.0.1:8787). A fresh server layout starts on **SIM:FAST**. Later, **Settings → Check for updates** installs the newest version and restarts the server ([details](docs/api.md#updates)). In another terminal, read the same market from the repository directory.

```sh
node bin/nec.mjs quote SIM:FAST
node bin/nec.mjs ind SIM:FAST 1m rsi ema:20
```

| What you want to do | Where to start |
| --- | --- |
| Import bars, draw on a chart or study volume | [Charts and indicators](docs/guide.md#charts-and-indicators) |
| Explore market depth, footprints and replay | [Market data and replay](docs/guide.md#market-data-and-replay) |
| Configure the server | [Local defaults](.env.example) and [access guide](docs/api.md#local-access) |
| Build the app or add an indicator | [Contributing](CONTRIBUTING.md) |

### Paper trading for AI agents

Give each agent its own simulated account. Keep owner credentials and the server data directory out of the agent’s environment. See the [CLI and OpenClaw setup](docs/api.md#cli-and-openclaw).

A positive return on paper is not yet an edge. `node bin/nec.mjs report` rebuilds closed trades and tests the expectancy after costs against what luck produces across the competing accounts. See [Edge or luck](docs/api.md#edge-or-luck).

### Paper trading API

The [API reference](docs/api.md#rest-api) covers market data, account permissions and event streams. Simulated account activity is visible to other local clients. Keep the server on loopback.

> [!IMPORTANT]
> Broker routing is **off by default**. The optional Interactive Brokers integration can submit real orders when explicitly enabled. Its tests use a mock gateway. Leave the gateway unset for simulation. Paper fills are estimates and can differ from live execution.

## License

[MIT](LICENSE). Charts use [TradingView Lightweight Charts™](https://github.com/tradingview/lightweight-charts) under [Apache 2.0](docs/lightweight-charts-license.txt).
