# nextRun(expr, after)

Export `nextRun` from `solution.js` (ES module, no dependencies). All times are UTC.

`nextRun(expr, after)` takes a 5-field cron expression and an ISO-8601 timestamp string and returns the first matching minute **strictly after** `after`, as `Date#toISOString()` text (seconds and milliseconds are `00`/`000`). `after` may carry seconds/milliseconds: `12:00:30` is already past the `12:00` minute, so the next match is later. If nothing matches within 2922 days after `after`, return `null`.

## Fields

Leading and trailing spaces are ignored. Fields are separated by one or more spaces, in this order, with these ranges:
`minute 0-59`, `hour 0-23`, `day-of-month 1-31`, `month 1-12`, `day-of-week 0-7`.

Each field is a comma-separated list (no empty items). An item is:

- `*` — every value in the field's range (for day-of-week the range is 0-6);
- `n` — a single value;
- `a-b` — an inclusive range, `a <= b` (no wrap-around);
- any of the above with `/s` — a step `s >= 1`: `*/s` takes every s-th value from the range start; `a-b/s` takes every s-th from `a`; `n/s` means `n-max/s` where `max` is the top of the field's range (6 for day-of-week).

Extra items:

- day-of-month accepts `L`: the last day of that month (usable in a list, no step, not in a range).
- day-of-week accepts `n#k` (the k-th weekday `n` of the month, `k` 1-5, e.g. `fri#2` or `5#2`) and `nL` (the last weekday `n` of the month, e.g. `5L`, `friL`). Neither takes a step or sits in a range. `n` may be a number (0-7) or name.

A whole expression may instead be a macro, case-insensitive: `@yearly`/`@annually` = `0 0 1 1 *`, `@monthly` = `0 0 1 * *`, `@weekly` = `0 0 * * 0`, `@daily`/`@midnight` = `0 0 * * *`, `@hourly` = `0 * * * *`. Any other `@...` text throws.

Names: months accept `jan`..`dec`, day-of-week accepts `sun`..`sat`, case-insensitive, usable anywhere a number is (including inside ranges). Names are not allowed in other fields. In day-of-week, both `0` and `7` mean Sunday (so `fri-sun` is not valid because `sun` is 0, but `5-7` is, and means Fri, Sat, Sun).

Anything else — wrong field count, out-of-range value, `a > b`, step 0, empty item, unknown name — makes `nextRun` throw an `Error`.

## Matching a day

A minute matches when its minute, hour and month are in the sets **and** the day passes the day rule:

- If both day-of-month and day-of-week fields are *restricted* (their text does not start with `*`), the day passes when **either** field matches.
- Otherwise the day passes when **both** fields match (a field starting with `*`, such as `*` or `*/2`, still applies its own step).

Days of the month that do not exist (e.g. 31 in April, 29 Feb in a common year) never match.
