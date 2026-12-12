import { rng, pick, int } from '../../lib.mjs';
import { nextRun } from './reference.js';

export const fn = 'nextRun';
const MON = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function item(r, min, max, names, offset = 0, dow = false) {
  const num = () => int(r, min, max);
  const nm = (v) => (names && v - offset < names.length && r() < 0.4 ? pick(r, [names[v - offset], names[v - offset].toUpperCase()]) : String(v));
  const kind = int(r, 0, 5);
  if (kind === 0) return '*';
  if (kind === 1) return nm(num());
  if (kind === 2) { const a = num(), b = int(r, a, max); return `${nm(a)}-${nm(b)}`; }
  if (kind === 3) return `*/${int(r, 1, Math.max(2, Math.floor((max - min) / 2)))}`;
  if (kind === 4) { const a = num(), b = int(r, a, max); return `${a}-${b}/${int(r, 1, 5)}`; }
  const a = int(r, min, dow ? 6 : max); return `${a}/${int(r, 1, 7)}`;
}
function field(r, min, max, names, offset, dow) {
  const n = r() < 0.7 ? 1 : int(r, 2, 3);
  return Array.from({ length: n }, () => item(r, min, max, names, offset, dow)).join(',');
}
function dayExtras(r) {
  const n = pick(r, ['L', 'L,15', '1,L', '28-31', 'L,*/10']);
  return n;
}
function dowExtras(r) {
  return pick(r, ['5#2', 'fri#1', 'MON#5', '0#3', '7#2', '1-5,6#1', '5L', 'sunL', '1L,3L', '2#2,4#4', '3L']);
}
function randomExpr(r) {
  if (r() < 0.15) return pick(r, ['@yearly', '@monthly', '@weekly', '@daily', '@hourly', '@Midnight', '@annually', '@never', ' @daily ']);
  if (r() < 0.35) return [field(r, 0, 59), field(r, 0, 23), r() < 0.5 ? dayExtras(r) : '*', r() < 0.4 ? '*' : field(r, 1, 12, MON, 1), r() < 0.5 ? dowExtras(r) : '*'].join(' ');
  return [field(r, 0, 59), field(r, 0, 23), r() < 0.45 ? '*' : field(r, 1, 31), r() < 0.5 ? '*' : field(r, 1, 12, MON, 1), r() < 0.45 ? '*' : field(r, 0, 7, DOW, 0, true)].join(' ');
}
function randomAfter(r) {
  const base = Date.UTC(2024, 0, 1) + Math.floor(r() * 7 * 365 * 86400000);
  const snap = pick(r, [0, 1, 2, 3]);
  const d = new Date(base);
  if (snap === 1) return new Date(Date.UTC(d.getUTCFullYear(), 1, 28, int(r, 22, 23), int(r, 0, 59), int(r, 0, 59), int(r, 0, 999))).toISOString();
  if (snap === 2) return new Date(Date.UTC(d.getUTCFullYear(), 11, 31, 23, int(r, 50, 59), int(r, 0, 59))).toISOString();
  return d.toISOString();
}
const fixed = [
  ['* * * * *', '2026-03-01T12:00:00.000Z'], ['* * * * *', '2026-03-01T12:00:30.000Z'], ['*/15 * * * *', '2026-03-01T12:45:00.000Z'],
  ['0 0 29 2 *', '2024-03-01T00:00:00Z'], ['0 0 29 2 *', '2025-01-01T00:00:00Z'], ['0 0 30 2 *', '2025-01-01T00:00:00Z'],
  ['0 9 1 * mon', '2026-01-01T00:00:00Z'], ['0 9 */2 * mon', '2026-01-01T00:00:00Z'], ['30 4 1,15 * 5', '2026-06-10T00:00:00Z'],
  ['0 0 * * 7', '2026-11-04T10:00:00Z'], ['0 0 * * 0', '2026-11-04T10:00:00Z'], ['0 0 * * 5-7', '2026-11-04T10:00:00Z'],
  ['10-50/15 */6 * jan-mar *', '2026-12-31T23:59:59Z'], ['5/20 0 31 * *', '2026-04-01T00:00:00Z'], ['0 0 1 1 *', '2026-01-01T00:00:00Z'],
  ['0 0 31 4 *', '2026-01-01T00:00:00Z'], ['59 23 31 12 *', '2026-12-31T23:59:00Z'], ['0 12 * JAN-MAR MON-FRI', '2026-02-27T12:00:00Z'],
  ['', '2026-01-01T00:00:00Z'], ['* * * *', '2026-01-01T00:00:00Z'], ['* * * * * *', '2026-01-01T00:00:00Z'], ['60 * * * *', '2026-01-01T00:00:00Z'],
  ['* 24 * * *', '2026-01-01T00:00:00Z'], ['* * 0 * *', '2026-01-01T00:00:00Z'], ['* * 32 * *', '2026-01-01T00:00:00Z'], ['* * * 13 *', '2026-01-01T00:00:00Z'],
  ['* * * * 8', '2026-01-01T00:00:00Z'], ['*/0 * * * *', '2026-01-01T00:00:00Z'], ['5-1 * * * *', '2026-01-01T00:00:00Z'], ['1,,2 * * * *', '2026-01-01T00:00:00Z'],
  ['* * * mon *', '2026-01-01T00:00:00Z'], ['* * * * fri-sun', '2026-01-01T00:00:00Z'], ['* * * foo *', '2026-01-01T00:00:00Z'], ['*/ * * * *', '2026-01-01T00:00:00Z'],
  ['0 0 L * *', '2026-01-15T00:00:00Z'], ['0 0 L 2 *', '2027-12-31T00:00:00Z'], ['0 0 L 2 *', '2028-02-15T00:00:00Z'], ['0 8 * * 5#2', '2026-11-04T00:00:00Z'], ['0 8 * * 5#5', '2026-01-01T00:00:00Z'], ['0 8 * * 5L', '2026-11-04T00:00:00Z'],
  ['0 8 * * friL', '2026-11-27T08:00:00Z'], ['0 0 15 * 1#1', '2026-11-04T00:00:00Z'], ['0 0 L * 1#1', '2026-11-04T00:00:00Z'], ['0 0 * * 5#6', '2026-01-01T00:00:00Z'], ['0 0 * * 5#0', '2026-01-01T00:00:00Z'], ['0 0 * * 5#2/2', '2026-01-01T00:00:00Z'], ['0 0 L/2 * *', '2026-01-01T00:00:00Z'],
  ['@yearly', '2026-01-01T00:00:00Z'], ['@weekly', '2026-11-04T10:00:00Z'], ['@hourly', '2026-11-04T10:30:00Z'], ['@DAILY', '2026-11-04T00:00:00Z'], ['@reboot', '2026-01-01T00:00:00Z'], ['@daily * * * *', '2026-01-01T00:00:00Z'], ['0 0 L-1 * *', '2026-01-01T00:00:00Z'], ['0 0 * * 7L', '2026-11-04T00:00:00Z'],
  ['  0   12  *  *  *  ', '2026-01-01T12:00:00Z'], ['0 0 29-31 2 *', '2026-01-01T00:00:00Z'], ['*/20 */11 * * *', '2026-05-05T05:05:05.555Z'],
];
function toCase(expr, after) { try { return { args: [expr, after], expect: nextRun(expr, after) }; } catch { return { args: [expr, after], throws: true }; } }

export function build() {
  const r = rng(77);
  const hidden = [...fixed.map(([e, a]) => toCase(e, a)), ...Array.from({ length: 200 }, () => toCase(randomExpr(r), randomAfter(r)))];
  const visible = [fixed[0], fixed[2], fixed[4], fixed[6], fixed[18], fixed[20]].map(([e, a]) => toCase(e, a));
  return { visible, hidden: { fn, list: hidden } };
}
