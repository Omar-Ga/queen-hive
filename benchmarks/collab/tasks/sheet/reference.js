class Err { constructor(code) { this.code = code; } }
const E = (c) => new Err(c);
const isErr = (v) => v instanceof Err;

function tokenize(src) {
  const toks = []; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/\d/.test(c)) { const m = /^\d+(\.\d+)?/.exec(src.slice(i)); toks.push({ t: 'num', v: Number(m[0]), text: m[0] }); i += m[0].length; if (/[A-Za-z_.]/.test(src[i] || '')) throw new Error('syntax'); continue; }
    if (c === '"') {
      let s = ''; i++;
      for (;;) {
        if (i >= src.length) throw new Error('syntax');
        if (src[i] === '"') { if (src[i + 1] === '"') { s += '"'; i += 2; continue; } i++; break; }
        s += src[i++];
      }
      toks.push({ t: 'str', v: s }); continue;
    }
    if (/[A-Za-z_]/.test(c)) { const m = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(src.slice(i)); toks.push({ t: 'id', v: m[0] }); i += m[0].length; continue; }
    const two = src.slice(i, i + 2);
    if (['<>', '<=', '>='].includes(two)) { toks.push({ t: 'op', v: two }); i += 2; continue; }
    if ('=<>&+-*/^(),:'.includes(c)) { toks.push({ t: 'op', v: c }); i++; continue; }
    throw new Error('syntax');
  }
  return toks;
}

function parse(src) {
  const toks = tokenize(src); let p = 0;
  const peek = () => toks[p];
  const isOp = (v) => peek()?.t === 'op' && peek().v === v;
  const eat = (v) => { if (!isOp(v)) throw new Error('syntax'); p++; };
  function binary(next, ops) {
    return () => { let left = next(); while (peek()?.t === 'op' && ops.includes(peek().v)) { const op = toks[p++].v; left = { k: 'bin', op, l: left, r: next() }; } return left; };
  }
  const cmp = () => binary(concat, ['=', '<>', '<', '<=', '>', '>='])();
  const concat = () => binary(add, ['&'])();
  const add = () => binary(mul, ['+', '-'])();
  const mul = () => binary(pow, ['*', '/'])();
  function pow() { const base = unary(); if (isOp('^')) { p++; return { k: 'bin', op: '^', l: base, r: pow() }; } return base; }
  function unary() { if (isOp('-')) { p++; return { k: 'neg', e: unary() }; } return atom(); }
  function atom() {
    const t = toks[p++];
    if (!t) throw new Error('syntax');
    if (t.t === 'num') return { k: 'num', v: t.v };
    if (t.t === 'str') return { k: 'str', v: t.v };
    if (t.t === 'op' && t.v === '(') { const e = cmp(); eat(')'); return e; }
    if (t.t === 'id') {
      if (isOp('(')) {
        p++; const args = [];
        if (!isOp(')')) { for (;;) { args.push(cmp()); if (isOp(',')) { p++; continue; } break; } }
        eat(')'); return { k: 'call', name: t.v, args };
      }
      if (isOp(':')) { p++; const t2 = toks[p++]; if (!t2 || t2.t !== 'id') throw new Error('syntax'); return { k: 'range', a: t.v, b: t2.v }; }
      return { k: 'ref', name: t.v };
    }
    throw new Error('syntax');
  }
  const tree = cmp();
  if (p !== toks.length) throw new Error('syntax');
  return tree;
}

function parseRef(name) {
  const m = /^([A-Z])([1-9]\d?)$/.exec(name);
  return m ? { col: m[1].charCodeAt(0) - 65, row: Number(m[2]) } : null;
}
const refName = (col, row) => String.fromCharCode(65 + col) + row;

function roundDecimal(x, n) {
  const sign = x < 0 ? -1 : 1, a = Math.abs(x);
  const out = n >= 0 ? Math.round(Number((a * 10 ** n).toPrecision(12))) / 10 ** n : Math.round(Number((a / 10 ** -n).toPrecision(12))) * 10 ** -n;
  return sign * out;
}

