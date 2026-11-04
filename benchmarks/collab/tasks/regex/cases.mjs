import { rng, pick, int } from '../../lib.mjs';
import { exec } from './reference.js';

export const fn = 'exec';
const FORBID = String.raw`RegExp|\.match\(|\.matchAll\(|\.search\(|\.test\(|\.exec\(|(^|[=(,:;!&|?{}\s])\/[^/*\s][^/\n]*\/[gimsuy]*\s*[.,;)]`;

function atom(r, depth, groups) {
  const k = int(r, 0, 13);
  if (k <= 3) return pick(r, ['a', 'b', 'c', '1', ' ', '_']);
  if (k === 4) return '.';
  if (k === 5) return pick(r, ['[ab]', '[^a]', '[a-c]', '[^ab1]', '[\\d_]', '[a\\-]', '[-a]', '[\\w ]']);
  if (k === 6) return pick(r, ['\\d', '\\w', '\\s', '\\D', '\\W', '\\S', '\\b', '\\B']);
  if (k === 7 && groups.n >= 1) return '\\' + int(r, 1, groups.n);
  if (depth > 0 && k >= 8) {
    const kind = pick(r, ['(', '(', '(?:', '(?:', '(?=', '(?!']);
    if (kind === '(') groups.n++;
    return kind + alt(r, depth - 1, groups) + ')';
  }
  return pick(r, ['a', 'b']);
}
function piece(r, depth, groups) {
  const a = atom(r, depth, groups);
  if (/^(\\[bB]|\(\?[=!])/.test(a) || r() < 0.55) return a;
  const q = pick(r, ['*', '+', '?', '{2}', '{1,}', '{0,2}', '{2,3}', '*', '+']);
  return a + q + (r() < 0.3 ? '?' : '');
}
function seq(r, depth, groups) { return Array.from({ length: int(r, 1, 4) }, () => piece(r, depth, groups)).join(''); }
function alt(r, depth, groups) { const n = r() < 0.7 ? 1 : int(r, 2, 3); return Array.from({ length: n }, () => (r() < 0.05 ? '' : seq(r, depth, groups))).join('|'); }
function randomPattern(r) {
  const groups = { n: 0 };
  return (r() < 0.12 ? '^' : '') + alt(r, 2, groups) + (r() < 0.12 ? '$' : '');
}
function randomText(r) {
  return Array.from({ length: int(r, 3, 14) }, () => pick(r, ['a', 'a', 'a', 'b', 'b', 'c', '1', ' ', '_', 'a', 'b'])).join('');
}
const fixed = [
  ['abc', 'xxabcxx'], ['a|ab', 'ab'], ['(a|ab)(c|bcd)(d*)', 'abcd'], ['(a*)*', 'b'], ['(a*)+', 'aab'], ['(z)((a+)?(b+)?(c))*', 'zaacbbbcac'],
  ['a*?b', 'aaab'], ['a+?', 'aaa'], ['(a+)(b+)?\\1', 'aabaa'], ['(?=(a+))a*b\\1', 'baaabac'], ['(.*?)a(?!(a+)b\\2c)\\2(.*)', 'baaabaac'],
  ['\\bfoo\\b', 'a foo b'], ['\\Boo', 'foo'], ['^$', ''], ['^a$', 'a\n'], ['a.c', 'a\nc'], ['[a-c]+', 'xxabcabcxx'], ['[^a-c]+', 'abcxyzabc'],
  ['(a)|b', 'b'], ['(?:a|(b))+', 'ba'], ['x{2,3}', 'xxxx'], ['x{2,3}?', 'xxxx'], ['\\1(a)', 'aa'], 
  ['(', 'a'], [')', 'a'], ['[', 'a'], ['*a', 'a'], ['a**', 'a'], ['a{2,1}', 'aa'], ['[z-a]', 'a'], ['a\\', 'a'], ['a{1}{2}', 'aa'], ['^*', 'a'], ['\\b+', 'a'],
  ['', 'abc'], ['|', 'abc'], ['a||b', 'b'], ['(|a)+', 'aaa'], ['(a|)+', 'aaa'], ['(a?)*?b', 'aab'], ['([ab]*?)*c', 'abc'], ['[\\b]', 'a\bb'], ['\\.', 'a.b'], ['a{0}b', 'ab'], ['(a){0}b\\1', 'b'],
];
function toCase(pattern, text) {
  try { return { args: [pattern, text], expect: exec(pattern, text) }; } catch { return { args: [pattern, text], throws: true }; }
}
export function build() {
  const r = rng(31337);
  const hidden = [...fixed.map(([p, t]) => toCase(p, t)), ...Array.from({ length: 260 }, () => toCase(randomPattern(r), randomText(r)))];
  return { visible: [fixed[0], fixed[1], fixed[3], fixed[6], fixed[24], fixed[28]].map(([p, t]) => toCase(p, t)), hidden: { fn, list: hidden, forbid: FORBID } };
}
