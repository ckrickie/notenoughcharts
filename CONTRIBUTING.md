# Contributing to NotEnoughCharts

Use Node.js 22 or newer and npm. Work from a branch and keep changes focused.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm test
npm run build
git diff --check
```

The build bundles the web app, worker, styles and Lightweight Charts into [docs/index.html](docs/index.html). Edit the source and commit the rebuilt HTML alongside browser changes. CI checks the bundle against a fresh build on Node 22.

## Find the code

| Area | Entry point |
| --- | --- |
| Layout, chart and keyboard shortcuts | [src/main.js](src/main.js), [src/index.html](src/index.html), [src/style.css](src/style.css) |
| Data providers and CSV | [src/data.js](src/data.js), [src/csv.js](src/csv.js), [server/feeds.mjs](server/feeds.mjs) |
| Studies and worker | [src/indicators.js](src/indicators.js), [src/worker.js](src/worker.js) |
| Paper accounts and simulation | [src/paper.js](src/paper.js), [src/sim.js](src/sim.js) |
| Tick replay and market depth | [src/tickreplay.js](src/tickreplay.js), [src/flow.js](src/flow.js), [src/book.js](src/book.js) |
| Local server and CLI | [server/server.mjs](server/server.mjs), [bin/nec.mjs](bin/nec.mjs) |

For a new indicator, add a registry entry with inputs, outputs and a calculation in `src/indicators.js`. Include a small fixture or an independent expected result. The indicator smoke test checks that each series produces usable values on a 600-bar sample. It enables the volume average and estimates trade side for Delta and CVD because OHLCV alone has no trade-side field.

## Before opening a pull request

- For a UI change, open the built file from disk in a fresh browser profile. Check the AAPL demo, keyboard navigation and a narrow viewport. Test a saved layout after reload.
- For replay changes, exercise a synthetic session at multiple clock positions. Compare the output to the source events up to each timestamp. See [the replay tests](test/tick.test.mjs).
- For server changes, use temporary data directories, mocked providers and loopback fixtures. Keep broker routing off. Avoid credentials, real account records and personal file paths in fixtures, screenshots and logs.
- Describe the behavior you changed and the checks you ran. Report sensitive issues privately to the maintainer.