export function evaluate(cells) {
  const memo = new Map(), active = new Set(), trees = new Map();
  function cellValue(name) {
    if (memo.has(name)) return memo.get(name);
    if (active.has(name)) return E('#CYCLE!');
    const raw = cells[name];
    if (raw === undefined || raw === '') return null;
    let value;
    if (raw.startsWith('=')) {
      active.add(name);
      try {
        let tree = trees.get(name);
        if (!tree) { try { tree = parse(raw.slice(1)); } catch { tree = { k: 'syntax' }; } trees.set(name, tree); }
        value = tree.k === 'syntax' ? E('#SYNTAX!') : run(tree);
      } finally { active.delete(name); }
    } else if (raw.trim() !== '' && Number.isFinite(Number(raw.trim()))) value = Number(raw.trim());
    else value = raw;
    memo.set(name, value);
    return value;
  }
  const num = (v) => (isErr(v) ? v : v === null ? 0 : typeof v === 'number' ? v : E('#VALUE!'));
  function rangeCells(node) {
    const a = parseRef(node.a), b = parseRef(node.b);
    if (!a || !b) return E('#REF!');
    const out = [];
    for (let r = Math.min(a.row, b.row); r <= Math.max(a.row, b.row); r++) for (let c = Math.min(a.col, b.col); c <= Math.max(a.col, b.col); c++) out.push(refName(c, r));
    return out;
  }
  function scalar(node) {
    if (node.k === 'range') return E('#VALUE!');
    return run(node);
  }
  function aggregate(name, args) {
    const nums = [];
    for (const arg of args) {
      if (arg.k === 'range') {
        const list = rangeCells(arg); if (isErr(list)) return list;
        for (const ref of list) { const v = cellValue(ref); if (isErr(v)) return v; if (typeof v === 'number') nums.push(v); }
      } else if (arg.k === 'ref') {
        if (!parseRef(arg.name)) return /^[A-Za-z]+\d+$/.test(arg.name) ? E('#REF!') : E('#NAME?');
        const v = cellValue(arg.name); if (isErr(v)) return v; if (typeof v === 'number') nums.push(v);
      } else {
        const v = run(arg); if (isErr(v)) return v;
        if (typeof v !== 'number') return E('#VALUE!');
        nums.push(v);
      }
    }
    if (name === 'SUM') return nums.reduce((s, x) => s + x, 0);
    if (name === 'AVG') return nums.length ? nums.reduce((s, x) => s + x, 0) / nums.length : E('#DIV/0!');
    if (!nums.length) return 0;
    return name === 'MIN' ? Math.min(...nums) : Math.max(...nums);
  }
  function run(node) {
    switch (node.k) {
      case 'num': case 'str': return node.v;
      case 'ref': {
        if (!parseRef(node.name)) return /^[A-Za-z]+\d+$/.test(node.name) ? E('#REF!') : E('#NAME?');
        return cellValue(node.name);
      }
      case 'range': return E('#VALUE!');
      case 'neg': { const v = num(scalar(node.e)); return isErr(v) ? v : -v; }
      case 'bin': {
        const l = scalar(node.l), r = scalar(node.r);
        if (isErr(l)) return l; if (isErr(r)) return r;
        if (node.op === '&') return String(l === null ? '' : l) + String(r === null ? '' : r);
        if (['=', '<>', '<', '<=', '>', '>='].includes(node.op)) {
          let a = l, b = r;
          if (a === null && b === null) { a = 0; b = 0; } else if (a === null) a = typeof b === 'number' ? 0 : ''; else if (b === null) b = typeof a === 'number' ? 0 : '';
          if (typeof a !== typeof b) return E('#VALUE!');
          const res = { '=': a === b, '<>': a !== b, '<': a < b, '<=': a <= b, '>': a > b, '>=': a >= b }[node.op];
          return res ? 1 : 0;
        }
        const x = num(l), y = num(r);
        if (isErr(x)) return x; if (isErr(y)) return y;
        if (node.op === '/' && y === 0) return E('#DIV/0!');
        const out = { '+': x + y, '-': x - y, '*': x * y, '/': x / y, '^': x ** y }[node.op];
        return Number.isFinite(out) ? out : E('#VALUE!');
      }
      case 'call': {
        const { name, args } = node;
        if (['SUM', 'MIN', 'MAX', 'AVG'].includes(name)) return aggregate(name, args);
        if (name === 'IF') {
          if (args.length !== 3 || args.some((a) => a.k === 'range')) return E('#VALUE!');
          const c = scalar(args[0]); if (isErr(c)) return c;
          if (typeof c === 'string') return E('#VALUE!');
          return run(args[c === null || c === 0 ? 2 : 1]);
        }
        if (name === 'ABS') {
          if (args.length !== 1 || args[0].k === 'range') return E('#VALUE!');
          const v = num(scalar(args[0])); return isErr(v) ? v : Math.abs(v);
        }
        if (name === 'ROUND') {
          if (args.length !== 2 || args.some((a) => a.k === 'range')) return E('#VALUE!');
          const x = num(scalar(args[0])); if (isErr(x)) return x;
          const n = num(scalar(args[1])); if (isErr(n)) return n;
          if (!Number.isInteger(n) || n < -10 || n > 10) return E('#VALUE!');
          return roundDecimal(x, n);
        }
        return E('#NAME?');
      }
      default: return E('#SYNTAX!');
    }
  }
  const out = {};
  for (const name of Object.keys(cells)) { const v = cellValue(name); out[name] = isErr(v) ? v.code : v === null ? '' : v; }
  return out;
}
