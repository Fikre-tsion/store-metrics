/**
 * lib/metrics.ts
 *
 * Store Metrics for the Shopify "Store Order History" CSV.
 *
 * Data grain: ONE ROW PER LINE ITEM. An order with 3 products appears on 3 rows
 * that share the same order_id. Every "order" count in this file therefore counts
 * DISTINCT order_id values, never rows.
 *
 * Dates: the CSV holds calendar dates (YYYY-MM-DD) with no time or timezone.
 * All dates in this file are plain "YYYY-MM-DD" strings, compared as strings.
 * No JavaScript Date objects are used for comparisons, so server timezone and
 * daylight-saving changes cannot shift a day.
 *
 * Money: the CSV has no currency column, so amounts are plain numbers with no
 * currency symbol. Internally everything is summed as integer cents to avoid
 * floating-point drift, then converted to a 2-decimal number on output.
 *
 * This file is pure (no fs import at the top level) so the metric functions are
 * safe anywhere. Only loadOrderLines() touches the file system; call it from
 * server code only (route handlers, server components, scripts).
 */

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Path relative to the project root (process.cwd()). */
export const DEFAULT_CSV_PATH = "data/Store Order History, May to October 2025.csv";

/** Guard against accidental huge ranges (e.g. a bad query string). */
export const MAX_RANGE_DAYS = 3660;

/** Columns this module reads. Names are taken from the real CSV header. */
const REQUIRED_COLUMNS = [
  "order_id",
  "line_item_id",
  "order_date",
  "product_id",
  "product_title",
  "quantity",
  "line_total",
  "returned",
  "return_date",
  "refund_amount",
] as const;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Inclusive on both ends. Both values are "YYYY-MM-DD". */
export interface DateRange {
  start: string;
  end: string;
}

export type RangePreset = "thisWeek" | "lastWeek" | "thisMonth" | "lastMonth";

export interface OrderLine {
  orderId: string;
  lineItemId: string;
  /** YYYY-MM-DD, from order_date. */
  orderDate: string;
  productId: string;
  productTitle: string;
  quantity: number;
  /** line_total in cents (already net of discount_amount in this CSV). */
  lineTotalCents: number;
  /**
   * YYYY-MM-DD from return_date. NON-NULL ONLY when this line is a valid return:
   * returned === "true" AND return_date is a real date. Null otherwise.
   */
  returnDate: string | null;
  /** refund_amount in cents for returned lines; 0 if missing or not returned. */
  refundCents: number;
}

export type IssueCode =
  | "column_count_mismatch"
  | "missing_order_id"
  | "missing_line_item_id"
  | "duplicate_line_item"
  | "invalid_order_date"
  | "missing_product_id"
  | "invalid_quantity"
  | "invalid_line_total"
  | "invalid_returned_flag"
  | "return_missing_date"
  | "invalid_return_date"
  | "return_date_without_flag"
  | "return_before_order"
  | "missing_refund_amount"
  | "inconsistent_order_date";

export interface DataIssue {
  /** CSV record number, where the header row is record 1. */
  record: number;
  lineItemId: string | null;
  code: IssueCode;
  message: string;
}

export interface ParseResult {
  lines: OrderLine[];
  issues: DataIssue[];
  /** Data rows found in the file (header excluded, blank lines ignored). */
  rawRowCount: number;
  /** Rows dropped entirely. lines.length + skippedRowCount === rawRowCount. */
  skippedRowCount: number;
}

export interface DailySales {
  date: string;
  sales: number;
}

export interface DailyOrders {
  date: string;
  orders: number;
}

export interface AverageOrderValueResult {
  start: string;
  end: string;
  totalSales: number;
  orderCount: number;
  /** null when there are no orders in the range (never NaN, never 0). */
  averageOrderValue: number | null;
}

export interface ProductReturns {
  productId: string;
  productTitle: string;
  /** Number of returned line items (rows) whose return_date is in range. */
  returnedLineItems: number;
  /**
   * Sum of `quantity` on those returned rows. The CSV has no "quantity returned"
   * column, so a returned row is treated as a return of that whole line.
   */
  unitsOnReturnedLines: number;
  /** Sum of refund_amount. */
  refundAmount: number;
}

