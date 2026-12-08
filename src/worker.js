// Indicator worker: keeps the current dataset and computes studies off the main thread.
import { run } from './indicators.js';

let data = null, ver = -1;
self.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'set') { data = m.data; ver = m.ver; return; }
  if (m.type === 'calc') {
    if (!data) return; // always computes on the newest data it has
    const results = [], transfer = [];
    for (const job of m.jobs) {
      try {
        const r = run(job.id, data, job.params);
        results.push({ uid: job.uid, outputs: r.outputs, shift: r.shift });
        for (const k in r.outputs) if (!transfer.includes(r.outputs[k].buffer) && r.outputs[k] !== data[k]) transfer.push(r.outputs[k].buffer);
      } catch (err) { results.push({ uid: job.uid, error: String(err.message || err) }); }
    }
    // never transfer the shared input arrays (e.g. Volume returns D.v itself)
    const inputs = new Set(['t', 'o', 'h', 'l', 'c', 'v', 'b'].filter((k) => data[k]).map((k) => data[k].buffer));
    self.postMessage({ type: 'res', ver, seq: m.seq, results }, transfer.filter((b) => !inputs.has(b)));
  }
};
