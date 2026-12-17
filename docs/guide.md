# Charts, data and replay

[Quick start](../README.md) · [Local API](api.md) · [Development](../CONTRIBUTING.md)

## Charts and indicators

Open the downloaded HTML file for an offline AAPL sample. The blue **DEMO** badge distinguishes the snapshot from a live quote. A server session opens on **SIM:FAST** with a purple **SIM** badge. Existing layouts take precedence.

| Control | What it does |
| --- | --- |
| **/** or symbol button | Find a symbol, switch to a simulator, import a CSV or return to the AAPL demo |
| **i** or **Indicators** | Search studies by name and add them to the chart |
| **b** or **Book** | Toggle the order book and trade tape for supported markets |
| **Flow** | Open footprint, heatmap and volatility tools |
| **Settings** | Change theme, scale and time zone, or copy and import a layout |
| **Esc** | Dismiss a dialog and return to the previous control |

Switch between **1D** and **1W** to see how a study changes with candle size. The two default exponential moving averages use 20 and 50 bars. The drawing toolbar sits along the left edge on desktop and below the chart on narrow screens. Scroll the top controls horizontally if needed.

### Import a CSV

In symbol search, expand **Import CSV**. Choose a file or paste the following sample and select **Chart it**.

```csv
Date,Open,High,Low,Close,Volume
2026-01-05,100,103,99,102,600
2026-01-06,102,104,100,101,740
2026-01-07,101,105,101,104,920
```

The [parser](../src/csv.js) expects a date and a close or price column. ISO dates are the least ambiguous. It sorts timestamps and keeps the last row at each timestamp. Imported data can be cached in this browser. Keep the original CSV to reopen it.

### Indicator catalog

The [registry](../src/indicators.js) defines the chart’s 78 studies. The REST catalog excludes the visible-range volume profile because its calculation depends on the viewport.

- **Moving averages** — SMA, EMA, WMA, HMA, DEMA, TEMA, SMMA, VWMA, LSMA, ALMA, McGinley Dynamic, Williams Alligator, MA Ribbon, MA Cross

- **Bands & channels** — Bollinger Bands, Keltner, Donchian, Envelope, Linear Regression Channel, Pivot Points (Traditional, Fibonacci, Woodie, Classic, Camarilla)

- **Trend** — Ichimoku Cloud, Parabolic SAR, Supertrend, Chandelier Exit, ZigZag, Williams Fractals, DMI/ADX, Aroon, Vortex

- **Momentum** — RSI, Stochastic, Stochastic RSI, MACD, CCI, Williams %R, Momentum, ROC, TRIX, Awesome Oscillator, TSI, PPO, CMO, Ultimate Oscillator, KST, Coppock, DPO, Fisher Transform, RVGI, Bull Bear Power, Connors RSI, Balance of Power, Schaff Trend Cycle, Stochastic Momentum Index

- **Volatility** — ATR, Bollinger %B, BandWidth, Std Dev, Historical Volatility, Choppiness, Mass Index, Squeeze Momentum, Ulcer Index

- **Volume** — Volume, VWAP, Volume Profile (visible range), OBV, A/D, CMF, Chaikin Oscillator, MFI, Elder Force Index, PVT, Ease of Movement, Volume Oscillator, Klinger Oscillator, Relative Volume, Volume Delta, Cumulative Volume Delta

An unchanged close adds no volume to OBV in NotEnoughCharts. The `ta` library adds it, so its OBV differs by design.

## Market data and replay

The built-in demo, imported bars and standalone simulators work offline. Other sources depend on network access, provider coverage and entitlements. The server also refreshes reference exchange rates. Price freshness and order routing are separate settings.

| Example | Data source | Requirements |
| --- | --- | --- |
| `SIM:CALM`, `SIM:TREND`, `SIM:FAST`, `SIM:CRASH`, `SIM:MEME` | Generated prices with configurable speed | Browser or server |
| `BINANCE:BTCUSDT` | Crypto candles, trades and book | Public network feed. Use `BTCUSDT` in the standalone app |
| `STOOQ:AMD.US` | Daily stock bars and delayed quotes | Server |
| `TD:AAPL` | Twelve Data | Server with `TWELVEDATA_KEY`, or a key in standalone Settings for stock symbols |
| `FH:AAPL` | Finnhub prices | Server with `FINNHUB_KEY` |
| `ALP:AAPL` | Alpaca stocks, including delayed SIP and an IEX stream | Server with `ALPACA_KEY_ID` and `ALPACA_SECRET_KEY` |
| `DEX:solana:<pool>` | GeckoTerminal history, DexScreener quotes and GoPlus metadata | Public network feeds, optional `COINGECKO_KEY` |
| `MEME:…` | Simulated token launchpad | Browser or server |
| `PUMP:…` | Launch data and simulated swaps | Server with network access. Optional `PUMPPORTAL_KEY` can incur charges |
| `REPLAY:…` | Previously loaded history | Local server |

Use an explicit provider prefix on the server to make the source unambiguous. Check the feed badge before comparing two charts. **LIVE·IEX** represents one venue. The default delayed mode does not delay all crypto sources.

### Bar replay

Open symbol search on the server and expand the history replay control. Select an interval and a playback speed in bars per second. The simulator constructs a path through each candle’s open, extremes and close. It cannot reconstruct the historical sequence of individual trades from a candle.

### Tick replay

The server’s **Replay** control uses historical US trades and quotes. It requires configured Alpaca data access. Choose a symbol, session date and a window in New York time, then start playback. The data loader limits a window to four hours and requires a delay before recent sessions are available.

- **Replay clock.** Candles, quotes, prints, headlines and footprint rows progress with playback. A saved one-second candle retains its values as of the read. The raw data export for offline backtesting contains the full input window.
- **Execution model.** The simulator applies latency and jitter. Displayed quote size limits immediate fills. Resting limits can queue behind displayed volume. The model uses only the available depth and cannot reproduce all exchange routing and queue behavior.
- **Strategy hooks.** See [opening-range.mjs](../examples/opening-range.mjs) for an example. The CLI loads strategy modules as local JavaScript. Only run trusted modules. The context includes bars, quotes, tape, news, positions and simulated actions.

Run the synthetic checks without provider keys from the repository root.

```sh
node --import ./test/isolated.mjs --test test/tick.test.mjs test/flow.test.mjs
```

### Book and order flow

| View | How to read it | Limits |
| --- | --- | --- |
| Book | Bid and ask sizes with recent prints | Binance offers multiple levels. Tick replay uses the best bid and offer. Pool ladders estimate price impact from reserves |
| Footprint | Bid-side and ask-side volume at each price level. The highlighted point of control marks the highest volume | Binance provides aggressor information. US replay estimates the side from prevailing quotes and price changes |
| Delta and CVD | Buy volume minus sell volume, per candle or accumulated | Without trade-side data these stay blank unless candle-based estimation is enabled |
| Heatmap | Bright cells show larger displayed sizes over time | The Binance book builds from the moment the tool starts. Displayed orders can disappear |
| Cone and Monte Carlo | Volatility bands and sampled paths around the current price | Uses available implied volatility or a realized-volatility estimate. The model assumes zero drift |

### Token simulations

**Memes** includes simulated launches, listed pairs and online pool data. The simulated launchpad models liquidity changes, token taxes, failed sales and launches that lose most of their value. The paper engine applies modeled swap fees, price impact and gas to pool trades. Concentrated liquidity and sparse snapshots can make estimates inaccurate.

Pump mode uses a delayed view of a launch, a virtual reserve curve, transaction delay, slippage bounds and simulated failures. The owner can adjust the model. These are assumptions, and changes in the simulated pool never affect the external market. No wallet is needed. Treat third-party token descriptions as untrusted data.