export interface ProductRevenue {
  rank: number;
  productId: string;
  productTitle: string;
  revenue: number;
  unitsSold: number;
  /** Distinct orders containing this product in the range. */
  orderCount: number;
}

// ---------------------------------------------------------------------------
// Date helpers (calendar-date strings only)
// ---------------------------------------------------------------------------

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

function parseIso(s: string): { y: number; m: number; d: number } | null {
  const match = ISO_DATE_RE.exec(s);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  // Rejects impossible dates such as 2025-02-30.
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return { y, m, d };
}

export function isValidIsoDate(s: unknown): s is string {
  return typeof s === "string" && parseIso(s) !== null;
}

function toMs(iso: string): number {
  const p = parseIso(iso);
  if (!p) throw new RangeError(`Invalid date "${iso}". Expected a real date as YYYY-MM-DD.`);
  return Date.UTC(p.y, p.m - 1, p.d);
}

function fromMs(ms: number): string {
  const dt = new Date(ms);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDays(iso: string, days: number): string {
  return fromMs(toMs(iso) + days * MS_PER_DAY);
}

/** Monday = 0 ... Sunday = 6. */
function mondayIndex(iso: string): number {
  const sundayFirst = new Date(toMs(iso)).getUTCDay(); // Sunday = 0
  return (sundayFirst + 6) % 7;
}

export function startOfWeekMonday(iso: string): string {
  return addDays(iso, -mondayIndex(iso));
}

function firstOfMonth(iso: string): string {
  toMs(iso); // validates
  return `${iso.slice(0, 7)}-01`;
}

/** Today's calendar date in the given IANA timezone (or the system timezone). */
export function todayInTimeZone(timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/**
 * Validates a range: both dates real, start <= end, length within MAX_RANGE_DAYS.
 * Throws RangeError with a readable message otherwise.
 */
export function assertRange(range: DateRange): void {
  if (!range || !isValidIsoDate(range.start) || !isValidIsoDate(range.end)) {
    throw new RangeError(
      `Invalid date range. start and end must be real dates formatted YYYY-MM-DD (got start=${JSON.stringify(
        range?.start,
      )}, end=${JSON.stringify(range?.end)}).`,
    );
  }
  if (range.start > range.end) {
    throw new RangeError(`Invalid date range: start (${range.start}) is after end (${range.end}).`);
  }
  const days = Math.round((toMs(range.end) - toMs(range.start)) / MS_PER_DAY) + 1;
  if (days > MAX_RANGE_DAYS) {
    throw new RangeError(`Date range is ${days} days; the maximum is ${MAX_RANGE_DAYS}.`);
  }
}

/** Every calendar day in the range, inclusive, as YYYY-MM-DD. */
export function listDays(range: DateRange): string[] {
  assertRange(range);
  const days: string[] = [];
  for (let d = range.start; d <= range.end; d = addDays(d, 1)) days.push(d);
  return days;
}

/**
 * Turns a named preset into exact start/end dates. See date-rules.md.
 *
 *  thisWeek  : Monday of the current week  -> today
 *  lastWeek  : previous Monday             -> previous Sunday
 *  thisMonth : 1st of the current month    -> today
 *  lastMonth : 1st of previous month       -> last day of previous month
 *
 * `today` is a "YYYY-MM-DD" string. It is a parameter so results are repeatable
 * and testable; when omitted it uses the runtime's current local date.
 */
export function resolveRange(preset: RangePreset, today: string = todayInTimeZone()): DateRange {
  toMs(today); // validates
  switch (preset) {
    case "thisWeek":
      return { start: startOfWeekMonday(today), end: today };
    case "lastWeek": {
      const start = addDays(startOfWeekMonday(today), -7);
      return { start, end: addDays(start, 6) };
    }
    case "thisMonth":
      return { start: firstOfMonth(today), end: today };
    case "lastMonth": {
      const end = addDays(firstOfMonth(today), -1);
      return { start: firstOfMonth(end), end };
    }
    default:
      throw new RangeError(`Unknown range preset "${String(preset)}".`);
  }
}

const inRange = (date: string, range: DateRange): boolean => date >= range.start && date <= range.end;

// ---------------------------------------------------------------------------
// CSV parsing
// ---------------------------------------------------------------------------

/**
 * Minimal RFC 4180 parser: quoted fields, escaped quotes (""), commas and
 * newlines inside quotes, CRLF or LF line endings, optional UTF-8 BOM.
 * Blank lines are dropped.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;

  for (; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && (r[0] ?? "").trim() === ""));
}

function parseCents(raw: string): number | null {
  const s = raw.trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(Number(s) * 100);
}

/**
 * Converts CSV text into clean OrderLine objects.
 *
 * Nothing is thrown for bad ROWS: a bad row is either repaired in a documented
 * way or skipped, and every such decision is listed in `issues`. Only a missing
 * REQUIRED COLUMN throws, because that means this is the wrong file.
 */
export function parseOrderLines(csvText: string): ParseResult {
  const records = parseCsv(csvText);
  if (records.length === 0) throw new Error("The CSV is empty (no header row).");

  const header = (records[0] ?? []).map((h) => h.trim());
  const idx = new Map<string, number>();
  header.forEach((name, i) => {
    if (!idx.has(name)) idx.set(name, i);
  });

  const missing = REQUIRED_COLUMNS.filter((c) => !idx.has(c));
  if (missing.length > 0) {
    throw new Error(
      `The CSV is missing required column(s): ${missing.join(", ")}. Found: ${header.join(", ")}`,
    );
  }

  const issues: DataIssue[] = [];
  const lines: OrderLine[] = [];
  const seenLineItems = new Set<string>();
  let skipped = 0;

  const add = (record: number, lineItemId: string | null, code: IssueCode, message: string) =>
    issues.push({ record, lineItemId, code, message });

  for (let r = 1; r < records.length; r++) {
    const rec = records[r] ?? [];
    const recordNo = r + 1;
    const get = (name: string): string => (rec[idx.get(name) as number] ?? "").trim();
    const skip = (lineItemId: string | null, code: IssueCode, message: string) => {
      skipped++;
      add(recordNo, lineItemId, code, `${message} Row skipped.`);
    };

    if (rec.length !== header.length) {
      skip(
        get("line_item_id") || null,
        "column_count_mismatch",
        `Expected ${header.length} fields but found ${rec.length}.`,
      );
      continue;
    }

    const orderId = get("order_id");
    const lineItemId = get("line_item_id");
    if (!orderId) {
      skip(lineItemId || null, "missing_order_id", "order_id is empty.");
      continue;
    }
    if (!lineItemId) {
      skip(null, "missing_line_item_id", "line_item_id is empty.");
      continue;
    }
    if (seenLineItems.has(lineItemId)) {
      skip(lineItemId, "duplicate_line_item", `line_item_id ${lineItemId} already appeared earlier in the file.`);
      continue;
    }

    const orderDate = get("order_date");
    if (!isValidIsoDate(orderDate)) {
      skip(lineItemId, "invalid_order_date", `order_date "${orderDate}" is not a real YYYY-MM-DD date.`);
      continue;
    }

    const productId = get("product_id");
    if (!productId) {
      skip(lineItemId, "missing_product_id", "product_id is empty.");
      continue;
    }

    const quantity = Number(get("quantity"));
    if (get("quantity") === "" || !Number.isInteger(quantity) || quantity < 0) {
      skip(lineItemId, "invalid_quantity", `quantity "${get("quantity")}" is not a whole number >= 0.`);
      continue;
    }

    const lineTotalCents = parseCents(get("line_total"));
    if (lineTotalCents === null) {
      skip(lineItemId, "invalid_line_total", `line_total "${get("line_total")}" is missing or not a number.`);
      continue;
    }

    // ---- From here on the row is kept; problems are logged and repaired. ----
    seenLineItems.add(lineItemId);

    const flag = get("returned").toLowerCase();
    const rawReturnDate = get("return_date");
    let returnDate: string | null = null;
    let refundCents = 0;

    if (flag === "true") {
      if (rawReturnDate === "") {
        add(recordNo, lineItemId, "return_missing_date",
          "returned is true but return_date is empty. Kept for sales, excluded from returns.");
      } else if (!isValidIsoDate(rawReturnDate)) {
        add(recordNo, lineItemId, "invalid_return_date",
          `returned is true but return_date "${rawReturnDate}" is not a real YYYY-MM-DD date. Kept for sales, excluded from returns.`);
      } else {
        returnDate = rawReturnDate;
        if (returnDate < orderDate) {
          add(recordNo, lineItemId, "return_before_order",
            `return_date ${returnDate} is before order_date ${orderDate}. Still counted as a return.`);
        }
        const refund = parseCents(get("refund_amount"));
        if (refund === null) {
          add(recordNo, lineItemId, "missing_refund_amount",
            "Return has no valid refund_amount. Counted as a return with refund 0.");
        } else {
          refundCents = refund;
        }
      }
    } else {
      if (flag !== "false") {
        add(recordNo, lineItemId, "invalid_returned_flag",
          `returned "${get("returned")}" is not true/false. Treated as not returned.`);
      } else if (rawReturnDate !== "") {
        add(recordNo, lineItemId, "return_date_without_flag",
          `returned is false but return_date is "${rawReturnDate}". The flag wins; not counted as a return.`);
      }
    }

    lines.push({
      orderId,
      lineItemId,
      orderDate,
      productId,
      productTitle: get("product_title") || productId,
      quantity,
      lineTotalCents,
      returnDate,
      refundCents,
    });
  }

  // An order must have exactly one date, otherwise it could be counted on two days.
  // If lines of one order disagree, use the earliest date for all of them.
  const earliestByOrder = new Map<string, string>();
  for (const l of lines) {
    const cur = earliestByOrder.get(l.orderId);
    if (cur === undefined || l.orderDate < cur) earliestByOrder.set(l.orderId, l.orderDate);
  }
  const reported = new Set<string>();
  for (const l of lines) {
    const earliest = earliestByOrder.get(l.orderId) as string;
    if (l.orderDate !== earliest) {
      if (!reported.has(l.orderId)) {
        reported.add(l.orderId);
        add(0, l.lineItemId, "inconsistent_order_date",
          `Order ${l.orderId} has more than one order_date. All its lines now use the earliest (${earliest}).`);
      }
      l.orderDate = earliest;
    }
  }

  return { lines, issues, rawRowCount: records.length - 1, skippedRowCount: skipped };
}

/**
 * SERVER-ONLY. Reads and parses the CSV from disk.
 * `csvPath` is relative to the project root (process.cwd()) unless absolute.
 */
export async function loadOrderLines(csvPath: string = DEFAULT_CSV_PATH): Promise<ParseResult> {
  const [{ readFile }, path] = await Promise.all([import("node:fs/promises"), import("node:path")]);
  const absolute = path.isAbsolute(csvPath) ? csvPath : path.join(process.cwd(), csvPath);
  const text = await readFile(absolute, "utf8");
  return parseOrderLines(text);
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

const toMoney = (cents: number): number => cents / 100;

/**
 * 1. returnsByProduct
 * Returned line items whose return_date falls in [start, end]. order_date is
 * NOT used for filtering. Empty result => [].
 * Sorted by returnedLineItems desc, refundAmount desc, productId asc.
 */
export function returnsByProduct(lines: OrderLine[], range: DateRange): ProductReturns[] {
  assertRange(range);
  const byProduct = new Map<
    string,
    { title: string; items: number; units: number; refundCents: number }
  >();

  for (const l of lines) {
    if (l.returnDate === null || !inRange(l.returnDate, range)) continue;
    const agg = byProduct.get(l.productId) ?? {
      title: l.productTitle,
      items: 0,
      units: 0,
      refundCents: 0,
    };
    agg.items += 1;
    agg.units += l.quantity;
    agg.refundCents += l.refundCents;
    byProduct.set(l.productId, agg);
  }

  return [...byProduct.entries()]
    .map(([productId, a]) => ({
      productId,
      productTitle: a.title,
      returnedLineItems: a.items,
      unitsOnReturnedLines: a.units,
      refundAmount: toMoney(a.refundCents),
    }))
    .sort(
      (a, b) =>
        b.returnedLineItems - a.returnedLineItems ||
        b.refundAmount - a.refundAmount ||
        (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0),
    );
}

/**
 * 2. salesByDay
 * Sum of line_total by order_date. One entry for EVERY day in the range
 * (days with no orders show 0), so charts have no gaps.
 * Refunds are NOT subtracted; they are reported by returnsByProduct on return_date.
 */
export function salesByDay(lines: OrderLine[], range: DateRange): DailySales[] {
  const totals = new Map<string, number>(listDays(range).map((d) => [d, 0]));
  for (const l of lines) {
    if (!inRange(l.orderDate, range)) continue;
    totals.set(l.orderDate, (totals.get(l.orderDate) ?? 0) + l.lineTotalCents);
  }
  return [...totals.entries()].map(([date, cents]) => ({ date, sales: toMoney(cents) }));
}

/**
 * 3. ordersByDay
 * DISTINCT order_id per order_date. A 3-line order counts as 1. One entry for
 * every day in the range (0 when empty).
 */
export function ordersByDay(lines: OrderLine[], range: DateRange): DailyOrders[] {
  const perDay = new Map<string, Set<string>>(listDays(range).map((d) => [d, new Set<string>()]));
  for (const l of lines) {
    if (!inRange(l.orderDate, range)) continue;
    perDay.get(l.orderDate)?.add(l.orderId);
  }
  return [...perDay.entries()].map(([date, ids]) => ({ date, orders: ids.size }));
}

/**
 * 4. averageOrderValue
 * (sum of line_total) / (distinct order_id), by order_date in range.
 * Rounded to the nearest cent (halves round up). No orders => null.
 */
export function averageOrderValue(lines: OrderLine[], range: DateRange): AverageOrderValueResult {
  assertRange(range);
  const orderIds = new Set<string>();
  let totalCents = 0;
  for (const l of lines) {
    if (!inRange(l.orderDate, range)) continue;
    orderIds.add(l.orderId);
    totalCents += l.lineTotalCents;
  }
  const orderCount = orderIds.size;
  return {
    start: range.start,
    end: range.end,
    totalSales: toMoney(totalCents),
    orderCount,
    averageOrderValue: orderCount === 0 ? null : toMoney(Math.round(totalCents / orderCount)),
  };
}

/**
 * 5. topProductsByRevenue
 * Sum of line_total per product_id by order_date in range, highest first.
 * Ties break by productId ascending. Default limit 10. Empty => [].
 */
export function topProductsByRevenue(
  lines: OrderLine[],
  range: DateRange,
  limit: number = 10,
): ProductRevenue[] {
  assertRange(range);
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a whole number >= 1 (got ${String(limit)}).`);
  }
  const byProduct = new Map<
    string,
    { title: string; cents: number; units: number; orders: Set<string> }
  >();

  for (const l of lines) {
    if (!inRange(l.orderDate, range)) continue;
    const agg = byProduct.get(l.productId) ?? {
      title: l.productTitle,
      cents: 0,
      units: 0,
      orders: new Set<string>(),
    };
    agg.cents += l.lineTotalCents;
    agg.units += l.quantity;
    agg.orders.add(l.orderId);
    byProduct.set(l.productId, agg);
  }

  return [...byProduct.entries()]
    .sort(
      ([idA, a], [idB, b]) => b.cents - a.cents || (idA < idB ? -1 : idA > idB ? 1 : 0),
    )
    .slice(0, limit)
    .map(([productId, a], i) => ({
      rank: i + 1,
      productId,
      productTitle: a.title,
      revenue: toMoney(a.cents),
      unitsSold: a.units,
      orderCount: a.orders.size,
    }));
}

/** Convenience: all five metrics for one range, keyed by their exact names. */
export function computeStoreMetrics(
  lines: OrderLine[],
  range: DateRange,
  options: { topProductsLimit?: number } = {},
) {
  assertRange(range);
  return {
    range,
    returnsByProduct: returnsByProduct(lines, range),
    salesByDay: salesByDay(lines, range),
    ordersByDay: ordersByDay(lines, range),
    averageOrderValue: averageOrderValue(lines, range),
    topProductsByRevenue: topProductsByRevenue(lines, range, options.topProductsLimit ?? 10),
  };
}
