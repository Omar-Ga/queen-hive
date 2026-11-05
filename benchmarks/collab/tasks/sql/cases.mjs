import { rng, pick, int } from '../../lib.mjs';
import { query } from './reference.js';

export const fn = 'query';
const db = {
  emp: {
    columns: ['id', 'name', 'dept', 'salary', 'boss', 'city'],
    rows: [
      [1, 'Ann', 10, 5000, null, 'Oslo'], [2, 'bob', 10, 4000, 1, 'Rome'], [3, 'Cy', 20, null, 1, null], [4, 'Dee', 20, 4000, 3, 'Oslo'],
      [5, 'Eve', null, 3000, 3, 'Rome'], [6, 'Fay', 30, 4500, 1, 'Paris'], [7, 'Gus', 10, 4000, 2, 'Oslo'], [8, 'Hal', 40, 2500, null, 'Paris'],
    ],
  },
  dept: {
    columns: ['id', 'dname', 'budget'],
    rows: [[10, 'Eng', 100], [20, 'Ops', 50], [30, 'Art', null], [50, 'Legal', 70]],
  },
  empty: { columns: ['a', 'b'], rows: [] },
};
const NUM = ['e.id', 'e.salary', 'e.dept', 'e.boss', 'e.salary + 100', 'e.id * 2', 'e.salary / 1000', 'e.id % 3', '-e.id', 'ABS(e.boss - 3)', 'COALESCE(e.salary, 0)', 'COALESCE(e.dept, e.boss, 99)'];
const STR = ['e.name', 'e.city', 'UPPER(e.name)', 'LOWER(e.city)', "COALESCE(e.city, 'none')"];
const lit = (r) => pick(r, ['0', '1', '2', '3', '10', '20', '4000', '4500', '2.5', 'NULL']);
const slit = (r) => pick(r, ["'Oslo'", "'Rome'", "'a'", "'Ann'", "'bob'", 'NULL']);

