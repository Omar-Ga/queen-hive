// The oracle is the platform's own ECMAScript engine (this is the thing candidates must reimplement).
export function exec(pattern, text) {
  const re = new RegExp(pattern);
  const m = re.exec(text);
  return m ? { index: m.index, groups: Array.from(m, (g) => (g === undefined ? null : g)) } : null;
}
