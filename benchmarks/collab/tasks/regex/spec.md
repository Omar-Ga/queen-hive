# exec(pattern, text)

Export `exec` from `solution.js` (ES module, no dependencies). It is a small backtracking regular-expression engine that you write yourself.

**Do not use any native regular expressions**: `solution.js` must not contain the text `RegExp`, `.match(`, `.matchAll(`, `.search(`, `.test(`, `.exec(`, or a regex literal. (Scoring rejects such a file outright.) Plain string methods such as `indexOf`, `slice` and `charCodeAt` are fine.

`exec(pattern, text)` returns the **leftmost** match of `pattern` in `text` as `{ index, groups }`, where `index` is where the match starts and `groups` is an array: `groups[0]` is the whole match and `groups[n]` is capture group n, or `null` if that group did not take part in the match. It returns `null` when nothing matches. An invalid pattern makes it throw a `SyntaxError`.

The semantics are exactly those of ECMAScript regular expressions with no flags (so: backtracking, the first alternative that leads to an overall match wins, greedy quantifiers try more first, lazy ones fewer first), restricted to this syntax:

- literal characters; `.` (any character except `\n`, `\r`, ` `, ` `)
- classes `[abc]`, `[a-z]`, `[^...]` (a `-` first or last is literal; escapes allowed inside; `\b` inside a class is backspace)
- escapes `\d \D \w \W \s \S` (ASCII: `\d` = 0-9, `\w` = A-Za-z0-9_, `\s` = space, `\t`, `\n`, `\r`, `\f`, `\v`), `\b \B` (word boundary), `\n \t \r`, and a backslash before any of `\ ^ $ . * + ? ( ) [ ] { } | /` for the literal character
- anchors `^` and `$` (start / end of the whole text only)
- groups: capturing `( )`, non-capturing `(?: )`, lookahead `(?= )` and negative lookahead `(?! )`
- alternation `|` (an empty alternative is allowed)
- quantifiers `*  +  ?  {n}  {n,}  {n,m}` on any atom or group (not on an anchor, lookahead, or another quantifier), each optionally followed by `?` for lazy
- backreferences `\1`..`\9` to an already-closed or still-open group; a backreference to a group that did not participate matches the empty string. Numbers refer to capturing groups by the order of their `(`.

Quantifier loops follow ECMAScript: captures set inside a quantified group are reset at the start of each iteration, and an iteration (beyond the required minimum) that matches the empty string is rejected, which stops `(a*)*`-style patterns from looping forever.

`{` that does not form a valid quantifier, an unmatched `)`, an unclosed `(` or `[`, a quantifier with nothing to repeat (`*a`, `a**`), `{n,m}` with `n > m`, a range like `[z-a]`, and a trailing lone `\` are all `SyntaxError`s. Text and pattern are ordinary JS strings; compare by UTF-16 code unit.
