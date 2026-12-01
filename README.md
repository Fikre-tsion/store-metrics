# Store Metrics

Analytics for a Shopify **Store Order History** export (May–October 2025), built with Next.js and TypeScript.

This project provides five metrics that help a store understand sales, orders, product performance, and returns over an exact date range.

## 1. Metrics

Each metric accepts an exact start date and end date.

| Metric | Date column | What it answers |
|---|---|---|
| `returnsByProduct` | `return_date` | Which products were returned, and how much was refunded? |
| `salesByDay` | `order_date` | How much revenue was generated each day? |
| `ordersByDay` | `order_date` | How many distinct orders were placed each day? |
| `averageOrderValue` | `order_date` | What was the average revenue per order? |
| `topProductsByRevenue` | `order_date` | Which products generated the most revenue? |

For complete metric definitions and calculation details, see [metrics.md](./metrics.md).

For date presets and date-handling rules, see [date-rules.md](./date-rules.md).

## 2. Project Structure

Place the files in the root of your Next.js project, which is the folder containing `package.json`.

```text
store-metrics/
├── data/
│   └── Store Order History, May to October 2025.csv
├── lib/
│   └── metrics.ts
├── scripts/
│   └── test-metrics.ts
├── metrics.md
├── date-rules.md
├── README.md
├── package.json
└── ...
```

**Important:**

- The CSV file must be placed inside the `data/` directory.
- Its filename must match exactly, including spaces and the comma.
- If the project uses a `src/` directory, place `metrics.ts` in `src/lib/` and update the test script import from `../lib/metrics` to `../src/lib/metrics`.
- Keep `data/`, `scripts/`, `metrics.md`, `date-rules.md`, and `README.md` at the project root.

## 3. Installation and Setup

Run the following commands from the project root.

### Install dependencies

Install the TypeScript test runner:

```bash
npm install --save-dev tsx
```

### Run the tests

```bash
npx tsx scripts/test-metrics.ts
```

The test script checks the metric calculations against the provided CSV and additional test cases.

It prints `PASS` or `FAIL` for each check and exits with:

- Code `0` if all tests pass.
- Code `1` if one or more tests fail.

### Optional test shortcut

Add this command to the `scripts` section of `package.json`:

```json
"test:metrics": "tsx scripts/test-metrics.ts"
```

Then run:

```bash
npm run test:metrics
```

## 4. Test Coverage

The test script contains seven test sections.

| Section | Coverage |
|---|---|
| A | Date rules, Monday-based weeks, this/last week, this/last month, month and year boundaries, leap February, and invalid ranges |
| B | CSV parsing, row accounting, duplicate line-item checks, and order-date consistency |
| C | October 20–26, 2025: all five metrics compared against expected values and an independent reference implementation |
| D | Date boundaries, return-date filtering, multi-line orders, double-counting prevention, and split-range consistency |
| E | Empty results |
| F | Single-day date ranges |
| G | Missing and invalid values using clearly labeled synthetic test rows |

The October 20–26 golden values were independently calculated in Python from the CSV. They are used to check the TypeScript implementation.

**Note:** The golden values are specific to the supplied CSV. If the dataset changes, those expected values may need to be recalculated.

## 5. Local Verification Results

The project was tested locally using the supplied CSV.

### Metrics test results

```text
42 passed
0 failed
42 total
```

### CSV data verification

```text
Date range: 2025-10-20 to 2025-10-26

Rows read: 28
Rows kept: 28
Rows skipped: 0
Data-quality issues: 0
```

### October 20–26, 2025 results

**Returns by product**

| Product | Returned line items | Refund amount |
|---|---:|---:|
| Alpine Down Parka | 3 | 657.00 |
| Northridge Insulated Jacket | 1 | 135.15 |

**Sales by day**

| Date | Sales |
|---|---:|
| October 20 | 0.00 |
| October 21 | 159.00 |
| October 22 | 0.00 |
| October 23 | 238.50 |
| October 24 | 0.00 |
| October 25 | 72.00 |
| October 26 | 74.00 |

**Orders by day**

| Date | Distinct orders |
|---|---:|
| October 20 | 0 |
| October 21 | 1 |
| October 22 | 0 |
| October 23 | 1 |
| October 24 | 0 |
| October 25 | 1 |
| October 26 | 1 |

**Average order value**

```text
Total sales:          543.50
Distinct orders:      4
Average order value:  135.88
```

**Top products by revenue**

| Product | Revenue | Units sold |
|---|---:|---:|
| Alpine Down Parka | 197.10 | 1 |
| Northridge Insulated Jacket | 159.00 | 1 |
| Utility Chino | 74.00 | 1 |
| Wool Beanie | 72.00 | 3 |
| Leather Gloves | 41.40 | 1 |

### Production build verification

The Next.js production build was also run successfully:

```bash
npm run build
```

Result:

```text
Compiled successfully
TypeScript checks completed
Static page generation completed
Production build successful
```

The build confirms that the current Next.js project compiles successfully. The example API route in this README is provided as an integration example and has not been independently tested inside the application.

## 6. Using the Metrics in the Application

The main implementation is located in:

```text
lib/metrics.ts
```

The metric functions are designed to work with the loaded order-line data and an exact date range.

Example:

