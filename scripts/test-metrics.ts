/**
 * scripts/test-metrics.ts
 *
 * Run from the PROJECT ROOT:   npx tsx scripts/test-metrics.ts
 *
 * No test framework needed. Every number printed at the end is computed at run
 * time from your CSV; nothing is pre-written output.
 *
 * Three kinds of checks:
 *  1. GOLDEN values for 2025-10-20 .. 2025-10-26. These were computed by hand
 *     from the CSV with a separate Python script (not with this TypeScript code),
 *     so they are an independent cross-check.
 *  2. A REFERENCE implementation below (plain loops over the raw CSV records)
 *     that must agree with lib/metrics.ts, plus structural invariants such as
 *     "splitting a range in pieces never changes the totals".
 *  3. SYNTHETIC fixtures (clearly labeled) that exercise missing/bad values.
 *     They use made-up rows only to test code paths; they say nothing about
 *     your store's data.
 *
 * The golden values assume the CSV in data/ is the one these tests were written
 * against. If you replace the CSV, the golden tests (section C and D) are
 * expected to fail until you recompute them; sections A, B, E, F, G stay valid.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  DEFAULT_CSV_PATH,
  averageOrderValue,
  computeStoreMetrics,
  listDays,
  loadOrderLines,
  ordersByDay,
  parseCsv,
  parseOrderLines,
  resolveRange,
  returnsByProduct,
  salesByDay,
  topProductsByRevenue,
  type DateRange,
  type OrderLine,
} from "../lib/metrics";

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------

type Case = { section: string; name: string; fn: () => void };
const cases: Case[] = [];
let currentSection = "";
const section = (name: string) => {
  currentSection = name;
};
const test = (name: string, fn: () => void) => {
  cases.push({ section: currentSection, name, fn });
};

const WINDOW: DateRange = { start: "2025-10-20", end: "2025-10-26" }; // Mon..Sun

const cents = (n: number) => Math.round(n * 100);
const sumCents = (values: number[]) => values.reduce((acc, v) => acc + cents(v), 0);

// ---------------------------------------------------------------------------
// Reference implementation (independent of lib/metrics.ts parsing + metrics)
// ---------------------------------------------------------------------------

function referenceMetrics(csvText: string, range: DateRange) {
  const records = parseCsv(csvText);
  const header = records[0] as string[];
  const col = (name: string) => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`reference: column ${name} not found`);
    return i;
  };
  const rows = records.slice(1).map((r) => ({
    orderId: r[col("order_id")] as string,
    orderDate: r[col("order_date")] as string,
    productId: r[col("product_id")] as string,
    title: r[col("product_title")] as string,
    qty: Number(r[col("quantity")]),
    total: cents(Number(r[col("line_total")])),
    returned: r[col("returned")] === "true",
    returnDate: r[col("return_date")] as string,
    refund: r[col("refund_amount")] === "" ? 0 : cents(Number(r[col("refund_amount")])),
  }));

  const inOrderWindow = rows.filter((r) => r.orderDate >= range.start && r.orderDate <= range.end);
  const inReturnWindow = rows.filter(
    (r) => r.returned && r.returnDate >= range.start && r.returnDate <= range.end,
  );

  const sales: Record<string, number> = {};
  const orders: Record<string, Set<string>> = {};
  for (const d of listDays(range)) {
    sales[d] = 0;
    orders[d] = new Set();
  }
  for (const r of inOrderWindow) {
    sales[r.orderDate] = (sales[r.orderDate] as number) + r.total;
    (orders[r.orderDate] as Set<string>).add(r.orderId);
  }

  const distinctOrders = new Set(inOrderWindow.map((r) => r.orderId));
  const totalCents = inOrderWindow.reduce((a, r) => a + r.total, 0);

  const prod: Record<string, { title: string; cents: number; units: number }> = {};
  for (const r of inOrderWindow) {
    prod[r.productId] ??= { title: r.title, cents: 0, units: 0 };
    (prod[r.productId] as { cents: number }).cents += r.total;
    (prod[r.productId] as { units: number }).units += r.qty;
  }

  const ret: Record<string, { title: string; items: number; units: number; refund: number }> = {};
  for (const r of inReturnWindow) {
    ret[r.productId] ??= { title: r.title, items: 0, units: 0, refund: 0 };
    const e = ret[r.productId] as { items: number; units: number; refund: number };
    e.items += 1;
    e.units += r.qty;
    e.refund += r.refund;
  }

  return {
    salesCentsByDay: sales,
    orderCountByDay: Object.fromEntries(Object.entries(orders).map(([d, s]) => [d, s.size])),
    totalCents,
    orderCount: distinctOrders.size,
    productCents: prod,
    returns: ret,
  };
}

// ---------------------------------------------------------------------------
// Synthetic fixture helpers (section G only)
// ---------------------------------------------------------------------------

const REAL_HEADER =
  "order_id,line_item_id,order_date,customer_id,is_repeat_customer,product_id,product_title," +
  "product_category,variant,quantity,unit_price,discount_amount,line_total,sales_channel," +
  "fulfillment_status,returned,return_date,return_reason,refund_amount";

function fixtureRow(o: {
  orderId: string;
  lineItemId: string;
  orderDate: string;
  lineTotal: string;
  returned?: string;
  returnDate?: string;
  refund?: string;
}): string {
  return [
    o.orderId,
    o.lineItemId,
    o.orderDate,
    "C-0",
    "false",
    "P-T1",
    "Test Tee",
    "Tops",
    "M",
    "1",
    "10.00",
    "0.00",
    o.lineTotal,
    "Online Store",
    "fulfilled",
    o.returned ?? "false",
    o.returnDate ?? "",
    "",
    o.refund ?? "",
  ].join(",");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const csvText = readFileSync(path.join(process.cwd(), DEFAULT_CSV_PATH), "utf8");
  const parsed = await loadOrderLines();
  const { lines } = parsed;

  // ===== A. Date rules (fixed "today", so results never depend on the real clock)
  section("A. Date rules");

  test("this week = Monday through today (Wed 2025-10-29)", () => {
    assert.deepEqual(resolveRange("thisWeek", "2025-10-29"), { start: "2025-10-27", end: "2025-10-29" });
  });
  test("this week on a Monday is just that day", () => {
    assert.deepEqual(resolveRange("thisWeek", "2025-10-27"), { start: "2025-10-27", end: "2025-10-27" });
  });
  test("this week on a Sunday reaches back to the Monday 6 days earlier", () => {
    assert.deepEqual(resolveRange("thisWeek", "2025-10-26"), { start: "2025-10-20", end: "2025-10-26" });
  });
  test("last week = previous Monday through Sunday (today Wed 2025-10-29)", () => {
    assert.deepEqual(resolveRange("lastWeek", "2025-10-29"), { start: "2025-10-20", end: "2025-10-26" });
  });
  test("last week when today is Monday 2025-10-27", () => {
    assert.deepEqual(resolveRange("lastWeek", "2025-10-27"), { start: "2025-10-20", end: "2025-10-26" });
  });
  test("last week when today is Sunday 2025-10-26", () => {
    assert.deepEqual(resolveRange("lastWeek", "2025-10-26"), { start: "2025-10-13", end: "2025-10-19" });
  });
  test("last week can cross a month boundary (today 2025-11-05)", () => {
    assert.deepEqual(resolveRange("lastWeek", "2025-11-05"), { start: "2025-10-27", end: "2025-11-02" });
  });
  test("weeks cross a year boundary (today Thu 2026-01-01)", () => {
    assert.deepEqual(resolveRange("thisWeek", "2026-01-01"), { start: "2025-12-29", end: "2026-01-01" });
    assert.deepEqual(resolveRange("lastWeek", "2026-01-01"), { start: "2025-12-22", end: "2025-12-28" });
  });
  test("this month = 1st through today", () => {
    assert.deepEqual(resolveRange("thisMonth", "2025-10-29"), { start: "2025-10-01", end: "2025-10-29" });
    assert.deepEqual(resolveRange("thisMonth", "2025-10-01"), { start: "2025-10-01", end: "2025-10-01" });
  });
  test("last month = complete previous calendar month", () => {
    assert.deepEqual(resolveRange("lastMonth", "2025-10-29"), { start: "2025-09-01", end: "2025-09-30" });
  });
  test("last month from January goes back to December of the prior year", () => {
    assert.deepEqual(resolveRange("lastMonth", "2026-01-10"), { start: "2025-12-01", end: "2025-12-31" });
  });
  test("last month handles February in leap and non-leap years", () => {
    assert.deepEqual(resolveRange("lastMonth", "2024-03-05"), { start: "2024-02-01", end: "2024-02-29" });
    assert.deepEqual(resolveRange("lastMonth", "2025-03-15"), { start: "2025-02-01", end: "2025-02-28" });
  });
  test("invalid ranges throw (start after end, impossible date, wrong format)", () => {
    assert.throws(() => salesByDay(lines, { start: "2025-10-26", end: "2025-10-20" }), RangeError);
    assert.throws(() => salesByDay(lines, { start: "2025-02-30", end: "2025-03-02" }), RangeError);
    assert.throws(() => ordersByDay(lines, { start: "10/20/2025", end: "10/26/2025" }), RangeError);
    assert.throws(() => averageOrderValue(lines, { start: "", end: "2025-10-26" }), RangeError);
  });
  test("the Oct 20-26 window really is Monday to Sunday and has 7 days", () => {
    const days = listDays(WINDOW);
    assert.equal(days.length, 7);
    assert.equal(new Date(`${days[0]}T00:00:00Z`).getUTCDay(), 1); // Monday
    assert.equal(new Date(`${days[6]}T00:00:00Z`).getUTCDay(), 0); // Sunday
  });

  // ===== B. CSV parsing against the real file
  section("B. Parsing the real CSV");

  test("every data row is either kept or reported as skipped", () => {
    assert.equal(parsed.lines.length + parsed.skippedRowCount, parsed.rawRowCount);
  });
  test("no duplicate line_item_id survives parsing", () => {
    const ids = lines.map((l) => l.lineItemId);
    assert.equal(new Set(ids).size, ids.length);
  });
  test("every kept order has exactly one order date", () => {
    const dates = new Map<string, Set<string>>();
    for (const l of lines) (dates.get(l.orderId) ?? dates.set(l.orderId, new Set()).get(l.orderId))!.add(l.orderDate);
    for (const [orderId, set] of dates) assert.equal(set.size, 1, `order ${orderId} has ${set.size} dates`);
  });
  test("parseCsv handles BOM, CRLF, quoted commas, escaped quotes, embedded newlines, blank lines", () => {
    const text = '\uFEFFa,b,c\r\n1,"x,y","he said ""hi"""\r\n2,"line1\nline2",z\r\n\r\n';
    assert.deepEqual(parseCsv(text), [
      ["a", "b", "c"],
      ["1", "x,y", 'he said "hi"'],
      ["2", "line1\nline2", "z"],
    ]);
  });
  test("a CSV missing required columns throws a readable error", () => {
    assert.throws(() => parseOrderLines("a,b\n1,2"), /missing required column/);
    assert.throws(() => parseOrderLines(""), /empty/);
  });

  // ===== C. October 20-26, 2025: golden values + reference implementation
  section("C. October 20-26, 2025");

  test("salesByDay matches golden values (7 entries, empty days are 0)", () => {
    assert.deepEqual(salesByDay(lines, WINDOW), [
      { date: "2025-10-20", sales: 0 },
      { date: "2025-10-21", sales: 159 },
      { date: "2025-10-22", sales: 0 },
      { date: "2025-10-23", sales: 238.5 },
      { date: "2025-10-24", sales: 0 },
      { date: "2025-10-25", sales: 72 },
      { date: "2025-10-26", sales: 74 },
    ]);
  });
  test("ordersByDay matches golden values (order #2988 has 2 lines but counts once)", () => {
    assert.deepEqual(ordersByDay(lines, WINDOW), [
      { date: "2025-10-20", orders: 0 },
      { date: "2025-10-21", orders: 1 },
      { date: "2025-10-22", orders: 0 },
      { date: "2025-10-23", orders: 1 },
      { date: "2025-10-24", orders: 0 },
      { date: "2025-10-25", orders: 1 },
      { date: "2025-10-26", orders: 1 },
    ]);
  });
  test("averageOrderValue matches golden values (543.50 / 4 orders = 135.875 -> 135.88)", () => {
    const aov = averageOrderValue(lines, WINDOW);
    assert.equal(aov.totalSales, 543.5);
    assert.equal(aov.orderCount, 4);
    assert.equal(aov.averageOrderValue, 135.88);
  });
  test("topProductsByRevenue matches golden values and ordering", () => {
    const top = topProductsByRevenue(lines, WINDOW).map((p) => [p.rank, p.productId, p.revenue, p.unitsSold, p.orderCount]);
    assert.deepEqual(top, [
      [1, "P-1001", 197.1, 1, 1],
      [2, "P-1002", 159, 1, 1],
      [3, "P-1009", 74, 1, 1],
      [4, "P-1010", 72, 3, 1],
      [5, "P-1011", 41.4, 1, 1],
    ]);
  });
  test("topProductsByRevenue respects the limit", () => {
    assert.deepEqual(
      topProductsByRevenue(lines, WINDOW, 2).map((p) => p.productId),
      ["P-1001", "P-1002"],
    );
    assert.throws(() => topProductsByRevenue(lines, WINDOW, 0), RangeError);
  });
  test("returnsByProduct matches golden values (filtered by return_date)", () => {
    const rows = returnsByProduct(lines, WINDOW).map((r) => [
      r.productId,
      r.returnedLineItems,
      r.unitsOnReturnedLines,
      r.refundAmount,
    ]);
    assert.deepEqual(rows, [
      ["P-1001", 3, 3, 657],
      ["P-1002", 1, 1, 135.15],
    ]);
  });
  test("all five metrics agree with the independent reference implementation", () => {
    const ref = referenceMetrics(csvText, WINDOW);
    const sales = salesByDay(lines, WINDOW);
    assert.deepEqual(
      Object.fromEntries(sales.map((s) => [s.date, cents(s.sales)])),
      ref.salesCentsByDay,
    );
    assert.deepEqual(
      Object.fromEntries(ordersByDay(lines, WINDOW).map((o) => [o.date, o.orders])),
      ref.orderCountByDay,
    );
    const aov = averageOrderValue(lines, WINDOW);
    assert.equal(cents(aov.totalSales), ref.totalCents);
    assert.equal(aov.orderCount, ref.orderCount);
    assert.equal(aov.averageOrderValue, Math.round(ref.totalCents / ref.orderCount) / 100);
    assert.deepEqual(
      Object.fromEntries(topProductsByRevenue(lines, WINDOW, 100).map((p) => [p.productId, cents(p.revenue)])),
      Object.fromEntries(Object.entries(ref.productCents).map(([id, p]) => [id, p.cents])),
    );
    assert.deepEqual(
      Object.fromEntries(
        returnsByProduct(lines, WINDOW).map((r) => [r.productId, [r.returnedLineItems, r.unitsOnReturnedLines, cents(r.refundAmount)]]),
      ),
      Object.fromEntries(Object.entries(ref.returns).map(([id, r]) => [id, [r.items, r.units, r.refund]])),
    );
  });

  // ===== D. Boundaries and double-counting (real rows)
  section("D. Boundaries, return_date filtering, double-counting");

  test("order #3102 (ordered Oct 26) counts in sales/orders for the window", () => {
    const sales = salesByDay(lines, { start: "2025-10-26", end: "2025-10-26" });
    assert.deepEqual(sales, [{ date: "2025-10-26", sales: 74 }]);
  });
  test("order #3149 (ordered Oct 27, 2 lines) is excluded from Oct 20-26 and counts once on Oct 27", () => {
    assert.ok(!ordersByDay(lines, WINDOW).some((d) => d.date === "2025-10-27"));
    const day = { start: "2025-10-27", end: "2025-10-27" };
    assert.deepEqual(ordersByDay(lines, day), [{ date: "2025-10-27", orders: 1 }]);
    const aov = averageOrderValue(lines, day);
    assert.equal(aov.orderCount, 1);
    assert.equal(aov.totalSales, 182.2); // 94.00 + 88.20, one order
    assert.equal(aov.averageOrderValue, 182.2);
  });
  test("a return dated Oct 27 (order #3102, ordered Oct 26) is NOT in Oct 20-26 returns", () => {
    const inWindow = returnsByProduct(lines, WINDOW);
    assert.ok(!inWindow.some((r) => r.productId === "P-1009"));
    const oct27 = returnsByProduct(lines, { start: "2025-10-27", end: "2025-10-27" });
    assert.deepEqual(oct27.map((r) => [r.productId, r.returnedLineItems, r.refundAmount]), [["P-1009", 1, 74]]);
  });
  test("a return dated Oct 21 counts even though its order (#2402) was placed Oct 2", () => {
    const day = { start: "2025-10-21", end: "2025-10-21" };
    assert.deepEqual(returnsByProduct(lines, day).map((r) => [r.productId, r.returnedLineItems, r.refundAmount]), [["P-1001", 1, 219]]);
  });
  test("filtering returns by order_date would give a different answer, and we do not", () => {
    // Orders #2402 (Oct 2) and #2455 (Oct 4) are returned later. By return_date,
    // nothing was returned during Oct 2-4.
    assert.deepEqual(returnsByProduct(lines, { start: "2025-10-02", end: "2025-10-04" }), []);
  });
  test("a returned order is still a sale on its order_date (refunds are not netted out)", () => {
    const aov = averageOrderValue(lines, { start: "2025-10-02", end: "2025-10-02" });
    assert.equal(aov.orderCount, 1);
    assert.equal(aov.totalSales, 243); // #2402: 219.00 + 24.00
  });
  test("splitting a range into pieces never changes the totals (no double counting)", () => {
    const whole: DateRange = { start: "2025-05-01", end: "2025-10-31" };
    const parts: DateRange[] = [
      { start: "2025-05-01", end: "2025-10-19" },
      { start: "2025-10-20", end: "2025-10-26" },
      { start: "2025-10-27", end: "2025-10-31" },
    ];
    const sumOf = (fn: (r: DateRange) => number) => parts.reduce((a, r) => a + fn(r), 0);
    const totalSales = (r: DateRange) => cents(averageOrderValue(lines, r).totalSales);
    const orderCount = (r: DateRange) => averageOrderValue(lines, r).orderCount;
    const refundCents = (r: DateRange) => returnsByProduct(lines, r).reduce((a, p) => a + cents(p.refundAmount), 0);
    const returnItems = (r: DateRange) => returnsByProduct(lines, r).reduce((a, p) => a + p.returnedLineItems, 0);
    assert.equal(sumOf(totalSales), totalSales(whole));
    assert.equal(sumOf(orderCount), orderCount(whole));
    assert.equal(sumOf(refundCents), refundCents(whole));
    assert.equal(sumOf(returnItems), returnItems(whole));
  });
  test("daily series add up to the aggregate metrics for the whole dataset period", () => {
    const whole: DateRange = { start: "2025-05-01", end: "2025-10-31" };
    const aov = averageOrderValue(lines, whole);
    assert.equal(sumCents(salesByDay(lines, whole).map((d) => d.sales)), cents(aov.totalSales));
    assert.equal(ordersByDay(lines, whole).reduce((a, d) => a + d.orders, 0), aov.orderCount);
    assert.equal(aov.orderCount, new Set(lines.map((l) => l.orderId)).size);
    assert.equal(sumCents(topProductsByRevenue(lines, whole, 100).map((p) => p.revenue)), cents(aov.totalSales));
  });

  // ===== E. Empty results
  section("E. Empty results");

  const EMPTY: DateRange = { start: "2025-11-01", end: "2025-11-07" };
  test("a range with no data returns zero-filled days, null AOV, and empty lists", () => {
    assert.deepEqual(salesByDay(lines, EMPTY).map((d) => d.sales), [0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(ordersByDay(lines, EMPTY).map((d) => d.orders), [0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(averageOrderValue(lines, EMPTY), {
      start: "2025-11-01",
      end: "2025-11-07",
      totalSales: 0,
      orderCount: 0,
      averageOrderValue: null,
    });
    assert.deepEqual(topProductsByRevenue(lines, EMPTY), []);
    assert.deepEqual(returnsByProduct(lines, EMPTY), []);
  });
  test("an empty list of lines never produces NaN", () => {
    const m = computeStoreMetrics([], WINDOW);
    assert.equal(m.averageOrderValue.averageOrderValue, null);
    assert.deepEqual(m.returnsByProduct, []);
    assert.deepEqual(m.topProductsByRevenue, []);
    assert.ok(m.salesByDay.every((d) => Number.isFinite(d.sales)));
  });

  // ===== F. Single-day range edge
  section("F. Single-day ranges");
  test("a one-day range returns exactly one entry", () => {
    const one = { start: "2025-10-23", end: "2025-10-23" };
    assert.deepEqual(salesByDay(lines, one), [{ date: "2025-10-23", sales: 238.5 }]);
    assert.deepEqual(ordersByDay(lines, one), [{ date: "2025-10-23", orders: 1 }]);
  });

  // ===== G. Synthetic fixtures: missing and bad values
  section("G. Missing / bad values (SYNTHETIC fixture rows, not your data)");

  const synthetic = [
    REAL_HEADER,
    fixtureRow({ orderId: "A1", lineItemId: "X1", orderDate: "2025-01-05", lineTotal: "10.00" }),
    fixtureRow({ orderId: "A2", lineItemId: "X1", orderDate: "2025-01-05", lineTotal: "99.00" }), // duplicate line id
    fixtureRow({ orderId: "A3", lineItemId: "X3", orderDate: "2025-01-05", lineTotal: "" }), // missing total
    fixtureRow({ orderId: "A4", lineItemId: "X4", orderDate: "2025-01-05", lineTotal: "20.00", returned: "true" }), // no return date
    fixtureRow({ orderId: "A5", lineItemId: "X5", orderDate: "2025-01-05", lineTotal: "30.00", returned: "true", returnDate: "2025-01-20" }), // no refund
    fixtureRow({ orderId: "A6", lineItemId: "X6", orderDate: "01/05/2025", lineTotal: "50.00" }), // bad date
    fixtureRow({ orderId: "A7", lineItemId: "X7", orderDate: "2025-01-05", lineTotal: "5.00", returned: "" }), // empty flag
    fixtureRow({ orderId: "A8", lineItemId: "X8a", orderDate: "2025-01-06", lineTotal: "4.00" }),
    fixtureRow({ orderId: "A8", lineItemId: "X8b", orderDate: "2025-01-07", lineTotal: "6.00" }), // same order, other date
    "A9,X9,2025-01-05", // too few fields
    fixtureRow({ orderId: "A10", lineItemId: "X10", orderDate: "2025-01-05", lineTotal: "7.00", returned: "false", returnDate: "2025-01-10" }),
  ].join("\n");
  const fx = parseOrderLines(synthetic);
  const FX: DateRange = { start: "2025-01-05", end: "2025-01-06" };

  test("bad rows are skipped or repaired, each with a reported issue", () => {
    assert.equal(fx.rawRowCount, 11);
    assert.equal(fx.skippedRowCount, 4);
    assert.equal(fx.lines.length, 7);
    assert.deepEqual(
      fx.issues.map((i) => i.code).sort(),
      [
        "column_count_mismatch",
        "duplicate_line_item",
        "inconsistent_order_date",
        "invalid_line_total",
        "invalid_order_date",
        "invalid_returned_flag",
        "missing_refund_amount",
        "return_date_without_flag",
        "return_missing_date",
      ].sort(),
    );
  });
  test("an order with two different dates is counted once, on its earliest date", () => {
    assert.deepEqual(ordersByDay(fx.lines, FX), [
      { date: "2025-01-05", orders: 5 }, // A1, A4, A5, A7, A10
      { date: "2025-01-06", orders: 1 }, // A8 (both lines)
    ]);
    assert.deepEqual(salesByDay(fx.lines, FX), [
      { date: "2025-01-05", sales: 72 }, // 10 + 20 + 30 + 5 + 7
      { date: "2025-01-06", sales: 10 }, // 4 + 6
    ]);
  });
  test("AOV uses distinct orders, not rows (82.00 / 6 orders = 13.67)", () => {
    const aov = averageOrderValue(fx.lines, FX);
    assert.equal(aov.totalSales, 82);
    assert.equal(aov.orderCount, 6);
    assert.equal(aov.averageOrderValue, 13.67);
  });
  test("only the return with a valid return_date is counted; missing refund counts as 0", () => {
    const r = returnsByProduct(fx.lines, { start: "2025-01-01", end: "2025-01-31" });
    assert.deepEqual(r.map((x) => [x.productId, x.returnedLineItems, x.refundAmount]), [["P-T1", 1, 0]]);
  });
  test("no metric ever returns NaN or Infinity on messy data", () => {
    const m = computeStoreMetrics(fx.lines, FX);
    const nums: number[] = [
      ...m.salesByDay.map((d) => d.sales),
      ...m.ordersByDay.map((d) => d.orders),
      m.averageOrderValue.totalSales,
      m.averageOrderValue.averageOrderValue ?? 0,
      ...m.topProductsByRevenue.map((p) => p.revenue),
      ...m.returnsByProduct.map((r) => r.refundAmount),
    ];
    assert.ok(nums.every(Number.isFinite));
  });

  // -------------------------------------------------------------------------
  // Run
  // -------------------------------------------------------------------------
  let passed = 0;
  let failed = 0;
  let lastSection = "";
  for (const c of cases) {
    if (c.section !== lastSection) {
      console.log(`\n${c.section}`);
      lastSection = c.section;
    }
    try {
      c.fn();
      passed++;
      console.log(`  PASS  ${c.name}`);
    } catch (err) {
      failed++;
      console.log(`  FAIL  ${c.name}`);
      console.log(`        ${(err instanceof Error ? err.message : String(err)).split("\n").join("\n        ")}`);
    }
  }

  // Live values, computed right now from your CSV, for you to compare with a spreadsheet.
  console.log("\n--------------------------------------------------------------");
  console.log(`Live results from "${DEFAULT_CSV_PATH}"`);
  console.log(`Rows read: ${parsed.rawRowCount} | kept: ${parsed.lines.length} | skipped: ${parsed.skippedRowCount}`);
  console.log(`Data-quality issues found in the real CSV: ${parsed.issues.length}`);
  for (const i of parsed.issues) console.log(`  - record ${i.record} (${i.lineItemId ?? "n/a"}): ${i.code}: ${i.message}`);
  console.log(`\nComputed metrics for ${WINDOW.start} .. ${WINDOW.end}:`);
  console.log(JSON.stringify(computeStoreMetrics(lines, WINDOW), null, 2));

  console.log(`\n${passed} passed, ${failed} failed, ${passed + failed} total`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
