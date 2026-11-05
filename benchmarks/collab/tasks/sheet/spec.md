# evaluate(cells)

Export `evaluate` from `solution.js` (ES module, no dependencies). It computes a tiny spreadsheet.

`cells` is an object mapping refs (`"A1"`: column `A`-`Z`, row `1`-`99`) to strings. Return an object with the same keys mapped to each cell's value: a number, a string, or one of the error strings `#DIV/0!`, `#VALUE!`, `#REF!`, `#NAME?`, `#CYCLE!`, `#SYNTAX!`. Never throw.

## Cell contents

- Starts with `=`: a formula.
- Otherwise, if the trimmed text is non-empty and `Number(text.trim())` is finite: that number.
- Otherwise the text itself (an empty string is an *empty cell*; its value is `""`).
- A ref to a cell that is missing from `cells`, or empty, is *empty*.

## Formula language (whitespace between tokens is ignored)

From lowest to highest precedence:

1. comparison `=  <>  <  <=  >  >=` (left-associative; result is the number `1` or `0`)
2. `&` text concatenation
3. `+  -`
4. `*  /`
5. `^` (right-associative: `2^3^2` is `2^(3^2)`)
6. unary `-` — binds tighter than `^`, so `-2^2` is `4` and `2^-2` is `0.25`
7. atoms: number literal (`12`, `3.5`; no leading `.`, no exponent), string literal `"text"` (`""` inside means a quote), cell ref `A1`, range `A1:B3`, function call `NAME(arg, ...)`, parentheses.

Any text that does not parse (unbalanced parentheses, trailing junk, an empty formula `=`, a malformed literal) is `#SYNTAX!` for that cell — this takes precedence over any evaluation error in it.

## Evaluation

- **Arithmetic** (`+ - * / ^`, unary `-`): empty counts as `0`; text gives `#VALUE!`. `x / 0` gives `#DIV/0!`; a non-finite result (e.g. `(-8)^0.5`) gives `#VALUE!`.
- **`&`**: operands become text (numbers by JS `String(n)`, empty by `""`).
- **Comparison**: two numbers compare numerically; two texts by code-unit order, case-sensitive; empty compares as `0` against a number and as `""` against text; a number against a text gives `#VALUE!`.
- **Errors propagate**: the result is the error of the leftmost operand (arguments left to right) that has one. A range used as a plain operand (outside a function argument) gives `#VALUE!`.
- **Refs**: a ref whose row is not 1-99 (or has a leading zero), or whose column is not a single capital letter, gives `#REF!`. An identifier not followed by `(` that is not shaped like a ref gives `#NAME?`. Function names are uppercase; an unknown function (or lowercase name) gives `#NAME?`. These errors occur only when that part of the formula is actually evaluated.
- **Functions**
  - `SUM`, `MIN`, `MAX`, `AVG`: arguments may be scalars or ranges. Text and empty cells inside a range, or in a plain cell-ref argument, are skipped; a literal or computed text argument gives `#VALUE!`. Numbers are combined in the order met (arguments left to right, ranges row by row; the corners of a range may be given in any order). Errors inside ranges propagate in that same order. `SUM` of nothing is `0`; `MIN`/`MAX` of nothing is `0`; `AVG` of nothing is `#DIV/0!` (`AVG` = sum / count).
  - `IF(c, a, b)`: evaluate `c` first (a number is true when non-zero, empty is false, text gives `#VALUE!`, an error propagates), then evaluate **only** the chosen branch.
  - `ABS(x)`: one scalar number (empty is `0`).
  - `ROUND(x, n)`: `n` an integer from -10 to 10, else `#VALUE!`. Rounds half away from zero on the decimal value *as written*, so `ROUND(2.675, 2)` is `2.68` and `ROUND(-1.5, 0)` is `-2`; negative `n` rounds left of the point (`ROUND(1250, -2)` is `1300`).
  - Wrong argument counts or range arguments to `IF`/`ABS`/`ROUND` give `#VALUE!`. These shape checks come first: nothing in the call is evaluated when one fails.
  - A formula that yields the empty string `""` is *text*, not an empty cell (so `=""+1` is `#VALUE!` and `IF("",1,2)` is `#VALUE!`); only a missing or empty-content cell is empty.
- **Cycles**: evaluating a cell that is already being evaluated gives that reference `#CYCLE!`, which then propagates like any error. Cells that need not be evaluated (the unchosen `IF` branch) never cause a cycle.
