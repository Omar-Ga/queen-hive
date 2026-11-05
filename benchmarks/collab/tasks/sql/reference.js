const KEYWORDS = new Set(['SELECT', 'FROM', 'WHERE', 'GROUP', 'BY', 'HAVING', 'ORDER', 'LIMIT', 'OFFSET', 'JOIN', 'INNER', 'LEFT', 'ON', 'AS', 'AND', 'OR', 'NOT', 'IS', 'NULL', 'IN', 'BETWEEN', 'LIKE', 'DISTINCT', 'ASC', 'DESC', 'TRUE', 'FALSE']);
const AGGS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX']);
const FUNCS = { UPPER: 1, LOWER: 1, LENGTH: 1, ABS: 1 };
const fail = (m) => { throw new Error(m); };

function tokenize(sql) {
  const out = []; let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (/[0-9]/.test(c)) { const m = /^\d+(\.\d+)?/.exec(sql.slice(i)); out.push({ t: 'num', v: Number(m[0]) }); i += m[0].length; continue; }
    if (c === "'") {
      let s = ''; i++;
      for (;;) { if (i >= sql.length) fail('string'); if (sql[i] === "'") { if (sql[i + 1] === "'") { s += "'"; i += 2; continue; } i++; break; } s += sql[i++]; }
      out.push({ t: 'str', v: s }); continue;
    }
    if (/[A-Za-z_]/.test(c)) { const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(sql.slice(i)); i += m[0].length; out.push(KEYWORDS.has(m[0].toUpperCase()) ? { t: 'kw', v: m[0].toUpperCase() } : { t: 'id', v: m[0] }); continue; }
    const two = sql.slice(i, i + 2);
    if (['<>', '!=', '<=', '>='].includes(two)) { out.push({ t: 'op', v: two === '!=' ? '<>' : two }); i += 2; continue; }
    if ('=<>+-*/%(),.'.includes(c)) { out.push({ t: 'op', v: c }); i++; continue; }
    fail('char');
  }
  return out;
}

