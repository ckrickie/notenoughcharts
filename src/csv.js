// CSV import: detects delimiter, columns (English/German headers), date formats and decimal commas.
/* ---- CSV parsing: detects delimiter, columns, date format, decimal comma. Returns ascending bars. ---- */
export function parseCSV(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (lines.length < 2) throw new Error('CSV needs a header row and at least one data row.');
  const counts = { ';': 0, ',': 0, '\t': 0 };
  for (const ch of lines[0]) if (ch in counts) counts[ch]++;
  const delim = Object.keys(counts).sort((a, b) => counts[b] - counts[a])[0];
  const split = s => s.split(delim).map(x => x.trim().replace(/^"|"$/g, ''));
  const head = split(lines[0]).map(h => h.toLowerCase());
  const find = (...names) => head.findIndex(h => names.some(n => h === n || h.startsWith(n)));
  const iT = find('date', 'datum', 'time', 'zeit', 'timestamp', 'datetime');
  const iO = find('open', 'eröffnung', 'erster', 'eroeffnung');
  const iH = find('high', 'hoch');
  const iL = find('low', 'tief');
  let iC = head.findIndex(h => h === 'close' || h === 'schluss' || h === 'schlusskurs' || h === 'price' || h === 'kurs' || h === 'last' || h === 'zuletzt');
  if (iC < 0) iC = find('close', 'schluss', 'adj close');
  const iV = find('volume', 'volumen', 'vol', 'stück', 'stueck');
  if (iT < 0 || iC < 0) throw new Error('Could not find a date and a close/price column in: ' + head.join(', '));
  const decComma = delim === ';' || delim === '\t';
  const num = s => {
    if (s == null || s === '' || s === '-' || /null/i.test(s)) return NaN;
    s = s.replace(/[^\d.,\-eE]/g, '');
    if (decComma) s = s.replace(/\./g, '').replace(',', '.'); else s = s.replace(/,/g, '');
    return parseFloat(s);
  };
  // Decide DD/MM vs MM/DD for slash dates by scanning values.
  let dayFirst = delim === ';';
  for (const ln of lines.slice(1, 200)) {
    const m = split(ln)[iT].match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})/);
    if (m) { if (+m[1] > 12) { dayFirst = true; break; } if (+m[2] > 12) { dayFirst = false; break; } }
  }
  const toTime = s => {
    if (/^\d{9,13}$/.test(s)) { const n = +s; return n > 1e11 ? Math.floor(n / 1000) : n; }
    let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) / 1000;
    m = s.match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{2,4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (m) {
      let y = +m[3]; if (y < 100) y += 2000;
      const d = dayFirst ? +m[1] : +m[2], mo = dayFirst ? +m[2] : +m[1];
      return Date.UTC(y, mo - 1, d, +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) / 1000;
    }
    const t = Date.parse(s); return isNaN(t) ? NaN : t / 1000;
  };
  const map = new Map();
  for (const ln of lines.slice(1)) {
    const c = split(ln); const time = toTime(c[iT] || ''); const close = num(c[iC]);
    if (!isFinite(time) || !isFinite(close)) continue;
    let open = iO >= 0 ? num(c[iO]) : NaN, high = iH >= 0 ? num(c[iH]) : NaN, low = iL >= 0 ? num(c[iL]) : NaN;
    if (!isFinite(open)) open = close; if (!isFinite(high)) high = Math.max(open, close); if (!isFinite(low)) low = Math.min(open, close);
    const volume = iV >= 0 ? num(c[iV]) : NaN;
    map.set(time, { time, open, high, low, close, volume: isFinite(volume) ? volume : 0 });
  }
  const bars = [...map.values()].sort((a, b) => a.time - b.time);
  if (!bars.length) throw new Error('No valid rows found.');
  return bars;
}
