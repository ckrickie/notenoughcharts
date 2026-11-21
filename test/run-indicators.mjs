import { INDICATORS, run } from '../src/indicators.js';
import fs from 'fs';
const rows = JSON.parse(fs.readFileSync(process.argv[2] || 'test/aapl.json'));
const A = (i) => Float64Array.from(rows.map(r => r[i]));
const d = { t: Float64Array.from(rows.map(r => Date.parse(r[0] + 'T00:00:00Z') / 1000)), o: A(1), h: A(2), l: A(3), c: A(4), v: A(5), weekly: false };
const out = {}; let bad = 0; const t0 = performance.now();
for (const def of INDICATORS) {
  const r = run(def.id, d, {});
  for (const [k, arr] of Object.entries(r.outputs)) {
    let inf = 0, nan = 0; for (const x of arr) { if (x === Infinity || x === -Infinity) inf++; if (x !== x) nan++; }
    const last = arr[arr.length - 1];
    if (inf || (nan === arr.length && !(def.id === 'vol' && k === 'ma'))) { bad++; console.log('BAD', def.id, k, { inf, nan }); }
    out[def.id + '.' + k] = last;
  }
}
const ms = performance.now() - t0;
fs.writeFileSync(process.argv[3] || '/tmp/ind_last.json', JSON.stringify(out));
console.log(INDICATORS.length, 'indicators,', Object.keys(out).length, 'outputs, bad:', bad, 'all computed in', ms.toFixed(1), 'ms for', rows.length, 'bars');
