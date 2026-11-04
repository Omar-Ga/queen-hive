const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOWS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const SPECS = [
  { min: 0, max: 59 }, { min: 0, max: 23 }, { min: 1, max: 31 },
  { min: 1, max: 12, names: MONTHS, offset: 1 }, { min: 0, max: 7, names: DOWS, offset: 0, starMax: 6 },
];
function value(text, spec) {
  if (/^\d+$/.test(text)) { const n = Number(text); if (n < spec.min || n > spec.max) throw new Error('range'); return n; }
  const i = spec.names ? spec.names.indexOf(text.toLowerCase()) : -1;
  if (i < 0) throw new Error('value');
  return i + spec.offset;
}
function field(text, spec, extra) {
  const out = new Set();
  const top = spec.starMax ?? spec.max;
  for (const item of text.split(',')) {
    if (!item) throw new Error('empty');
    if (extra && item.toUpperCase() === 'L' && spec.max === 31) { extra.last = true; continue; }
    if (extra && spec.names === DOWS) {
      const m = /^([^#]+)#(\d+)$/.exec(item), l = /^(.+)L$/i.exec(item);
      if (m) { const k = Number(m[2]); if (k < 1 || k > 5) throw new Error('nth'); const d = value(m[1], spec) % 7; extra.nth.push([d, k]); continue; }
      if (l && !DOWS.includes(item.toLowerCase())) { extra.lastDow.push(value(l[1], spec) % 7); continue; }
    }
    const [base, stepText, surplus] = item.split('/');
    if (surplus !== undefined) throw new Error('step');
    let step = 1;
    if (stepText !== undefined) { if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new Error('step'); step = Number(stepText); }
    let lo, hi;
    if (base === '*') { lo = spec.min; hi = top; }
    else if (base.includes('-')) {
      const [a, b, more] = base.split('-'); if (more !== undefined || !a || !b) throw new Error('range');
      lo = value(a, spec); hi = value(b, spec); if (lo > hi) throw new Error('range');
    } else { lo = value(base, spec); hi = stepText !== undefined ? top : lo; if (stepText !== undefined && lo > hi) throw new Error('range'); }
    for (let v = lo; v <= hi; v += step) out.add(spec.names === DOWS && v === 7 ? 0 : v);
  }
  return out;
}
export function nextRun(expr, after) {
  if (typeof expr !== 'string') throw new Error('expr');
  const MACROS = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' };
  if (expr.trim().startsWith('@')) { expr = MACROS[expr.trim().toLowerCase()]; if (!expr) throw new Error('macro'); }
  const parts = expr.trim().split(/ +/);
  const domExtra = { last: false }, dowExtra = { nth: [], lastDow: [] };
  if (parts.length !== 5) throw new Error('fields');
  const [mins, hours, doms, months, dows] = parts.map((p, i) => field(p, SPECS[i], i === 2 ? domExtra : i === 4 ? dowExtra : null));
  const domRestricted = !parts[2].startsWith('*'), dowRestricted = !parts[4].startsWith('*');
  const start = new Date(after);
  if (Number.isNaN(start.getTime())) throw new Error('after');
  const startMinute = Math.floor(start.getTime() / 60000) * 60000;
  const day0 = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate());
  for (let d = 0; d <= 2922; d++) {
    const day = new Date(day0 + d * 86400000);
    if (!months.has(day.getUTCMonth() + 1)) continue;
    const date = day.getUTCDate(), dow = day.getUTCDay(), dim = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
    const domOk = doms.has(date) || (domExtra.last && date === dim);
    const dowOk = dows.has(dow) || dowExtra.nth.some(([n, k]) => n === dow && Math.ceil(date / 7) === k) || dowExtra.lastDow.some((n) => n === dow && date + 7 > dim);
    if (!(domRestricted && dowRestricted ? domOk || dowOk : domOk && dowOk)) continue;
    for (const h of [...hours].sort((a, b) => a - b)) for (const m of [...mins].sort((a, b) => a - b)) {
      const t = day0 + d * 86400000 + h * 3600000 + m * 60000;
      if (t > startMinute) return new Date(t).toISOString();
    }
  }
  return null;
}
