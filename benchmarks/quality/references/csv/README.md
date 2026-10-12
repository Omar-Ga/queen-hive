# Task B: Deterministic CSV sales report

Implement `node report.js <input-path|-> [--from YYYY-MM-DD] [--to YYYY-MM-DD]`. `-` reads UTF-8 CSV from stdin; filters are inclusive. Output JSON has `{totalCents, paidCount, customers:[{name,totalCents,paidCount}]}`.

## Requirements

- **B01** Accept one input path or `-`, with optional inclusive `--from` and `--to` dates.
- **B02** Required headers are `date,customer,amount,status`; accept reordered headers, ignore extra columns, reject missing or duplicate required headers.
- **B03** Support LF/CRLF, leading UTF-8 BOM, quoted commas, escaped quotes, embedded newlines, and ignore completely empty records.
- **B04** Trim customer names and reject names that become empty.
- **B05** Dates are real calendar dates; reject impossible dates and reversed filter ranges.
- **B06** Amounts are nonnegative decimals with exactly two fractional digits; use integer cents and reject signs, exponent notation, malformed amounts, and unsafe integer totals.
- **B07** Status is `paid` or `void`. Validate every record before filtering; malformed excluded or void records still fail.
- **B08** Include only paid records inside selected dates.
- **B09** Emit `totalCents`, `paidCount`, and customer entries with `name`, `totalCents`, `paidCount`.
- **B10** Sort customers by descending total, then ascending case-sensitive name by deterministic code-point ordering.
- **B11** A valid header with no data records emits zero totals and an empty array; a blank file is invalid because it has no header.
- **B12** Success writes only compact JSON and one newline to stdout, exits zero.
- **B13** Failure writes one diagnostic to stderr, leaves stdout empty, exits nonzero; record errors identify the logical CSV record; usage errors exit 2 and input errors exit 1.
- **B14** File and stdin inputs are identical; never modify input.
- **B15** Add representative tests and usage documentation. No dependencies.

Run `npm test`.

A header-only CSV is a valid empty report. Output is compact JSON.