```typescript
import {
  loadOrderLines,
  resolveRange,
  returnsByProduct,
  salesByDay,
  ordersByDay,
  averageOrderValue,
  topProductsByRevenue,
} from "@/lib/metrics";

const { lines, issues } = await loadOrderLines();

const range = {
  start: "2025-10-20",
  end: "2025-10-26",
};

// Returns are filtered using return_date.
const returns = returnsByProduct(lines, range);

// Sales are grouped by order_date.
const sales = salesByDay(lines, range);

// Counts distinct orders per day.
const orders = ordersByDay(lines, range);

// Calculates revenue divided by distinct orders.
const average = averageOrderValue(lines, range);

// Returns the top five products by revenue.
const topProducts = topProductsByRevenue(lines, range, 5);
```

To calculate all five metrics together:

```typescript
const metrics = computeStoreMetrics(lines, range);
```

The implementation also supports date presets:

```typescript
resolveRange("thisWeek");
resolveRange("lastWeek");
resolveRange("thisMonth");
resolveRange("lastMonth");
```

See [date-rules.md](./date-rules.md) for the full definitions and timezone considerations.

**Important:** `loadOrderLines()` reads from the file system. It must only be called in server-side code, such as scripts, server components, or route handlers. Do not call it inside a `"use client"` component.

## 7. Example Next.js API Route

The following is an example of how the metrics can be exposed through a Next.js App Router API endpoint.

Create:

```text
app/api/metrics/route.ts
```

Or, if using a `src/` directory:

```text
src/app/api/metrics/route.ts
```

Example implementation:

```typescript
import { NextRequest, NextResponse } from "next/server";

import {
  computeStoreMetrics,
  loadOrderLines,
  resolveRange,
  type RangePreset,
} from "@/lib/metrics";

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const preset = params.get("preset") as RangePreset | null;

  try {
    const range = preset
      ? resolveRange(preset)
      : {
          start: params.get("start") ?? "",
          end: params.get("end") ?? "",
        };

    const { lines } = await loadOrderLines();

    return NextResponse.json(
      computeStoreMetrics(lines, range)
    );
  } catch (error) {
    return NextResponse.json(
      {
        error:
          error instanceof Error
            ? error.message
            : "Unknown error",
      },
      { status: 400 }
    );
  }
}
```

Example requests:

```text
/api/metrics?start=2025-10-20&end=2025-10-26
```

```text
/api/metrics?preset=lastWeek
```

**Deployment consideration:** The CSV must be included in the deployed server environment. If the hosting platform does not include the `data/` directory, `loadOrderLines()` will not find the file at `process.cwd()`.

This route is an example integration and has not been independently tested as an application endpoint.

## 8. Data Quality and Handling

The `loadOrderLines()` function returns:

```typescript
{
  lines,
  issues,
  rawRowCount,
  skippedRowCount
}
```

The implementation handles problematic data rows through documented repair or skip decisions.

Examples include:

- Missing or invalid values.
- CSV parsing problems.
- Duplicate line-item identifiers.
- Missing required fields.
- Invalid dates and numeric values.

A missing required CSV column causes an error because the file does not match the expected export structure.

For the complete list of data-handling decisions, see [metrics.md](./metrics.md).

## 9. Assumptions and Business Decisions

The implementation follows these assumptions based on the supplied dataset:

1. **One row represents one line item.** Order counts therefore use distinct `order_id` values to avoid counting multi-line orders more than once.
2. **Returns use `return_date`.** A product returned during the selected period is included even if its original order was placed earlier.
3. **Sales use `order_date`.** Sales are grouped by the date the order was placed.
4. **Revenue uses `line_total`.** This value is already net of discounts.
5. **Tax and shipping are excluded.** The supplied CSV does not contain separate tax or shipping columns.
6. **Currency is not specified.** The CSV has no currency column, so monetary values are presented as plain numbers.
7. **Sales are gross of refunds.** Returns are reported separately rather than deducted from sales.
8. **Unfulfilled orders count as sales.** Fulfillment status does not exclude an order from the sales calculations.
9. **Returned quantity is not separately available.** A returned line is treated as one returned line item; the dataset does not provide enough information to establish a separately returned quantity.

These decisions are documented so they can be reviewed and changed if the business requirements or source data change.

## 10. AI Assistance and Development Decisions

**AI tool used:** Claude.ai (free version).

AI assistance was used to help generate and review the TypeScript metric implementation, test cases, and project documentation.

**Prompt excerpt (summary):**

> Generate five accurate Store Metrics functions using the supplied Shopify order-history CSV. Support exact start and end dates, apply the correct date column for each metric, prevent duplicate order counting, handle CSV data-quality issues, and test the results against October 20–26, 2025.

**Important implementation decisions:**

- Kept distinct `order_id` counting to prevent multi-line orders from being counted multiple times.
- Used `return_date` for returns instead of `order_date`.
- Kept the supplied dataset's sales and refund calculations separate.
- Included date-boundary, empty-data, and invalid-value tests.
- Did not claim that the example API route was tested or deployed.

## 11. Project Status

| Item | Status |
|---|---|
| Five metric functions | Implemented |
| Exact date-range support | Implemented |
| CSV loading and data handling | Implemented |
| Automated test script | Implemented |
| Metric tests | 42 passed, 0 failed |
| Next.js production build | Successful |
| API route example | Documented, not independently tested |
| Deployment | Not yet verified |

---

**Store Metrics — Shopify Order History Analytics**

Built with Next.js, TypeScript, and CSV-based order data.