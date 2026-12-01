# Date Rules

Implementation: `resolveRange()`, `assertRange()` and helpers in `lib/metrics.ts`.
Every rule below is covered by section A of `scripts/test-metrics.ts`.

## 1. Format and inclusivity

- Dates are calendar dates written `YYYY-MM-DD`, for example `2025-10-20`.
- A range is `{ start, end }`, and **both ends are included**. `2025-10-20` to `2025-10-26` is seven whole days.
- Dates are plain strings that sort correctly (`"2025-10-09" < "2025-10-10"`). No JavaScript `Date` is used for comparing, so the server's timezone and daylight-saving changes cannot move a row to a different day.
- The CSV dates have no time of day and no timezone. A date in the CSV is taken exactly as written.
- Only strict `YYYY-MM-DD` is accepted. `10/20/2025`, `2025-10-20 14:03` and impossible dates such as `2025-02-30` are rejected.

## 2. Which date column each metric uses

| Metric | Filters on |
|---|---|
| `returnsByProduct` | **`return_date`** |
| `salesByDay` | `order_date` |
| `ordersByDay` | `order_date` |
| `averageOrderValue` | `order_date` |
| `topProductsByRevenue` | `order_date` |

Returns are never filtered by `order_date`. In this dataset the difference matters:

- Order #2402 was placed **Oct 2** and returned **Oct 21**. It belongs in a returns window containing Oct 21, and not in one containing only Oct 2.
- Order #3102 was placed **Oct 26** (inside Oct 20–26) but returned **Oct 27** (outside it). It counts as an Oct 26 sale and is **not** in Oct 20–26 returns.

## 3. Weeks

- A week **starts on Monday** and ends on Sunday.
- **Last week** = the previous Monday through the previous Sunday (always 7 days).
- **This week** = this week's Monday through **today** (1 to 7 days).

If today is Monday, "this week" is that single day. If today is Sunday, "this week" is the full Monday–Sunday week.

## 4. Months

- **This month** = the 1st of the current month through **today**.
- **Last month** = the 1st through the last day of the previous calendar month, always complete. This handles 28/29/30/31-day months, leap years and January (which goes back to December of the previous year).

## 5. Worked examples

These are the exact cases the test script checks.

| Today | Preset | start | end |
|---|---|---|---|
| Wed 2025-10-29 | thisWeek | 2025-10-27 | 2025-10-29 |
| Wed 2025-10-29 | lastWeek | 2025-10-20 | 2025-10-26 |
| Mon 2025-10-27 | thisWeek | 2025-10-27 | 2025-10-27 |
| Mon 2025-10-27 | lastWeek | 2025-10-20 | 2025-10-26 |
| Sun 2025-10-26 | thisWeek | 2025-10-20 | 2025-10-26 |
| Sun 2025-10-26 | lastWeek | 2025-10-13 | 2025-10-19 |
| Wed 2025-11-05 | lastWeek | 2025-10-27 | 2025-11-02 |
| Thu 2026-01-01 | thisWeek | 2025-12-29 | 2026-01-01 |
| Thu 2026-01-01 | lastWeek | 2025-12-22 | 2025-12-28 |
| Wed 2025-10-29 | thisMonth | 2025-10-01 | 2025-10-29 |
| Wed 2025-10-29 | lastMonth | 2025-09-01 | 2025-09-30 |
| 2026-01-10 | lastMonth | 2025-12-01 | 2025-12-31 |
| 2024-03-05 | lastMonth | 2024-02-01 | 2024-02-29 |
| 2025-03-15 | lastMonth | 2025-02-01 | 2025-02-28 |

2025-10-20 is a Monday and 2025-10-26 is a Sunday, so **October 20–26, 2025 is a complete Monday–Sunday week** and is exactly "last week" for any "today" from Monday Oct 27 through Sunday Nov 2.

## 6. What "today" means

`resolveRange(preset, today)` takes `today` as a `YYYY-MM-DD` string.

- Pass it explicitly when you need repeatable results (tests, reports for a specific day).
- If you leave it out, the code uses the current date in the **runtime's local timezone**.
- A server (for example a hosted Next.js deployment) usually runs in UTC, which can be a different calendar day from your store's local day. To use the store's timezone, pass `todayInTimeZone("Your/Timezone")` (an IANA name such as `America/New_York`).

```ts
resolveRange("lastWeek");                                       // runtime's local date
resolveRange("lastWeek", todayInTimeZone("America/New_York"));  // store's local date
resolveRange("lastWeek", "2025-10-29");                         // fixed, repeatable
```

## 7. Exact dates

Presets are optional. Every metric accepts any exact range directly:

```ts
salesByDay(lines, { start: "2025-10-20", end: "2025-10-26" });
```

## 8. Validation

Every metric validates its range first and throws a `RangeError` with a readable message when:

- `start` or `end` is missing, malformed or not a real calendar date;
- `start` is after `end`;
- the range is longer than 3,660 days (a guard against accidental huge requests).

## 9. Days with no data

`salesByDay` and `ordersByDay` return **one entry per day in the range**. A day with no orders has `0`. A range with no orders at all returns zeros, not an empty array, so charts always have a full x-axis. `averageOrderValue` returns `null` when there are no orders, and `returnsByProduct` and `topProductsByRevenue` return `[]`.