function cond(r, depth, join) {
  const k = int(r, 0, 12);
  const n = () => pick(r, join ? [...NUM, 'd.budget', 'd.id'] : NUM);
  if (depth > 0 && k <= 2) return `(${cond(r, depth - 1, join)} ${pick(r, ['AND', 'OR'])} ${cond(r, depth - 1, join)})`;
  if (depth > 0 && k === 3) return `NOT ${cond(r, depth - 1, join)}`;
  if (k === 4) return `${n()} ${pick(r, ['=', '<>', '!=', '<', '<=', '>', '>='])} ${pick(r, [n(), lit(r)])}`;
  if (k === 5) return `${pick(r, STR)} ${pick(r, ['=', '<>', '<', '>='])} ${slit(r)}`;
  if (k === 6) return `${pick(r, [...NUM, ...STR])} IS ${pick(r, ['', 'NOT '])}NULL`;
  if (k === 7) return `${n()} ${pick(r, ['', 'NOT '])}IN (${Array.from({ length: int(r, 1, 3) }, () => lit(r)).join(', ')})`;
  if (k === 8) return `${n()} ${pick(r, ['', 'NOT '])}BETWEEN ${lit(r)} AND ${lit(r)}`;
  if (k === 9) return `${pick(r, STR)} ${pick(r, ['', 'NOT '])}LIKE ${pick(r, ["'%o%'", "'_o%'", "'O%'", "'%e'", "'%'", "'___'", 'NULL'])}`;
  if (k === 10) return pick(r, ['TRUE', 'FALSE', 'NULL', 'e.salary', 'e.dept - 10']);
  if (k === 11 && join) return `${pick(r, ['e.dept', 'e.id'])} = d.id`;
  return `${n()} ${pick(r, ['<', '>'])} ${lit(r)}`;
}
function selectList(r, join) {
  const items = [];
  for (let i = 0, n = int(r, 1, 4); i < n; i++) {
    const k = int(r, 0, 6);
    const base = k < 3 ? pick(r, ['e.id', 'e.name', 'e.salary', 'e.city', 'e.dept']) : k === 3 ? pick(r, NUM) : k === 4 ? pick(r, STR) : k === 5 && join ? pick(r, ['d.dname', 'd.budget', 'd.id']) : `${pick(r, NUM)} ${pick(r, ['+', '-', '*', '/'])} ${pick(r, NUM)}`;
    items.push(r() < 0.25 ? `${base} ${pick(r, ['AS ', ''])}x${i}` : base);
  }
  return items.join(', ');
}
function plainQuery(r) {
  const join = r() < 0.4;
  const from = join ? `emp e ${pick(r, ['INNER', 'LEFT'])} JOIN dept d ON ${pick(r, ['e.dept = d.id', 'e.dept = d.id AND d.budget > 60', 'd.id = e.dept OR e.salary > 4400', 'e.dept <> d.id AND d.budget IS NOT NULL'])}` : 'emp e';
  const star = r() < 0.12;
  let sql = `SELECT ${pick(r, ['', '', 'DISTINCT '])}${star ? '*' : selectList(r, join)} FROM ${from}`;
  if (r() < 0.6) sql += ` WHERE ${cond(r, 2, join)}`;
  if (r() < 0.55) sql += ` ORDER BY ${Array.from({ length: int(r, 1, 2) }, () => `${pick(r, ['e.salary', 'e.city', 'e.name', 'e.id', '2', '1', 'e.dept', 'e.boss', 'e.salary / 1000'])} ${pick(r, ['', 'ASC', 'DESC'])}`).join(', ')}`;
  if (r() < 0.3) sql += ` LIMIT ${int(r, 0, 5)}${r() < 0.5 ? ` OFFSET ${int(r, 0, 3)}` : ''}`;
  return sql;
}
function aggQuery(r) {
  const join = r() < 0.35;
  const from = join ? `emp e ${pick(r, ['INNER', 'LEFT'])} JOIN dept d ON e.dept = d.id` : 'emp e';
  const keys = pick(r, [[], ['e.dept'], ['e.city'], ['e.dept', 'e.city'], ...(join ? [['d.dname']] : [])]);
  const aggs = Array.from({ length: int(r, 1, 3) }, () => pick(r, ['COUNT(*)', 'COUNT(e.salary)', 'COUNT(DISTINCT e.salary)', 'COUNT(DISTINCT e.city)', 'SUM(e.salary)', 'AVG(e.salary)', 'MIN(e.name)', 'MAX(e.salary)', 'MIN(e.city)', 'SUM(e.salary) / COUNT(*)', 'MAX(e.id) - MIN(e.id)', 'COALESCE(AVG(e.boss), -1)', ...(join ? ['SUM(d.budget)', 'COUNT(d.id)', 'MAX(d.dname)'] : [])]));
  let sql = `SELECT ${pick(r, ['', '', 'DISTINCT '])}${[...keys, ...aggs.map((a, i) => (r() < 0.4 ? `${a} AS t${i}` : a))].join(', ')} FROM ${from}`;
  if (r() < 0.4) sql += ` WHERE ${cond(r, 1, join)}`;
  if (keys.length) sql += ` GROUP BY ${keys.join(', ')}`;
  if (r() < 0.45) sql += ` HAVING ${pick(r, ['COUNT(*) > 1', 'SUM(e.salary) >= 8000', 'MAX(e.salary) IS NOT NULL', 'AVG(e.salary) < 4500 OR COUNT(*) = 1', 'COUNT(e.city) = 0', 'MIN(e.id) <> 3'])}`;
  if (r() < 0.5) sql += ` ORDER BY ${pick(r, ['COUNT(*)', '1', '2', ...keys, 'SUM(e.salary) DESC', 'MAX(e.id) DESC'])} ${pick(r, ['', 'DESC'])}`;
  if (r() < 0.25) sql += ` LIMIT ${int(r, 1, 3)}`;
  return sql;
}
const fixed = [
  'SELECT * FROM dept', 'SELECT COUNT(*) FROM empty', 'SELECT SUM(a), MIN(b), COUNT(a) FROM empty', 'SELECT a FROM empty', 'SELECT a, COUNT(*) FROM empty GROUP BY a',
  'SELECT e.name FROM emp e WHERE e.salary > 3500 AND e.city IS NULL', 'SELECT name FROM emp WHERE NOT (salary > 3000 OR salary IS NULL)', 'SELECT name FROM emp WHERE salary NOT IN (4000, NULL)',
  'SELECT name FROM emp WHERE dept NOT IN (10, 20)', 'SELECT id, salary FROM emp ORDER BY salary', 'SELECT id, salary FROM emp ORDER BY salary DESC, id DESC',
  'SELECT DISTINCT salary FROM emp ORDER BY salary DESC', 'SELECT DISTINCT dept, city FROM emp', 'SELECT dept, COUNT(*) AS n FROM emp GROUP BY dept ORDER BY n DESC, dept',
  'SELECT dept, AVG(salary) FROM emp GROUP BY dept HAVING COUNT(*) > 1', 'SELECT city, COUNT(*), COUNT(salary), SUM(salary) FROM emp GROUP BY city',
  'SELECT e.name, d.dname FROM emp e LEFT JOIN dept d ON e.dept = d.id', 'SELECT e.name, d.dname FROM emp e INNER JOIN dept d ON e.dept = d.id ORDER BY d.dname, e.name',
  'SELECT d.dname, COUNT(e.id) FROM dept d LEFT JOIN emp e ON e.dept = d.id GROUP BY d.dname', 'SELECT name, salary / 0, salary % 0 FROM emp', "SELECT name FROM emp WHERE name LIKE 'b%'",
  "SELECT name FROM emp WHERE UPPER(name) LIKE 'B%'", 'SELECT 1 + 1 FROM dept', 'SELECT id AS k, id * 2 FROM dept ORDER BY k DESC LIMIT 2 OFFSET 1', 'SELECT id FROM dept LIMIT 0',
  'SELECT salary BETWEEN 3000 AND 4500, salary IN (NULL, 1), NULL = NULL, NULL IS NULL FROM emp', 'SELECT COALESCE(city, name), LENGTH(name) FROM emp', 'SELECT id FROM emp e JOIN dept d ON e.dept = d.id',
  'SELECT id FROM emp e INNER JOIN dept d ON e.dept = d.id', 'SELECT e.id FROM emp e INNER JOIN dept e ON e.dept = e.id', 'SELECT name, COUNT(*) FROM emp', 'SELECT dept, name FROM emp GROUP BY dept',
  'SELECT * FROM emp GROUP BY dept', 'SELECT COUNT(*) FROM emp WHERE COUNT(*) > 1', 'SELECT SUM(COUNT(*)) FROM emp', 'SELECT zzz FROM emp', 'SELECT id FROM nope', 'SELECT id FROM emp HAVING id > 1',
  "SELECT name + 1 FROM emp", "SELECT id FROM emp WHERE name = 5", 'SELECT id FROM emp WHERE name', 'SELECT id FROM emp ORDER BY 3', 'SELECT id FROM emp ORDER BY 0', 'SELECT id FROM emp LIMIT -1', 'SELECT id FROM emp LIMIT 1.5',
  'select Id from emp', 'SELECT id, FROM emp', 'SELECT id FROM emp WHERE', 'SELECT id FROM emp e WHERE e.salary > 1 > 0', 'SELECT AVG(name) FROM emp', 'SELECT MIN(id), MAX(name) FROM emp', 'SELECT MIN(salary) + MIN(city) FROM emp',
  'SELECT SUM(salary), AVG(salary) FROM emp WHERE id > 100', 'SELECT dept, MAX(salary) m FROM emp GROUP BY dept ORDER BY m DESC, dept', 'SELECT COUNT(DISTINCT dept), COUNT(DISTINCT city) FROM emp',
  'SELECT dept FROM emp GROUP BY dept ORDER BY COUNT(*) DESC, dept DESC', "SELECT 'it''s', name FROM dept LIMIT 1", 'SELECT -id, - -id, -(id + 1) FROM dept', 'SELECT NOT NULL, NOT 0, NOT 3 FROM dept LIMIT 1',
  'SELECT TRUE AND NULL, FALSE AND NULL, TRUE OR NULL, FALSE OR NULL FROM dept LIMIT 1', 'SELECT id FROM emp WHERE salary > 3000 OR city = \'Oslo\' AND dept = 10', 'SELECT COALESCE() FROM emp', 'SELECT NOPE(id) FROM emp',
  'SELECT e.id FROM emp AS e LEFT JOIN dept AS d ON d.id = e.dept WHERE d.id IS NULL', 'SELECT d.dname, SUM(e.salary) FROM emp e LEFT JOIN dept d ON e.dept = d.id GROUP BY d.dname ORDER BY 2',
];
function run(sql) { try { return { args: [db, sql], expect: query(db, sql) }; } catch { return { args: [db, sql], throws: true }; } }
export function build() {
  const r = rng(9091);
  const list = [...fixed.map(run), ...Array.from({ length: 140 }, () => run(plainQuery(r))), ...Array.from({ length: 100 }, () => run(aggQuery(r)))];
  return { visible: [fixed[0], fixed[5], fixed[14], fixed[16], fixed[33]].map(run), hidden: { fn, list } };
}
