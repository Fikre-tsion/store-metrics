# Metric Definitions

Source file: `data/Store Order History, May to October 2025.csv`
Implementation: `lib/metrics.ts`
Date handling: see `date-rules.md`

Every metric takes the same two inputs:

```ts
metric(lines: OrderLine[], range: { start: "YYYY-MM-DD"; end: "YYYY-MM-DD" })
```

`start` and `end` are both **inclusive**. `lines` comes from `loadOrderLines()` or `parseOrderLines()`.

---

## About the data

These facts come from reading the real CSV, not from assumptions.

- **One row per line item.** An order with two products appears on two rows with the same `order_id`. The file has 28 rows covering 20 distinct orders. Anything called an "order" in this project is a count of **distinct `order_id`**, never a row count.
- **`line_total` is net of discount.** On every row, `line_total = quantity × unit_price − discount_amount`. There are no tax or shipping columns, so "sales" here means merchandise revenue after line-item discounts, before tax and shipping.
- **No currency column.** Amounts are plain numbers with two decimals and no currency symbol. Add the symbol in your UI.
- **Dates are calendar dates** (`YYYY-MM-DD`), with no time of day and no timezone.
- **`returned`** is `true`/`false`. When it is `true`, `return_date`, `return_reason` and `refund_amount` are filled in. When it is `false`, all three are empty.
- **`fulfillment_status`** takes the values `fulfilled`, `partially_fulfilled` and `unfulfilled`. There is no cancelled status.
- A refund can be smaller than the line total (for example, order #2214 has a `refund_amount` of 128.79 on a `line_total` of 143.10), so refunds are always read from `refund_amount`, never calculated from `line_total`.

Columns used by the code: `order_id`, `line_item_id`, `order_date`, `product_id`, `product_title`, `quantity`, `line_total`, `returned`, `return_date`, `refund_amount`.

---

## 1. `returnsByProduct`

**Question answered:** Which products were returned during this period, and how much was refunded?

| | |
|---|---|
| Date column | **`return_date`** (never `order_date`) |
| Rows included | `returned = true` and `return_date` between `start` and `end` |
| Grouped by | `product_id` |
| Sort | `returnedLineItems` desc, `refundAmount` desc, `productId` asc |
| Empty result | `[]` |

Output rows:

| Field | Meaning |
|---|---|
| `productId`, `productTitle` | Product identity (title from the first row seen) |
| `returnedLineItems` | Number of returned rows |
| `unitsOnReturnedLines` | Sum of `quantity` on those rows |
| `refundAmount` | Sum of `refund_amount` |

Notes:

- The CSV has no "quantity returned" column, so a returned row is treated as a return of its whole line. That is why the field is named `unitsOnReturnedLines` and not `unitsReturned`.
- The order can be from any earlier date. An order placed on Oct 2 and returned on Oct 21 appears in a window that contains Oct 21 and not in a window that only contains Oct 2.
- A return does **not** change `salesByDay`, `ordersByDay`, `averageOrderValue` or `topProductsByRevenue`. Those stay on the order's `order_date`.

## 2. `salesByDay`

**Question answered:** How much merchandise revenue came in each day?

| | |
|---|---|
| Date column | `order_date` |
| Formula | Sum of `line_total` per day |
| Output | `{ date, sales }[]`, **one entry for every day in the range** |
| Empty days | `sales: 0` (so charts have no gaps) |

Refunds are **not** subtracted. This is a gross-sales figure by order date; refunds are reported separately by `returnsByProduct` on their own `return_date`. Unfulfilled and partially fulfilled orders are included, because the sale happened when the order was placed.

## 3. `ordersByDay`

**Question answered:** How many orders were placed each day?

| | |
|---|---|
| Date column | `order_date` |
| Formula | Count of **distinct `order_id`** per day |
| Output | `{ date, orders }[]`, one entry for every day in the range |
| Empty days | `orders: 0` |

An order with three line items counts as **1**.

## 4. `averageOrderValue`

**Question answered:** What does the typical order bring in?

| | |
|---|---|
| Date column | `order_date` |
| Formula | (sum of `line_total`) ÷ (distinct `order_id`) |
| Rounding | Nearest cent; a half cent rounds up |
| Output | `{ start, end, totalSales, orderCount, averageOrderValue }` |
| No orders | `averageOrderValue: null`, `totalSales: 0`, `orderCount: 0` (never `NaN`, never a fake `0`) |

Because the divisor is distinct orders, a two-line order is one order, not two.

## 5. `topProductsByRevenue`

**Question answered:** Which products earned the most?

| | |
|---|---|
| Date column | `order_date` |
| Formula | Sum of `line_total` per `product_id` |
| Sort | Revenue desc; ties by `productId` asc |
| Limit | Optional third argument, default 10, must be a whole number ≥ 1 |
| Empty result | `[]` |

Output rows: `rank`, `productId`, `productTitle`, `revenue`, `unitsSold`, `orderCount` (distinct orders containing the product).

Revenue is gross of refunds, consistent with `salesByDay`.

---

## How double-counting is prevented

| Risk | Protection |
|---|---|
| Multi-line orders counted once per row | Orders are counted with a `Set` of `order_id` |
| The same row appearing twice in the file | Duplicate `line_item_id` values are dropped at parse time and reported |
| One order carrying two different `order_date` values | All its lines are moved to the earliest date and the problem is reported |
| A day belonging to two adjacent ranges | Ranges are inclusive of whole days and compared as `YYYY-MM-DD` strings; the tests check that splitting a range never changes totals |
| Returns counted on the order date as well as the return date | Returns use only `return_date`; sales use only `order_date` |

## What happens with missing or bad values

Bad rows never crash the metrics. Each one is either repaired in a defined way or skipped, and `parseOrderLines()` returns every decision in `issues`.

| Situation | Behavior |
|---|---|
| Missing/duplicate `line_item_id`, missing `order_id`, missing `product_id` | Row skipped |
| `order_date` missing or not a real date | Row skipped |
| `quantity` or `line_total` missing or not numeric | Row skipped |
| Row has the wrong number of fields | Row skipped |
| `returned` is `true` but `return_date` is empty or invalid | Row kept for sales; **not** counted as a return |
| `returned` is `false` but `return_date` is filled | Flag wins; not counted as a return |
| `returned` is not `true`/`false` | Treated as not returned |
| Return has no valid `refund_amount` | Counted as a return with refund `0` |
| `return_date` earlier than `order_date` | Still counted; logged |

For the CSV in this project, parsing reports **0 issues** and keeps all 28 rows.

## Decisions you may want to change

These are choices I made where the CSV does not settle the question. Each is one place in `lib/metrics.ts`.

1. **Sales are gross of refunds.** If your assignment defines "sales" as net of returns, subtract refunds in `salesByDay`, `averageOrderValue` and `topProductsByRevenue`, and decide whether to subtract on `order_date` or `return_date`.
2. **Unfulfilled orders count as sales.**
3. **Returned units = the whole line's quantity**, because no returned-quantity column exists.
4. **Money output has no currency**, because the CSV has none.