function parse(sql) {
  const toks = tokenize(sql); let p = 0;
  const peek = () => toks[p];
  const isKw = (v) => peek()?.t === 'kw' && peek().v === v;
  const isOp = (v) => peek()?.t === 'op' && peek().v === v;
  const eatKw = (v) => { if (!isKw(v)) fail('expected ' + v); p++; };
  const eatOp = (v) => { if (!isOp(v)) fail('expected ' + v); p++; };
  const takeKw = (v) => (isKw(v) ? (p++, true) : false);
  const ident = () => { const t = toks[p++]; if (!t || t.t !== 'id') fail('identifier'); return t.v; };

  function or() { let l = and(); while (takeKw('OR')) l = { k: 'or', l, r: and() }; return l; }
  function and() { let l = not(); while (takeKw('AND')) l = { k: 'and', l, r: not() }; return l; }
  function not() { if (takeKw('NOT')) return { k: 'not', e: not() }; return cmp(); }
  function cmp() {
    const l = add();
    const t = peek();
    if (t?.t === 'op' && ['=', '<>', '<', '<=', '>', '>='].includes(t.v)) { p++; return { k: 'cmp', op: t.v, l, r: add() }; }
    if (isKw('IS')) { p++; const neg = takeKw('NOT'); eatKw('NULL'); return { k: 'isnull', e: l, neg }; }
    const neg = isKw('NOT') && ['IN', 'BETWEEN', 'LIKE'].includes(toks[p + 1]?.v) && toks[p + 1].t === 'kw';
    if (neg) p++;
    if (takeKw('IN')) { eatOp('('); const items = [or()]; while (isOp(',')) { p++; items.push(or()); } eatOp(')'); const n = { k: 'in', e: l, items }; return neg ? { k: 'not', e: n } : n; }
    if (takeKw('BETWEEN')) { const a = add(); eatKw('AND'); const b = add(); const n = { k: 'between', e: l, a, b }; return neg ? { k: 'not', e: n } : n; }
    if (takeKw('LIKE')) { const n = { k: 'like', e: l, pat: add() }; return neg ? { k: 'not', e: n } : n; }
    return l;
  }
  function add() { let l = mul(); while (isOp('+') || isOp('-')) { const op = toks[p++].v; l = { k: 'arith', op, l, r: mul() }; } return l; }
  function mul() { let l = unary(); while (isOp('*') || isOp('/') || isOp('%')) { const op = toks[p++].v; l = { k: 'arith', op, l, r: unary() }; } return l; }
  function unary() { if (isOp('-')) { p++; return { k: 'neg', e: unary() }; } return primary(); }
  function primary() {
    const t = toks[p++];
    if (!t) fail('eof');
    if (t.t === 'num') return { k: 'lit', v: t.v };
    if (t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'kw' && t.v === 'NULL') return { k: 'lit', v: null };
    if (t.t === 'kw' && t.v === 'TRUE') return { k: 'lit', v: 1 };
    if (t.t === 'kw' && t.v === 'FALSE') return { k: 'lit', v: 0 };
    if (t.t === 'op' && t.v === '(') { const e = or(); eatOp(')'); return e; }
    if (t.t === 'id') {
      if (isOp('(')) {
        p++; const name = t.v.toUpperCase();
        if (AGGS.has(name)) {
          if (isOp('*')) { if (name !== 'COUNT') fail('star'); p++; eatOp(')'); return { k: 'agg', name, star: true }; }
          const distinct = takeKw('DISTINCT'); if (distinct && name !== 'COUNT') fail('distinct');
          const arg = or(); eatOp(')'); return { k: 'agg', name, arg, distinct };
        }
        if (name !== 'COALESCE' && !(name in FUNCS)) fail('function');
        const args = [];
        if (!isOp(')')) { args.push(or()); while (isOp(',')) { p++; args.push(or()); } }
        eatOp(')');
        if (name === 'COALESCE' ? args.length < 1 : args.length !== 1) fail('arity');
        return { k: 'fn', name, args };
      }
      if (isOp('.')) { p++; return { k: 'col', q: t.v, name: ident() }; }
      return { k: 'col', q: null, name: t.v };
    }
    fail('unexpected');
  }

  eatKw('SELECT');
  const distinct = takeKw('DISTINCT');
  const items = [];
  for (;;) {
    if (isOp('*')) { p++; items.push({ star: true }); }
    else {
      const expr = or(); let alias = null;
      if (takeKw('AS')) alias = ident(); else if (peek()?.t === 'id') alias = ident();
      items.push({ expr, alias });
    }
    if (isOp(',')) { p++; continue; }
    break;
  }
  eatKw('FROM');
  const source = (() => { const table = ident(); let alias = null; if (takeKw('AS')) alias = ident(); else if (peek()?.t === 'id') alias = ident(); return { table, alias: alias || table }; })();
  let join = null;
  if (isKw('INNER') || isKw('LEFT')) {
    const left = toks[p++].v === 'LEFT'; eatKw('JOIN');
    const table = ident(); let alias = null; if (takeKw('AS')) alias = ident(); else if (peek()?.t === 'id') alias = ident();
    eatKw('ON'); join = { left, table, alias: alias || table, on: or() };
  }
  const where = takeKw('WHERE') ? or() : null;
  let groupBy = null;
  if (takeKw('GROUP')) { eatKw('BY'); groupBy = []; for (;;) { const a = ident(); groupBy.push(isOp('.') ? (p++, { k: 'col', q: a, name: ident() }) : { k: 'col', q: null, name: a }); if (isOp(',')) { p++; continue; } break; } }
  const having = takeKw('HAVING') ? or() : null;
  let orderBy = null;
  if (takeKw('ORDER')) { eatKw('BY'); orderBy = []; for (;;) { const e = or(); const desc = takeKw('DESC'); if (!desc) takeKw('ASC'); orderBy.push({ e, desc }); if (isOp(',')) { p++; continue; } break; } }
  let limit = null, offset = 0;
  if (takeKw('LIMIT')) {
    const t = toks[p++]; if (!t || t.t !== 'num' || !Number.isInteger(t.v)) fail('limit'); limit = t.v;
    if (takeKw('OFFSET')) { const o = toks[p++]; if (!o || o.t !== 'num' || !Number.isInteger(o.v)) fail('offset'); offset = o.v; }
  }
  if (p !== toks.length) fail('trailing');
  return { distinct, items, source, join, where, groupBy, having, orderBy, limit, offset };
}

