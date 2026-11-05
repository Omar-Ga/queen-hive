import { rng, pick, int } from '../../lib.mjs';
import { evaluate } from './reference.js';

export const fn = 'evaluate';
const REFS = ['A1', 'B1', 'C1', 'A2', 'B2', 'C2', 'A3', 'B3', 'C3'];

function expr(r, depth) {
  const leaf = () => {
    const k = int(r, 0, 9);
    if (k < 3) return pick(r, ['0', '1', '2', '3', '10', '2.5', '0.1', '7']);
    if (k < 7) return pick(r, REFS);
    if (k === 7) return pick(r, ['"a"', '"B"', '""', '"x""y"']);
    if (k === 8) return pick(r, [`${pick(r, REFS)}:${pick(r, REFS)}`, 'A1:C3']);
    return pick(r, ['Z99', 'A0', 'A100', 'a1', 'FOO', 'AA1']);
  };
  if (depth <= 0 || r() < 0.25) return leaf();
  const k = int(r, 0, 9);
  const sub = () => expr(r, depth - 1);
  if (k <= 3) return `${sub()} ${pick(r, ['+', '-', '*', '/', '^'])} ${sub()}`;
  if (k === 4) return `${sub()} ${pick(r, ['=', '<>', '<', '<=', '>', '>=', '&'])} ${sub()}`;
  if (k === 5) return `${pick(r, ['SUM', 'MIN', 'MAX', 'AVG'])}(${Array.from({ length: int(r, 0, 3) }, sub).join(', ')})`;
  if (k === 6) return `IF(${sub()}, ${sub()}, ${sub()})`;
  if (k === 7) return pick(r, [`ABS(${sub()})`, `ROUND(${sub()}, ${pick(r, ['0', '1', '2', '-1', '11'])})`, `sum(${sub()})`, `NOPE(${sub()})`]);
  if (k === 8) return `-${sub()}`;
  return `(${sub()})`;
}
function randomSheet(r) {
  const sheet = {};
  for (const ref of REFS) {
    const k = int(r, 0, 9);
    if (k < 3) sheet[ref] = pick(r, ['0', '1', '2', '3', '-4', '2.5', '10', ' 7 ', '0.1', '1e2', '2.675', '-1.5']);
    else if (k === 3) sheet[ref] = pick(r, ['abc', 'Hello', '', ' ', 'NaN', '12px']);
    else if (k > 3 && k < 5 && r() < 0.5) continue;
    else sheet[ref] = '=' + expr(r, int(r, 1, 3));
  }
  return sheet;
}
const fixed = [
  { A1: '2', B1: '3', C1: '=A1+B1*2' }, { A1: '=-2^2', B1: '=2^-2', C1: '=2^3^2', D1: '=(1+2)*3' },
  { A1: '=B1', B1: '=A1', C1: '=A1+1' }, { A1: '=IF(1,5,B1)', B1: '=A1' }, { A1: '=IF(B1,1,2)', B1: '=A1' },
  { A1: '1', A2: '2', A3: 'x', A4: '', B1: '=SUM(A1:A4)', B2: '=AVG(A1:A4)', B3: '=MAX(A4:A1)', B4: '=MIN(A3)' },
  { A1: '=1/0', B1: '=A1+"x"', C1: '="x"+A1', D1: '=IF(1,2,1/0)' }, { A1: '=ROUND(2.675,2)', B1: '=ROUND(-1.5,0)', C1: '=ROUND(1250,-2)', D1: '=ROUND(1.005,2)', E1: '=ROUND(0.5,0)', F1: '=ROUND(-0.5,0)' },
  { A1: '="a"&1&B9', B1: '=1&2', C1: '="x"="x"', D1: '="a"<"B"', E1: '="a"<1', F1: '=B9<1', G1: '=B9<"a"' },
  { A1: '=SUM(1,2,"3")', B1: '=SUM(C1,2)', C1: 'text', D1: '=SUM()', E1: '=AVG()', F1: '=MIN()', G1: '=SUM(A1:C1)' },
  { A1: '=(1+2', B1: '=', C1: '=1 2', D1: '=1+', E1: '=SUM(1,)', F1: '=.5+1', G1: '=1.+1', H1: '=)' },
  { A1: '=Z99', B1: '=A0', C1: '=A100', D1: '=a1', E1: '=FOO', F1: '=NOPE(1)', G1: '=sum(1)', H1: '=AA1', I1: '=A1:B2', J1: '=SUM(A0:B2)' },
  { A1: '=IF("x",1,2)', B1: '=IF(B9,1,2)', C1: '=IF(1,2)', D1: '=IF(A1:A2,1,2)', E1: '=ABS(-3)', F1: '=ABS(B9)', G1: '=ABS("a")', H1: '=ABS(1,2)', I1: '=ROUND(1)', J1: '=ROUND(1,1.5)' },
  { A1: '=1+B1', B1: '=2+C1', C1: '=3+A1', D1: '=IF(1,4,A1)', E1: '=A1+D1' }, { A1: '=3 <> 4', B1: '=2>=2', C1: '=1<2<3', D1: '=2<1=0', E1: '=1+2&3' },
  { A1: '0.1', B1: '0.2', C1: '=A1+B1', D1: '=C1*10', E1: '=(0-8)^0.5', F1: '=0^0', G1: '=1/3' },
];
export function build() {
  const r = rng(424242);
  const hidden = [...fixed, ...Array.from({ length: 160 }, () => randomSheet(r))].map((sheet) => ({ args: [sheet], expect: evaluate(sheet) }));
  const visible = [fixed[0], fixed[2], fixed[5], fixed[6]].map((sheet) => ({ args: [sheet], expect: evaluate(sheet) }));
  return { visible, hidden: { fn, list: hidden } };
}
