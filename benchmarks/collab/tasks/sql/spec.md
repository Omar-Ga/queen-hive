# query(db, sql)

Export `query` from `solution.js` (ES module, no dependencies): a tiny in-memory SQL engine.

`db` maps table names to `{ columns: [names], rows: [[values...]] }`; a value is a number, a string or `null`. `query` returns `{ columns: [names], rows: [[...]] }` or throws an `Error`.

## Grammar

Keywords are case-insensitive; identifiers (tables, columns, aliases) are case-sensitive and may not be keywords. Strings are `'...'` with `''` for a quote. Numbers are `12` or `3.5`. `TRUE` and `FALSE` are the numbers `1` and `0`; `NULL` is null.

```
SELECT [DISTINCT] item {, item}
FROM table [[AS] alias]
[ (INNER | LEFT) JOIN table [[AS] alias] ON expr ]      -- at most one join
[WHERE expr] [GROUP BY column {, column}] [HAVING expr]
[ORDER BY expr [ASC|DESC] {, expr [ASC|DESC]}]
[LIMIT n [OFFSET m]]
item := *  |  expr [[AS] alias]
```

Expressions, from lowest to highest precedence: `OR`; `AND`; `NOT`; comparisons `= <> != < <= > >=`, `x IS [NOT] NULL`, `x [NOT] IN (e, ...)`, `x [NOT] BETWEEN a AND b`, `x [NOT] LIKE pattern` (non-associative: one per level); `+ -`; `* / %`; unary `-`; primary: literal, column (`name` or `alias.name`, where `alias` is the alias or, when none was given, the table name), function call, aggregate, or `( expr )`.

## Semantics

- **Three-valued logic.** Comparisons and arithmetic with a null give null. `AND`/`OR`/`NOT` follow Kleene logic (`FALSE AND NULL` is `FALSE`, `TRUE OR NULL` is `TRUE`, `NOT NULL` is null). There is no short-circuiting: both operands are always evaluated. A condition is *true* only when it is a non-zero number; null and `0` drop the row (`WHERE`, `HAVING`, `ON`). A string used as a condition or operand of `AND`/`OR`/`NOT` throws.
- **Types.** Numbers compare numerically, strings by UTF-16 code unit; comparing a number with a string throws. `+ - * / %` need numbers (a string throws); `/` is ordinary division and `%` the JS remainder; division or remainder by zero gives null. Results of comparisons and logic are `1`, `0` or null.
- `x IN (a, b, ...)` is `TRUE` if `x` equals any item, otherwise null if `x` or any item is null, otherwise `FALSE`; `NOT IN` is its `NOT`. `BETWEEN` is `x >= a AND x <= b`. `LIKE`: both sides strings, `%` matches any run of characters, `_` exactly one, case-sensitive, no escape; a null side gives null.
- **Functions** (null in gives null; wrong argument count or type throws): `UPPER(s)`, `LOWER(s)`, `LENGTH(s)` (strings only), `ABS(n)`, and `COALESCE(a, b, ...)` (at least one argument, the first non-null).
- **Aggregates** `COUNT(*)`, `COUNT(x)`, `COUNT(DISTINCT x)`, `SUM(x)`, `AVG(x)`, `MIN(x)`, `MAX(x)` skip null values. `COUNT` of nothing is `0`; the others give null when there are no non-null values. `SUM`/`AVG` need numbers; `MIN`/`MAX` work on numbers or on strings, not a mix. Aggregates may not appear in `WHERE`, `ON` or `GROUP BY`, nor inside another aggregate.
- **Grouping.** A query is an *aggregate query* when it has `GROUP BY` or any aggregate in the select list, `HAVING` or `ORDER BY`. Without `GROUP BY` all rows form one group, even when there are none (so `SELECT COUNT(*) FROM t` over an empty table returns one row). Groups appear in order of the first row of each group; null is a group of its own. In an aggregate query every column reference outside an aggregate must be one of the `GROUP BY` columns, otherwise throw. `HAVING` in a query that is not an aggregate query (no `GROUP BY`, no aggregate anywhere) throws.
- **Joins.** Rows pair in left-table order, matches in right-table order. `LEFT JOIN` keeps a left row with no match once, with nulls for all right columns.
- **Output columns.** `*` expands to every column of the `FROM` table and then of the joined table, in order, under their column names (duplicates kept). A select item is named by its alias; otherwise by its column name if it is a plain column reference; otherwise `colN` where N is its 1-based position in the select list.
- **Order and limits.** `ORDER BY` is stable and evaluated before `DISTINCT`. An `ORDER BY` item that is a bare identifier equal to a select-item alias means that item; an integer literal `n` means the n-th select item (out of range throws); anything else is an expression over the source rows (or groups). Ascending puts nulls first, descending puts them last. `DISTINCT` then removes duplicate output rows (null equals null), keeping the first of each. Without `ORDER BY`, rows keep their natural order. `LIMIT`/`OFFSET` apply last; `OFFSET` defaults to 0.
- **Errors.** Throw for syntax errors, unknown tables or columns, ambiguous unqualified columns (the name exists in both joined tables), duplicate aliases, and every misuse named above.