const walk = (n, f) => { f(n); for (const key of ['l', 'r', 'e', 'a', 'b', 'pat', 'arg']) if (n[key] && typeof n[key] === 'object' && n[key].k) walk(n[key], f); for (const key of ['items', 'args']) if (Array.isArray(n[key])) n[key].forEach((c) => c.k && walk(c, f)); };
const truthy = (v) => { if (typeof v === 'string') fail('string condition'); return v !== null && v !== 0; };

export function query(db, sql) {
  const q = parse(sql);
  const src = db[q.source.table]; if (!src || !Object.hasOwn(db, q.source.table)) fail('table');
  const layout = src.columns.map((name) => ({ alias: q.source.alias, name }));
  let rows = src.rows.map((r) => [...r]);
  let joinTable = null;
  if (q.join) {
    joinTable = db[q.join.table]; if (!joinTable || !Object.hasOwn(db, q.join.table)) fail('table');
    if (q.join.alias === q.source.alias) fail('alias');
    for (const name of joinTable.columns) layout.push({ alias: q.join.alias, name });
  }
  const resolve = (c) => {
    const hits = layout.map((l, i) => (l.name === c.name && (c.q === null || l.alias === c.q) ? i : -1)).filter((i) => i >= 0);
    if (!hits.length) fail('unknown column'); if (hits.length > 1) fail('ambiguous');
    return hits[0];
  };
  // expand * and validate
  const items = [];
  for (const it of q.items) {
    if (it.star) layout.forEach((l, i) => items.push({ expr: { k: 'col', q: l.alias, name: l.name, idx: i }, alias: l.name, plain: true }));
    else items.push({ expr: it.expr, alias: it.alias, plain: it.expr.k === 'col' });
  }
  const aliasNames = items.map((i) => i.alias).filter(Boolean);
  const check = (n, allowAgg) => walk(n, (x) => {
    if (x.k === 'col') x.idx = resolve(x);
    if (x.k === 'agg') {
      if (!allowAgg) fail('aggregate not allowed');
      if (x.arg) walk(x.arg, (y) => { if (y.k === 'agg') fail('nested aggregate'); });
    }
  });
  items.forEach((i) => check(i.expr, true));
  if (q.join) check(q.join.on, false);
  if (q.where) check(q.where, false);
  const groupIdx = q.groupBy ? q.groupBy.map((c) => resolve(c)) : [];
  if (q.having) check(q.having, true);
  const orderTargets = (q.orderBy || []).map((o) => {
    if (o.e.k === 'lit' && typeof o.e.v === 'number') {
      if (!Number.isInteger(o.e.v) || o.e.v < 1 || o.e.v > items.length) fail('order position');
      return { pos: o.e.v - 1, desc: o.desc };
    }
    if (o.e.k === 'col' && o.e.q === null && aliasNames.includes(o.e.name)) return { pos: items.findIndex((i) => i.alias === o.e.name), desc: o.desc };
    check(o.e, true);
    return { expr: o.e, desc: o.desc };
  });
  let hasAgg = false;
  const scan = (n) => walk(n, (x) => { if (x.k === 'agg') hasAgg = true; });
  items.forEach((i) => scan(i.expr)); if (q.having) scan(q.having); orderTargets.forEach((o) => o.expr && scan(o.expr));
  const isAgg = Boolean(q.groupBy) || hasAgg;
  if (q.having && !isAgg) fail('having');
  if (isAgg) {
    const outside = (n) => { if (n.k === 'agg') return; if (n.k === 'col' && !groupIdx.includes(n.idx)) fail('not grouped'); for (const key of ['l', 'r', 'e', 'a', 'b', 'pat']) if (n[key]?.k) outside(n[key]); for (const key of ['items', 'args']) if (Array.isArray(n[key])) n[key].forEach(outside); };
    items.forEach((i) => outside(i.expr)); if (q.having) outside(q.having); orderTargets.forEach((o) => o.expr && outside(o.expr));
  }

  // evaluation
  const cmpVals = (a, b) => {
    if (a === null || b === null) return null;
    if (typeof a !== typeof b) fail('type');
    return a < b ? -1 : a > b ? 1 : 0;
  };
  const tri = (v) => { if (v === null) return null; if (typeof v === 'string') fail('string logic'); return v !== 0 ? 1 : 0; };
  const keyOf = (v) => (v === null ? 'n' : typeof v === 'number' ? 'd' + v : 's' + v);
  function ev(n, row, group) {
    switch (n.k) {
      case 'lit': return n.v;
      case 'col': return row[n.idx];
      case 'neg': { const v = ev(n.e, row, group); if (typeof v === 'string') fail('type'); return v === null ? null : -v; }
      case 'arith': {
        const a = ev(n.l, row, group), b = ev(n.r, row, group);
        if (typeof a === 'string' || typeof b === 'string') fail('type');
        if (a === null || b === null) return null;
        if (n.op === '+') return a + b; if (n.op === '-') return a - b; if (n.op === '*') return a * b;
        if (b === 0) return null;
        return n.op === '/' ? a / b : a % b;
      }
      case 'cmp': {
        const c = cmpVals(ev(n.l, row, group), ev(n.r, row, group)); if (c === null) return null;
        return ({ '=': c === 0, '<>': c !== 0, '<': c < 0, '<=': c <= 0, '>': c > 0, '>=': c >= 0 })[n.op] ? 1 : 0;
      }
      case 'and': { const a = tri(ev(n.l, row, group)), b = tri(ev(n.r, row, group)); if (a === 0 || b === 0) return 0; return a === null || b === null ? null : 1; }
      case 'or': { const a = tri(ev(n.l, row, group)), b = tri(ev(n.r, row, group)); if (a === 1 || b === 1) return 1; return a === null || b === null ? null : 0; }
      case 'not': { const a = tri(ev(n.e, row, group)); return a === null ? null : 1 - a; }
      case 'isnull': { const v = ev(n.e, row, group) === null; return (n.neg ? !v : v) ? 1 : 0; }
      case 'in': {
        const x = ev(n.e, row, group); const items2 = n.items.map((i) => ev(i, row, group));
        let sawNull = x === null, found = false;
        for (const v of items2) { const c = cmpVals(x, v); if (c === null) sawNull = true; else if (c === 0) found = true; }
        return found ? 1 : sawNull ? null : 0;
      }
      case 'between': {
        const x = ev(n.e, row, group), a = ev(n.a, row, group), b = ev(n.b, row, group);
        const c1 = cmpVals(x, a), c2 = cmpVals(x, b);
        const g = c1 === null ? null : c1 >= 0 ? 1 : 0, l = c2 === null ? null : c2 <= 0 ? 1 : 0;
        if (g === 0 || l === 0) return 0; return g === null || l === null ? null : 1;
      }
      case 'like': {
        const x = ev(n.e, row, group), pt = ev(n.pat, row, group);
        for (const v of [x, pt]) if (v !== null && typeof v !== 'string') fail('type');
        if (x === null || pt === null) return null;
        const match = (i, j) => { if (j === pt.length) return i === x.length; if (pt[j] === '%') { for (let k = i; k <= x.length; k++) if (match(k, j + 1)) return true; return false; } return i < x.length && (pt[j] === '_' || pt[j] === x[i]) && match(i + 1, j + 1); };
        return match(0, 0) ? 1 : 0;
      }
      case 'fn': {
        const args = n.args.map((a) => ev(a, row, group));
        if (n.name === 'COALESCE') return args.find((v) => v !== null) ?? null;
        const v = args[0]; if (v === null) return null;
        if (n.name === 'ABS') { if (typeof v !== 'number') fail('type'); return Math.abs(v); }
        if (typeof v !== 'string') fail('type');
        return n.name === 'UPPER' ? v.toUpperCase() : n.name === 'LOWER' ? v.toLowerCase() : v.length;
      }
      case 'agg': {
        if (n.star) return group.length;
        let vals = group.map((r) => ev(n.arg, r, null)).filter((v) => v !== null);
        if (n.distinct) { const seen = new Set(); vals = vals.filter((v) => { const k = keyOf(v); if (seen.has(k)) return false; seen.add(k); return true; }); }
        if (n.name === 'COUNT') return vals.length;
        if (!vals.length) return null;
        if (n.name === 'SUM' || n.name === 'AVG') { if (vals.some((v) => typeof v !== 'number')) fail('type'); const s = vals.reduce((a, b) => a + b, 0); return n.name === 'SUM' ? s : s / vals.length; }
        if (new Set(vals.map((v) => typeof v)).size > 1) fail('type');
        return vals.reduce((a, b) => (n.name === 'MIN' ? (b < a ? b : a) : (b > a ? b : a)));
      }
    }
    fail('node');
  }

  if (q.join) {
    const joined = [];
    for (const l of rows) {
      let matched = false;
      for (const r of joinTable.rows) { const row = [...l, ...r]; if (truthy(ev(q.join.on, row, null))) { joined.push(row); matched = true; } }
      if (!matched && q.join.left) joined.push([...l, ...joinTable.columns.map(() => null)]);
    }
    rows = joined;
  }
  if (q.where) rows = rows.filter((r) => truthy(ev(q.where, r, null)));
  let units; // each: { row, group }
  if (isAgg) {
    if (q.groupBy) {
      const map = new Map();
      for (const r of rows) { const k = groupIdx.map((i) => keyOf(r[i])).join('|'); if (!map.has(k)) map.set(k, []); map.get(k).push(r); }
      units = [...map.values()].map((g) => ({ row: g[0], group: g }));
    } else units = [{ row: rows[0] || [], group: rows }];
    if (q.having) units = units.filter((u) => truthy(ev(q.having, u.row, u.group)));
  } else units = rows.map((r) => ({ row: r, group: null }));
  const evaluated = units.map((u) => {
    const values = items.map((i) => ev(i.expr, u.row, u.group));
    const keys = orderTargets.map((o) => (o.pos !== undefined ? values[o.pos] : ev(o.expr, u.row, u.group)));
    return { values, keys };
  });
  if (orderTargets.length) {
    evaluated.sort((a, b) => {
      for (let i = 0; i < orderTargets.length; i++) {
        const x = a.keys[i], y = b.keys[i];
        if (x === null && y === null) continue;
        let c; if (x === null) c = -1; else if (y === null) c = 1; else { if (typeof x !== typeof y) fail('type'); c = x < y ? -1 : x > y ? 1 : 0; }
        if (c !== 0) return orderTargets[i].desc ? -c : c;
      }
      return 0;
    });
  }
  let out = evaluated.map((e) => e.values);
  if (q.distinct) { const seen = new Set(); out = out.filter((r) => { const k = r.map(keyOf).join('|'); if (seen.has(k)) return false; seen.add(k); return true; }); }
  out = out.slice(q.offset, q.limit === null ? undefined : q.offset + q.limit);
  return { columns: items.map((i, n) => i.alias || (i.plain ? i.expr.name : `col${n + 1}`)), rows: out };
}
