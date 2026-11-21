# NotEnoughCharts

Fast, free, open-source TradingView-style charts that run entirely in your browser.

- **One file, about 110 KB gzipped.** No framework, no CDN and no backend. `docs/index.html` is the whole app and also works straight from your disk.
- **62 indicators** with full settings (inputs, sources, colors, line widths, visibility). The math follows TradingView's built-in formulas and is checked against the [`ta`](https://github.com/bukosabino/ta) library (`test/compare_ta.py`).
- **Indicators run in a Web Worker** using typed arrays, so the UI never stutters. A typical layout (Volume, 2×EMA, RSI, MACD) on 5,000 bars computes in about 10 ms, and all 62 indicators take about 90 ms.
- **Incremental updates.** Toggling or editing an indicator touches only its own series, and live ticks update only the last points.
- **Instant reloads.** Bars are cached in IndexedDB and shown immediately, then refreshed in the background.
- **Live crypto** via Binance WebSocket (no key). **Stocks, ETFs and FX** come from [Twelve Data](https://twelvedata.com) with a free key. **CSV import** works for any broker export (German formats too). There is also an offline demo.
- **Drawing tools:** trend line, ray, horizontal and vertical lines, rectangle, Fibonacci retracement and measure (Δ price, %, bars), with magnet snapping. Drawings are saved per symbol.
- **Chart types:** candles, hollow candles, bars, Heikin Ashi, line, area and baseline. Scales: regular, log, percent and indexed. Dark and light themes, a watchlist, symbol search, older history loads automatically when you scroll left, snapshots, and layout export/import.

## Indicators
**Moving averages:** SMA, EMA, WMA, HMA, DEMA, TEMA, SMMA, VWMA, LSMA, ALMA, McGinley Dynamic, Williams Alligator  
**Bands & channels:** Bollinger Bands, Keltner Channels, Donchian Channels, Envelope  
**Trend:** Ichimoku Cloud, Parabolic SAR, Supertrend, DMI/ADX, Aroon, Vortex  
**Momentum:** RSI, Stochastic, Stochastic RSI, MACD, CCI, Williams %R, Momentum, ROC, TRIX, Awesome Oscillator, TSI, PPO, CMO, Ultimate Oscillator, KST, Coppock Curve, DPO, Fisher Transform, Relative Vigor Index, Bull Bear Power, Connors RSI, Balance of Power  
**Volatility:** ATR, Bollinger %B, Bollinger BandWidth, Standard Deviation, Historical Volatility, Choppiness Index, Mass Index  
**Volume:** Volume, VWAP (session), OBV, Accumulation/Distribution, Chaikin Money Flow, Chaikin Oscillator, MFI, Elder Force Index, Price Volume Trend, Ease of Movement, Volume Oscillator

## Use it
Open `docs/index.html`, or turn on GitHub Pages (Settings → Pages → Deploy from branch → `main` / `docs`).
Shortcuts: `/` opens symbol search, `i` opens indicators, `Esc` cancels a drawing, `Del` deletes the selected drawing.

## Develop
```bash
npm install
npm run build   # → docs/index.html (single file, about 60 ms build)
npm test        # runs every indicator and checks for invalid values
python3 test/compare_ta.py test/aapl.json /tmp/ind_last.json   # cross-check vs the `ta` library (needs `pip install ta pandas`)
```
Code layout: `src/indicators.js` (pure math plus the registry, which is where new indicators go), `src/worker.js`, `src/data.js` (providers and cache), `src/drawings.js`, `src/main.js` (UI), `src/style.css`.

### Adding an indicator
Add an entry to `INDICATORS` in `src/indicators.js` with its `inputs`, `outputs` and a `calc(data, params)` that returns one `Float64Array` per output. The settings dialog, legend and rendering are generated from that definition.

## Limits (being honest)
- Free data has limits. The Twelve Data free plan covers mostly US listings with about 800 requests a day and no stock websocket. Binance is crypto only.
- There's no Pine Script, no alerts and no server-side anything. Everything runs in your browser.
- Inside the claude.ai artifact viewer, outside network requests are blocked, so only the demo and CSV import work there.

## License
MIT. Charts are rendered with [TradingView Lightweight Charts™](https://github.com/tradingview/lightweight-charts) (Apache 2.0, attribution kept in the chart).
