/**
 * scripts/test-tools.ts
 *
 * Tests for lib/tools.ts.   Run from the project root:   npx tsx scripts/test-tools.ts
 *
 * Sections A-J use SYNTHETIC rows built in this file (clearly labeled) so they
 * do not depend on your data.
 * Section K reads your REAL CSV and checks the October 20-26, 2025 golden values.
 * If the CSV is not found, section K is reported as SKIPPED (not as passed).
 *
 * Golden values in section K were taken from the verified run of the metrics
 * module on the real CSV (see metrics test suite, section C). They apply only
 * to that file.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  DEFAULT_CSV_PATH,
  MAX_RANGE_DAYS,
  addDays,
  averageOrderValue,
  ordersByDay,
  parseOrderLines,
  repeatCustomers,
  returnsByProduct,
  returnsByReason,
  salesByChannel,
  salesByDay,
  topProductsByRevenue,
  loadOrderLines,
  type DateRange,
  type ParseResult,
} from "../lib/metrics";
import {
  AVERAGE_ORDER_VALUE_TOOL,
  ORDERS_BY_DAY_TOOL,
  PRODUCT_SALES_AND_RETURNS_TOOL,
  REPEAT_CUSTOMERS_TOOL,
  RETURNS_BY_PRODUCT_TOOL,
  SALES_BY_CHANNEL_TOOL,
  SALES_BY_DAY_TOOL,
  TOP_PRODUCTS_BY_REVENUE_TOOL,
  TOOL_NAMES,
  createRequestLoader,
  executeTool,
  findUnsupportedMetric,
  openRouterTools,
  toolRegistry,
  type ProductSalesAndReturnsRow,
  type ToolResult,
} from "../lib/tools";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

type Outcome = "pass" | "fail" | "skip";
type Case = { section: string; name: string; fn: () => void | Promise<void | "skip"> };
const cases: Case[] = [];
let currentSection = "";
const section = (name: string) => {
  currentSection = name;
};
const test = (name: string, fn: Case["fn"]) => {
  cases.push({ section: currentSection, name, fn });
};

const WINDOW: DateRange = { start: "2025-10-20", end: "2025-10-26" };
const FIXED_TODAY = "2025-10-29"; // a Wednesday

// ---------------------------------------------------------------------------
// SYNTHETIC fixture (not your data)
// ---------------------------------------------------------------------------

const HEADER = "order_id,line_item_id,order_date,product_id,product_title,quantity,line_total,returned,return_date,refund_amount";

type Row = {
  order: string;
  item: string;
  date: string;
  product: string;
  title: string;
  qty: number;
  total: string;
  returnDate?: string;
  refund?: string;
};

function csv(rows: Row[]): string {
  const body = rows.map((r) =>
    [
      r.order,
      r.item,
      r.date,
      r.product,
      r.title,
      r.qty,
      r.total,
      r.returnDate ? "true" : "false",
      r.returnDate ?? "",
      r.refund ?? "",
    ].join(","),
  );
  return [HEADER, ...body].join("\n");
}

function syntheticParsed(rows: Row[]): ParseResult {
  return parseOrderLines(csv(rows));
}

// 14 products so the default limit of 10 can be seen working.
const manyProducts: Row[] = Array.from({ length: 14 }, (_, i) => ({
  order: `S${i}`,
  item: `SL${i}`,
  date: "2025-10-21",
  product: `P${String(i).padStart(2, "0")}`,
  title: `Synthetic ${i}`,
  qty: 1,
  total: String(100 - i), // distinct revenues, strictly descending
}));

const baseRows: Row[] = [
  // multi-line order (counts as ONE order)
  { order: "A1", item: "A1-1", date: "2025-10-21", product: "PX", title: "Product X", qty: 2, total: "40.00" },
  { order: "A1", item: "A1-2", date: "2025-10-21", product: "PY", title: "Product Y", qty: 1, total: "10.00" },
  // ordered Oct 2, returned Oct 21: belongs to returns window by return_date
  { order: "B1", item: "B1-1", date: "2025-10-02", product: "PX", title: "Product X", qty: 1, total: "20.00", returnDate: "2025-10-21", refund: "20.00" },
  // ordered Oct 26, returned Oct 27: sale is in window, return is not
  { order: "C1", item: "C1-1", date: "2025-10-26", product: "PY", title: "Product Y", qty: 1, total: "30.00", returnDate: "2025-10-27", refund: "30.00" },
];

const loaderFor = (parsed: ParseResult) => createRequestLoader(async () => parsed);

/** Loader that must never be called. */
const forbiddenLoader = () => {
  const l = createRequestLoader(async () => {
    throw new Error("loader must not be called");
  });
  return l;
};

async function run(name: string, args: unknown, parsed: ParseResult = syntheticParsed(baseRows)): Promise<ToolResult> {
  return executeTool(name, args, { loader: loaderFor(parsed), today: FIXED_TODAY });
}

function expectFailure(result: ToolResult, code: string): void {
  assert.equal(result.ok, false, `expected failure ${code}, got success`);
  if (result.ok) return;
  assert.equal(result.error.code, code, `expected ${code}, got ${result.error.code}: ${result.error.message}`);
  assert.equal(typeof result.error.message, "string");
  assert.ok(result.error.message.length > 0);
}

function expectSuccess(result: ToolResult): Extract<ToolResult, { ok: true }> {
  assert.equal(result.ok, true, result.ok ? "" : `unexpected failure: ${result.error.code} ${result.error.message}`);
  if (!result.ok) throw new Error("unreachable");
  return result;
}

const cents = (n: number): number => Math.round(n * 100);

// ---------------------------------------------------------------------------
// A. Definitions and strict schemas
// ---------------------------------------------------------------------------
section("A. Tool definitions and strict schemas");

test("all eight required tools exist, in order", () => {
  assert.deepEqual([...TOOL_NAMES], [
    "averageOrderValue",
    "ordersByDay",
    "productSalesAndReturns",
    "repeatCustomers",
    "returnsByProduct",
    "salesByChannel",
    "salesByDay",
    "topProductsByRevenue",
  ]);
  assert.equal(AVERAGE_ORDER_VALUE_TOOL, "averageOrderValue");
  assert.equal(ORDERS_BY_DAY_TOOL, "ordersByDay");
  assert.equal(PRODUCT_SALES_AND_RETURNS_TOOL, "productSalesAndReturns");
  assert.equal(REPEAT_CUSTOMERS_TOOL, "repeatCustomers");
  assert.equal(RETURNS_BY_PRODUCT_TOOL, "returnsByProduct");
  assert.equal(SALES_BY_CHANNEL_TOOL, "salesByChannel");
  assert.equal(SALES_BY_DAY_TOOL, "salesByDay");
  assert.equal(TOP_PRODUCTS_BY_REVENUE_TOOL, "topProductsByRevenue");
});

test("registry and openRouterTools contain exactly those eight names", () => {
  assert.deepEqual(Object.keys(toolRegistry).sort(), [...TOOL_NAMES].sort());
  assert.equal(openRouterTools.length, 8);
  assert.deepEqual(openRouterTools.map((t) => t.function.name), [...TOOL_NAMES]);
});

test("every definition is a strict OpenRouter function tool", () => {
  for (const tool of openRouterTools) {
    assert.equal(tool.type, "function");
    assert.equal(tool.function.strict, true);
    assert.ok(tool.function.description.length > 20, `${tool.function.name} needs a real description`);
    assert.equal(tool.function.parameters.type, "object");
    assert.equal(tool.function.parameters.additionalProperties, false);
  }
});

test("strict mode: every property is required and every optional one is nullable", () => {
  for (const tool of openRouterTools) {
    const { properties, required } = tool.function.parameters;
    assert.deepEqual([...required].sort(), Object.keys(properties).sort(), tool.function.name);
    for (const [key, prop] of Object.entries(properties)) {
      assert.ok(prop.type.includes("null"), `${tool.function.name}.${key} must allow null`);
      assert.ok(prop.description.length > 10, `${tool.function.name}.${key} needs a description`);
    }
  }
});

test("range/filter properties are shared; specialized tools add limit, groupBy, or view", () => {
  for (const tool of openRouterTools) {
    const keys = Object.keys(tool.function.parameters.properties).sort();
    if (tool.function.name === "topProductsByRevenue" || tool.function.name === "productSalesAndReturns") {
      assert.deepEqual(keys, ["category", "channel", "end", "limit", "preset", "start"]);
    } else if (tool.function.name === "returnsByProduct") {
      assert.deepEqual(keys, ["category", "channel", "end", "groupBy", "preset", "start"]);
    } else if (tool.function.name === "repeatCustomers") {
      assert.deepEqual(keys, ["category", "channel", "end", "preset", "start", "view"]);
    } else {
      assert.deepEqual(keys, ["category", "channel", "end", "preset", "start"]);
    }
  }
});

test("preset enum lists the supported presets (plus null)", () => {
  for (const tool of openRouterTools) {
    assert.deepEqual(tool.function.parameters.properties.preset?.enum, [
      "thisWeek",
      "lastWeek",
      "thisMonth",
      "lastMonth",
      "last30Days",
      "allTime",
      null,
    ]);
  }
});

test("the limit property is an integer or null and states the 1-100 bounds", () => {
  const limit = toolRegistry.topProductsByRevenue.definition.function.parameters.properties.limit;
  assert.deepEqual(limit?.type, ["integer", "null"]);
  assert.match(limit?.description ?? "", /1 to 100/);
});

test("definitions are frozen and survive JSON round-trip", () => {
  assert.ok(Object.isFrozen(openRouterTools));
  assert.ok(Object.isFrozen(openRouterTools[0]));
  assert.deepEqual(JSON.parse(JSON.stringify(openRouterTools)), openRouterTools);
});

test("returnsByProduct describes return_date; the others describe order date", () => {
  assert.match(toolRegistry.returnsByProduct.definition.function.description, /return date/i);
  for (const name of ["averageOrderValue", "ordersByDay", "productSalesAndReturns", "repeatCustomers", "salesByChannel", "salesByDay", "topProductsByRevenue"] as const) {
    assert.match(toolRegistry[name].definition.function.description, /order date/i, name);
  }
});

// ---------------------------------------------------------------------------
// B. Explicit dates: valid and invalid
// ---------------------------------------------------------------------------
section("B. Explicit date validation");

test("valid explicit range succeeds and echoes the exact range", async () => {
  const r = expectSuccess(await run("salesByDay", { preset: null, start: "2025-10-20", end: "2025-10-26" }));
  assert.deepEqual(r.range, WINDOW);
  assert.equal(r.meta.rangeSource, "explicit");
  assert.equal(r.meta.preset, null);
});

test("omitted optional fields behave the same as null", async () => {
  const r = expectSuccess(await run("ordersByDay", { start: "2025-10-20", end: "2025-10-26" }));
  assert.deepEqual(r.range, WINDOW);
});

test("single-day range is accepted", async () => {
  const r = expectSuccess(await run("salesByDay", { start: "2025-10-21", end: "2025-10-21" }));
  assert.equal(r.tool, "salesByDay");
  assert.equal((r.data as ReturnType<typeof salesByDay>).length, 1);
});

for (const [label, start, end] of [
  ["wrong separators", "2025/10/20", "2025/10/26"],
  ["US format", "10/20/2025", "10/26/2025"],
  ["timestamp", "2025-10-20T10:00:00Z", "2025-10-26"],
  ["impossible day", "2025-02-30", "2025-03-05"],
  ["month 13", "2025-13-01", "2025-13-02"],
  ["empty string", "", "2025-10-26"],
  ["words", "yesterday", "today"],
  ["padded with spaces", " 2025-10-20", "2025-10-26 "],
] as const) {
  test(`rejects invalid date: ${label}`, async () => {
    expectFailure(await run("salesByDay", { start, end }), "invalid_date");
  });
}

test("rejects non-string dates", async () => {
  expectFailure(await run("salesByDay", { start: 20251020, end: "2025-10-26" }), "invalid_date");
  expectFailure(await run("salesByDay", { start: true, end: false }), "invalid_date");
  expectFailure(await run("salesByDay", { start: {}, end: [] }), "invalid_date");
});

test("rejects start after end", async () => {
  expectFailure(await run("salesByDay", { start: "2025-10-26", end: "2025-10-20" }), "invalid_range");
});

test("rejects a missing end, a missing start, and no range at all", async () => {
  expectFailure(await run("salesByDay", { start: "2025-10-20" }), "missing_range");
  expectFailure(await run("salesByDay", { end: "2025-10-26" }), "missing_range");
  expectFailure(await run("salesByDay", {}), "missing_range");
  expectFailure(await run("salesByDay", { preset: null, start: null, end: null }), "missing_range");
});

test("every tool rejects an invalid range", async () => {
  for (const name of TOOL_NAMES) {
    expectFailure(await run(name, { start: "nope", end: "2025-10-26" }), "invalid_date");
  }
});

test("accepts a JSON string for arguments, as OpenRouter sends them", async () => {
  const r = expectSuccess(await run("salesByDay", JSON.stringify({ start: "2025-10-20", end: "2025-10-26" })));
  assert.deepEqual(r.range, WINDOW);
});

test("rejects malformed or non-object arguments", async () => {
  expectFailure(await run("salesByDay", "{not json"), "invalid_arguments");
  expectFailure(await run("salesByDay", "[1,2]"), "invalid_arguments");
  expectFailure(await run("salesByDay", "42"), "invalid_arguments");
  expectFailure(await run("salesByDay", [1, 2]), "invalid_arguments");
  expectFailure(await run("salesByDay", 7), "invalid_arguments");
});

test("rejects unknown argument fields (additionalProperties: false)", async () => {
  expectFailure(await run("salesByDay", { start: "2025-10-20", end: "2025-10-26", extra: 1 }), "invalid_arguments");
  expectFailure(await run("salesByDay", { start: "2025-10-20", end: "2025-10-26", limit: 5 }), "invalid_arguments");
  expectFailure(await run("salesByDay", JSON.parse('{"start":"2025-10-20","end":"2025-10-26","__proto__":{"x":1}}')), "invalid_arguments");
});

// ---------------------------------------------------------------------------
// C. Presets
// ---------------------------------------------------------------------------
section("C. Presets");

const PRESET_CASES: Array<[string, string, DateRange]> = [
  ["lastWeek", "2025-10-29", { start: "2025-10-20", end: "2025-10-26" }],
  ["thisWeek", "2025-10-29", { start: "2025-10-27", end: "2025-10-29" }],
  ["thisMonth", "2025-10-29", { start: "2025-10-01", end: "2025-10-29" }],
  ["lastMonth", "2025-10-29", { start: "2025-09-01", end: "2025-09-30" }],
  ["lastWeek", "2025-10-27", { start: "2025-10-20", end: "2025-10-26" }], // Monday
  ["thisWeek", "2025-10-27", { start: "2025-10-27", end: "2025-10-27" }], // Monday: one day
  ["lastWeek", "2025-10-26", { start: "2025-10-13", end: "2025-10-19" }], // Sunday
  ["lastWeek", "2026-01-01", { start: "2025-12-22", end: "2025-12-28" }], // year boundary
  ["lastMonth", "2026-01-10", { start: "2025-12-01", end: "2025-12-31" }],
  ["lastMonth", "2024-03-05", { start: "2024-02-01", end: "2024-02-29" }], // leap year
];

for (const [preset, today, expected] of PRESET_CASES) {
  test(`preset ${preset} with today=${today} -> ${expected.start}..${expected.end}`, async () => {
    const r = expectSuccess(
      await executeTool("ordersByDay", { preset }, { loader: loaderFor(syntheticParsed(baseRows)), today }),
    );
    assert.deepEqual(r.range, expected);
    assert.equal(r.meta.rangeSource, "preset");
    assert.equal(r.meta.preset, preset);
  });
}

test("every tool accepts every preset", async () => {
  for (const name of TOOL_NAMES) {
    for (const preset of ["thisWeek", "lastWeek", "thisMonth", "lastMonth", "last30Days", "allTime"]) {
      expectSuccess(await run(name, { preset }));
    }
  }
});

test("preset combined with start and/or end is rejected", async () => {
  expectFailure(await run("salesByDay", { preset: "lastWeek", start: "2025-10-20", end: "2025-10-26" }), "conflicting_range_inputs");
  expectFailure(await run("salesByDay", { preset: "lastWeek", start: "2025-10-20" }), "conflicting_range_inputs");
  expectFailure(await run("salesByDay", { preset: "lastWeek", end: "2025-10-26" }), "conflicting_range_inputs");
  expectFailure(await run("salesByDay", { preset: "lastWeek", start: "garbage", end: null }), "conflicting_range_inputs");
});

test("unknown preset names are rejected", async () => {
  for (const preset of ["today", "yesterday", "LASTWEEK", "last_week", "", "constructor", "__proto__", 5, true]) {
    expectFailure(await run("salesByDay", { preset }), "invalid_preset");
  }
});

test("an invalid `today` option fails safely instead of throwing", async () => {
  const r = await executeTool("salesByDay", { preset: "lastWeek" }, { loader: loaderFor(syntheticParsed(baseRows)), today: "not-a-date" });
  expectFailure(r, "invalid_range");
});

// ---------------------------------------------------------------------------
// D. Maximum range
// ---------------------------------------------------------------------------
section("D. Maximum range (MAX_RANGE_DAYS)");

test("a range of exactly MAX_RANGE_DAYS days is accepted", async () => {
  const start = "2020-01-01";
  const end = addDays(start, MAX_RANGE_DAYS - 1);
  const r = expectSuccess(await run("ordersByDay", { start, end }));
  assert.equal((r.data as ReturnType<typeof ordersByDay>).length, MAX_RANGE_DAYS);
});

test("a range of MAX_RANGE_DAYS + 1 days is rejected", async () => {
  const start = "2020-01-01";
  const end = addDays(start, MAX_RANGE_DAYS);
  expectFailure(await run("ordersByDay", { start, end }), "range_too_large");
  for (const name of TOOL_NAMES) expectFailure(await run(name, { start, end }), "range_too_large");
});

test("range-too-large is rejected before the CSV is loaded", async () => {
  const loader = forbiddenLoader();
  const r = await executeTool("salesByDay", { start: "2000-01-01", end: "2025-12-31" }, { loader });
  expectFailure(r, "range_too_large");
});

// ---------------------------------------------------------------------------
// E. topProductsByRevenue limit
// ---------------------------------------------------------------------------
section("E. Top-product limits");

const manyParsed = () => syntheticParsed(manyProducts);

test("default limit is 10 (omitted and null)", async () => {
  for (const args of [{ start: "2025-10-20", end: "2025-10-26" }, { start: "2025-10-20", end: "2025-10-26", limit: null }]) {
    const r = expectSuccess(await run("topProductsByRevenue", args, manyParsed()));
    assert.equal((r.data as ReturnType<typeof topProductsByRevenue>).length, 10);
  }
});

test("explicit limits are honoured", async () => {
  const r = expectSuccess(await run("topProductsByRevenue", { start: "2025-10-20", end: "2025-10-26", limit: 3 }, manyParsed()));
  const data = r.data as ReturnType<typeof topProductsByRevenue>;
  assert.equal(data.length, 3);
  assert.deepEqual(data.map((p) => p.rank), [1, 2, 3]);
  assert.deepEqual(data.map((p) => p.productId), ["P00", "P01", "P02"]);
});

test("limit 1 and limit 100 are accepted; 100 returns all 14 synthetic products", async () => {
  expectSuccess(await run("topProductsByRevenue", { start: "2025-10-20", end: "2025-10-26", limit: 1 }, manyParsed()));
  const r = expectSuccess(await run("topProductsByRevenue", { start: "2025-10-20", end: "2025-10-26", limit: 100 }, manyParsed()));
  assert.equal((r.data as ReturnType<typeof topProductsByRevenue>).length, 14);
});

test("invalid limits are rejected", async () => {
  for (const limit of [0, -1, 101, 1000, 1.5, "5", "ten", true, NaN, Infinity, {}, []]) {
    expectFailure(await run("topProductsByRevenue", { start: "2025-10-20", end: "2025-10-26", limit }), "invalid_limit");
  }
});

test("invalid limits are rejected before the CSV is loaded", async () => {
  const loader = forbiddenLoader();
  const r = await executeTool("topProductsByRevenue", { preset: "lastWeek", limit: 101 }, { loader, today: FIXED_TODAY });
  expectFailure(r, "invalid_limit");
});

// ---------------------------------------------------------------------------
// F. Unsupported metrics
// ---------------------------------------------------------------------------
section("F. Unsupported metric detection");

const UNSUPPORTED_PHRASES: Array<[string, string]> = [
  ["What was my ROAS last month?", "roas"],
  ["roas", "roas"],
  ["Show return on ad spend", "roas"],
  ["what's my ad spend on Meta this month", "roas"],
  ["What is the customer lifetime value?", "customer_lifetime_value"],
  ["average CLV by cohort", "customer_lifetime_value"],
  ["what's our LTV", "customer_lifetime_value"],
  ["What is our customer acquisition cost?", "customer_acquisition_cost"],
  ["calculate CAC for October", "customer_acquisition_cost"],
  ["What is my profit margin?", "profit_margin"],
  ["show gross margin by product", "profit_margin"],
  ["How much profit did we make?", "profit_margin"],
  ["What are my inventory levels?", "inventory_levels"],
  ["which products are low on stock levels", "inventory_levels"],
  ["How much inventory do we have left?", "inventory_levels"],
  ["how many fleece vests do i have left in stock", "inventory_levels"],
  ["Which marketing channel drove sales? marketing attribution please", "marketing_attribution"],
  ["Give me attribution by campaign", "marketing_attribution"],
];

for (const [text, id] of UNSUPPORTED_PHRASES) {
  test(`flags unsupported: "${text}"`, () => {
    const found = findUnsupportedMetric(text);
    assert.notEqual(found, null);
    assert.equal(found?.id, id);
    assert.ok((found?.message ?? "").includes("not available"));
  });
}

const SUPPORTED_PHRASES = [
  "What were my sales by day last week?",
  "How many orders did I get yesterday?",
  "What is my average order value this month?",
  "Which products were returned last week?",
  "Show my top 5 products by revenue",
  "Compare sales between October 20 and October 26",
  "What is my repeat customer rate?",
  "How many repeat buyers do we have?",
  "how many ppl bought twice in october",
  "return rate on boots lately?",
  "",
];

for (const text of SUPPORTED_PHRASES) {
  test(`does not flag supported question: "${text}"`, () => {
    assert.equal(findUnsupportedMetric(text), null);
  });
}

test("non-string input to findUnsupportedMetric returns null instead of throwing", () => {
  assert.equal(findUnsupportedMetric(undefined as unknown as string), null);
  assert.equal(findUnsupportedMetric(42 as unknown as string), null);
});

test("the unsupported-metric message lists the supported metrics and invents nothing", () => {
  const found = findUnsupportedMetric("what is my ROAS");
  assert.ok(found);
  for (const phrase of [
    "average order value",
    "orders by day",
    "product sales and returns",
    "repeat customers",
    "returns by product",
    "sales by channel",
    "sales by day",
    "top products by revenue",
  ]) {
    assert.ok(found.message.includes(phrase), phrase);
  }
  assert.doesNotMatch(found.message, /\d/);
});

// ---------------------------------------------------------------------------
// G. Request-scoped caching
// ---------------------------------------------------------------------------
section("G. Request-scoped CSV loading");

test("one request loader loads once across several tool calls", async () => {
  let loads = 0;
  const parsed = syntheticParsed(baseRows);
  const loader = createRequestLoader(async () => {
    loads++;
    return parsed;
  });
  for (const name of TOOL_NAMES) {
    expectSuccess(await executeTool(name, { start: "2025-10-20", end: "2025-10-26" }, { loader, today: FIXED_TODAY }));
  }
  assert.equal(loads, 1);
});

test("concurrent tool calls in one request share a single in-flight load", async () => {
  let loads = 0;
  const parsed = syntheticParsed(baseRows);
  const loader = createRequestLoader(async () => {
    loads++;
    await new Promise((r) => setTimeout(r, 10));
    return parsed;
  });
  const results = await Promise.all(
    TOOL_NAMES.map((n) => executeTool(n, { start: "2025-10-20", end: "2025-10-26" }, { loader })),
  );
  assert.ok(results.every((r) => r.ok));
  assert.equal(loads, 1);
});

test("the loader returns the same promise object each time", () => {
  const loader = createRequestLoader(async () => syntheticParsed(baseRows));
  assert.equal(loader(), loader());
});

test("two loaders (two requests) do NOT share data", async () => {
  let loads = 0;
  const make = () =>
    createRequestLoader(async () => {
      loads++;
      return syntheticParsed(baseRows);
    });
  const a = make();
  const b = make();
  await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader: a });
  await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader: b });
  assert.equal(loads, 2);
});

test("loading is not triggered by invalid input, unknown tools or unsupported args", async () => {
  let loads = 0;
  const loader = createRequestLoader(async () => {
    loads++;
    return syntheticParsed(baseRows);
  });
  await executeTool("salesByDay", { start: "bad", end: "bad" }, { loader });
  await executeTool("salesByDay", { preset: "lastWeek", start: "2025-10-20", end: "2025-10-26" }, { loader });
  await executeTool("topProductsByRevenue", { preset: "lastWeek", limit: 500 }, { loader });
  await executeTool("constructor", {}, { loader });
  await executeTool("salesByDay", "{oops", { loader });
  assert.equal(loads, 0);
});

test("a load failure is cached for that request (no retry storm) but not for another request", async () => {
  let loads = 0;
  const failing = createRequestLoader(async () => {
    loads++;
    throw new Error("boom");
  });
  expectFailure(await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader: failing }), "data_unavailable");
  expectFailure(await executeTool("ordersByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader: failing }), "data_unavailable");
  assert.equal(loads, 1);
  const fresh = createRequestLoader(async () => syntheticParsed(baseRows));
  expectSuccess(await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader: fresh }));
});

test("a loader that throws synchronously is handled", async () => {
  const loader = createRequestLoader(() => {
    throw new Error("sync boom");
  });
  expectFailure(await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader }), "data_unavailable");
});

// ---------------------------------------------------------------------------
// H. Safe errors
// ---------------------------------------------------------------------------
section("H. Safe error handling");

const SECRET_PATH = "C:\\Users\\hp\\Desktop\\store-metrics\\data\\Store Order History, May to October 2025.csv";
const SECRET_KEY = "sk-or-v1-0123456789abcdef";

test("load errors never leak paths or secrets", async () => {
  const reported: unknown[] = [];
  const loader = createRequestLoader(async () => {
    throw new Error(`ENOENT: no such file or directory, open '${SECRET_PATH}' key=${SECRET_KEY}`);
  });
  const r = await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader, onInternalError: (e) => reported.push(e) });
  expectFailure(r, "data_unavailable");
  const text = JSON.stringify(r);
  for (const bad of ["Users", "Desktop", "store-metrics", ".csv", "ENOENT", "sk-or", SECRET_KEY, "data\\", "/data/"]) {
    assert.ok(!text.includes(bad), `error result must not contain "${bad}": ${text}`);
  }
  assert.equal(reported.length, 1, "the real cause is passed to the server-side hook");
});

test("a throwing onInternalError hook does not change the result", async () => {
  const loader = createRequestLoader(async () => {
    throw new Error("x");
  });
  const r = await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, {
    loader,
    onInternalError: () => {
      throw new Error("logger down");
    },
  });
  expectFailure(r, "data_unavailable");
});

test("the real default loader on a missing file returns a safe error (no path in the result)", async () => {
  const original = process.cwd();
  const emptyDir = mkdtempSync(path.join(tmpdir(), "tools-test-"));
  try {
    process.chdir(emptyDir);
    const r = await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" });
    expectFailure(r, "data_unavailable");
    const text = JSON.stringify(r);
    assert.ok(!text.includes(emptyDir), "must not contain the directory");
    assert.ok(!text.includes("tools-test-"), "must not contain the temp folder name");
    assert.ok(!/ENOENT|\.csv|Store Order History/.test(text), text);
  } finally {
    process.chdir(original);
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("every failure has the same shape", async () => {
  const failures = await Promise.all([
    run("salesByDay", {}),
    run("salesByDay", { start: "x", end: "y" }),
    run("nope", {}),
    run("topProductsByRevenue", { preset: "lastWeek", limit: 0 }),
    executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader: createRequestLoader(async () => { throw new Error("z"); }) }),
  ]);
  for (const f of failures) {
    assert.equal(f.ok, false);
    if (f.ok) continue;
    assert.deepEqual(Object.keys(f).sort(), ["error", "ok", "tool"]);
    assert.deepEqual(Object.keys(f.error).sort(), ["code", "message"]);
  }
});

test("every success has the same shape", async () => {
  for (const name of TOOL_NAMES) {
    const r = expectSuccess(await run(name, { start: "2025-10-20", end: "2025-10-26" }));
    assert.deepEqual(Object.keys(r).sort(), ["data", "meta", "ok", "range", "tool"]);
    assert.deepEqual(Object.keys(r.meta).sort(), ["dataIssueCount", "dateBasis", "preset", "rangeSource", "skippedRowCount"]);
    assert.equal(r.tool, name);
  }
});

test("executeTool never throws, even for hostile inputs", async () => {
  const hostile: unknown[] = [undefined, null, NaN, Symbol.iterator.toString(), { get preset(): string { throw new Error("getter"); } }, Object.create(null)];
  for (const args of hostile) {
    let result: ToolResult | undefined;
    try {
      result = await executeTool("salesByDay", args, { loader: loaderFor(syntheticParsed(baseRows)) });
    } catch {
      assert.fail("executeTool threw");
    }
    assert.ok(result);
    assert.equal(result.ok, false);
  }
});

test("parser-skipped rows are surfaced in meta so answers can mention them", async () => {
  const bad = parseOrderLines(`${csv(baseRows)}\n,X-1,2025-10-21,PZ,Bad,1,5.00,false,,`);
  assert.ok(bad.skippedRowCount >= 1);
  const r = expectSuccess(await run("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, bad));
  assert.equal(r.meta.skippedRowCount, bad.skippedRowCount);
  assert.ok(r.meta.dataIssueCount >= 1);
});

// ---------------------------------------------------------------------------
// I. Unknown tool names
// ---------------------------------------------------------------------------
section("I. Unknown tool names");

for (const name of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf", "prototype", "__defineGetter__", "", " salesByDay", "salesByDay ", "SALESBYDAY", "sales_by_day", "salesByDay\u0000", "roas", "a".repeat(5000)]) {
  test(`unknown tool name is rejected safely: ${JSON.stringify(name.length > 30 ? name.slice(0, 12) + "..." : name)}`, async () => {
    const loader = forbiddenLoader();
    const r = await executeTool(name, { start: "2025-10-20", end: "2025-10-26" }, { loader });
    expectFailure(r, "unknown_tool");
    if (!r.ok) {
      assert.equal(r.tool, null);
      assert.ok(r.error.message.length < 300, "must not echo the unbounded input");
    }
  });
}

test("non-string tool names are rejected safely", async () => {
  for (const name of [undefined, null, 5, {}, [], ["salesByDay"]]) {
    expectFailure(await executeTool(name as unknown as string, {}, { loader: forbiddenLoader() }), "unknown_tool");
  }
});

test("registry has no inherited keys", () => {
  assert.equal(Object.getPrototypeOf(toolRegistry), null);
  for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    assert.equal(key in toolRegistry, false, key);
  }
  assert.ok(Object.isFrozen(toolRegistry));
});

// ---------------------------------------------------------------------------
// J. Delegation to lib/metrics.ts (SYNTHETIC rows)
// ---------------------------------------------------------------------------
section("J. Tools delegate to lib/metrics.ts (synthetic rows)");

test("each tool returns exactly what the metric function returns", async () => {
  const parsed = syntheticParsed(baseRows);
  const range = WINDOW;
  const a = (name: string, extra: object = {}) => run(name, { start: range.start, end: range.end, ...extra }, parsed);
  assert.deepEqual(expectSuccess(await a("salesByDay")).data, salesByDay(parsed.lines, range));
  assert.deepEqual(expectSuccess(await a("ordersByDay")).data, ordersByDay(parsed.lines, range));
  assert.deepEqual(expectSuccess(await a("averageOrderValue")).data, averageOrderValue(parsed.lines, range));
  assert.deepEqual(expectSuccess(await a("returnsByProduct")).data, returnsByProduct(parsed.lines, range));
  assert.deepEqual(expectSuccess(await a("returnsByProduct", { groupBy: "reason" })).data, returnsByReason(parsed.lines, range));
  assert.deepEqual(expectSuccess(await a("salesByChannel")).data, salesByChannel(parsed.lines, range));
  assert.deepEqual(expectSuccess(await a("repeatCustomers")).data, repeatCustomers(parsed.lines, range));
  assert.deepEqual(expectSuccess(await a("topProductsByRevenue", { limit: 2 })).data, topProductsByRevenue(parsed.lines, range, 2));
});

test("returnsByProduct uses return_date; the other tools use order_date", async () => {
  const parsed = syntheticParsed(baseRows);
  // Window Oct 20-26: B1 (ordered Oct 2, returned Oct 21) IS a return; C1 (returned Oct 27) is NOT.
  const returns = expectSuccess(await run("returnsByProduct", { start: "2025-10-20", end: "2025-10-26" }, parsed));
  const data = returns.data as ReturnType<typeof returnsByProduct>;
  assert.equal(data.length, 1);
  assert.equal(data[0]?.productId, "PX");
  assert.equal(data[0]?.refundAmount, 20);
  assert.equal(returns.meta.dateBasis, "return_date");
  // Window Oct 2-2: B1 was ORDERED then, but nothing was RETURNED then.
  const early = expectSuccess(await run("returnsByProduct", { start: "2025-10-02", end: "2025-10-02" }, parsed));
  assert.deepEqual(early.data, []);
  // Sales for Oct 2 do include B1 because sales use order_date.
  const sales = expectSuccess(await run("salesByDay", { start: "2025-10-02", end: "2025-10-02" }, parsed));
  assert.deepEqual(sales.data, [{ date: "2025-10-02", sales: 20 }]);
  assert.equal(sales.meta.dateBasis, "order_date");
});

test("a multi-line order is counted once", async () => {
  const parsed = syntheticParsed(baseRows);
  const r = expectSuccess(await run("ordersByDay", { start: "2025-10-21", end: "2025-10-21" }, parsed));
  assert.deepEqual(r.data, [{ date: "2025-10-21", orders: 1 }]);
});

test("empty results are structured successes", async () => {
  const parsed = syntheticParsed(baseRows);
  const range = { start: "2024-01-01", end: "2024-01-07" };
  const aov = expectSuccess(await run("averageOrderValue", range, parsed)).data as ReturnType<typeof averageOrderValue>;
  assert.equal(aov.averageOrderValue, null);
  assert.equal(aov.orderCount, 0);
  assert.deepEqual(expectSuccess(await run("returnsByProduct", range, parsed)).data, []);
  assert.deepEqual(expectSuccess(await run("topProductsByRevenue", range, parsed)).data, []);
  assert.equal((expectSuccess(await run("salesByDay", range, parsed)).data as ReturnType<typeof salesByDay>).length, 7);
  const empty = syntheticParsed([]);
  assert.deepEqual(expectSuccess(await run("returnsByProduct", WINDOW, empty)).data, []);
});

// ---------------------------------------------------------------------------
// K. REAL CSV golden values, October 20-26, 2025
// ---------------------------------------------------------------------------
section("K. Real CSV: October 20-26, 2025 golden values");

let realCache: Promise<ParseResult | null> | null = null;
const realData = (): Promise<ParseResult | null> => {
  realCache ??= existsSync(path.join(process.cwd(), DEFAULT_CSV_PATH)) ? loadOrderLines() : Promise.resolve(null);
  return realCache;
};

const realTest = (name: string, fn: (loader: ReturnType<typeof createRequestLoader>) => Promise<void>) =>
  test(name, async () => {
    const real = await realData();
    if (real === null) return "skip";
    await fn(createRequestLoader(async () => real));
    return undefined;
  });

realTest("real CSV: salesByDay Oct 20-26", async (loader) => {
  const r = expectSuccess(await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader }));
  const data = r.data as ReturnType<typeof salesByDay>;
  assert.deepEqual(data.map((d) => d.date), ["2025-10-20", "2025-10-21", "2025-10-22", "2025-10-23", "2025-10-24", "2025-10-25", "2025-10-26"]);
  const expected: Record<string, number> = { "2025-10-21": 159.0, "2025-10-23": 238.5, "2025-10-25": 72.0, "2025-10-26": 74.0 };
  for (const d of data) assert.equal(cents(d.sales), cents(expected[d.date] ?? 0), d.date);
});

realTest("real CSV: ordersByDay Oct 20-26", async (loader) => {
  const r = expectSuccess(await executeTool("ordersByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader }));
  const data = r.data as ReturnType<typeof ordersByDay>;
  const expected: Record<string, number> = { "2025-10-21": 1, "2025-10-23": 1, "2025-10-25": 1, "2025-10-26": 1 };
  for (const d of data) assert.equal(d.orders, expected[d.date] ?? 0, d.date);
});

realTest("real CSV: averageOrderValue Oct 20-26", async (loader) => {
  const r = expectSuccess(await executeTool("averageOrderValue", { start: "2025-10-20", end: "2025-10-26" }, { loader }));
  const d = r.data as ReturnType<typeof averageOrderValue>;
  assert.equal(cents(d.totalSales), 54350);
  assert.equal(d.orderCount, 4);
  assert.equal(d.averageOrderValue, 135.88);
});

realTest("real CSV: topProductsByRevenue Oct 20-26", async (loader) => {
  const r = expectSuccess(await executeTool("topProductsByRevenue", { start: "2025-10-20", end: "2025-10-26", limit: 5 }, { loader }));
  const d = r.data as ReturnType<typeof topProductsByRevenue>;
  assert.deepEqual(
    d.map((p) => [p.productTitle, cents(p.revenue)]),
    [
      ["Alpine Down Parka", 19710],
      ["Northridge Insulated Jacket", 15900],
      ["Utility Chino", 7400],
      ["Wool Beanie", 7200],
      ["Leather Gloves", 4140],
    ],
  );
  assert.deepEqual(d.map((p) => p.rank), [1, 2, 3, 4, 5]);
});

realTest("real CSV: returnsByProduct Oct 20-26 (filtered by return_date)", async (loader) => {
  const r = expectSuccess(await executeTool("returnsByProduct", { start: "2025-10-20", end: "2025-10-26" }, { loader }));
  const d = r.data as ReturnType<typeof returnsByProduct>;
  assert.deepEqual(
    d.map((p) => [p.productTitle, p.returnedLineItems, cents(p.refundAmount)]),
    [
      ["Alpine Down Parka", 3, 65700],
      ["Northridge Insulated Jacket", 1, 13515],
    ],
  );
  assert.equal(r.meta.dateBasis, "return_date");
});

realTest("real CSV: lastWeek preset on 2025-10-29 matches the explicit Oct 20-26 results", async (loader) => {
  for (const name of TOOL_NAMES) {
    const viaPreset = expectSuccess(await executeTool(name, { preset: "lastWeek" }, { loader, today: FIXED_TODAY }));
    const viaDates = expectSuccess(await executeTool(name, { start: "2025-10-20", end: "2025-10-26" }, { loader }));
    assert.deepEqual(viaPreset.range, WINDOW);
    assert.deepEqual(viaPreset.data, viaDates.data, name);
  }
});

realTest("real CSV: parsing reports no skipped rows", async (loader) => {
  const r = expectSuccess(await executeTool("salesByDay", { start: "2025-10-20", end: "2025-10-26" }, { loader }));
  assert.equal(r.meta.skippedRowCount, 0);
  assert.equal(r.meta.dataIssueCount, 0);
});

// ---------------------------------------------------------------------------
// L. REAL CSV: filters, repeat customers, channel split, return reasons
// ---------------------------------------------------------------------------
section("L. Real CSV: Acceptance Question filters & new metrics");

realTest("real CSV: online store filter for last 30 days (AQ-01)", async (loader) => {
  const r = expectSuccess(
    await executeTool(
      "salesByDay",
      { start: "2025-09-27", end: "2025-10-26", channel: "Online Store" },
      { loader },
    ),
  );
  const total = (r.data as ReturnType<typeof salesByDay>).reduce((s, d) => s + cents(d.sales), 0);
  // Online Store orders in 2025-09-27..2025-10-26: Oct 2 (243), Oct 7 (219), Oct 11 (159), Oct 15 (212.40), Oct 21 (159), Oct 23 (238.50) = 1230.90
  assert.equal(total, 123090);
});

realTest("real CSV: jackets category filter on returns and sales last week (AQ-03, AQ-05)", async (loader) => {
  const ret = expectSuccess(
    await executeTool("returnsByProduct", { preset: "lastWeek", category: "Jackets" }, { loader, today: FIXED_TODAY }),
  );
  const rData = ret.data as ReturnType<typeof returnsByProduct>;
  assert.deepEqual(
    rData.map((p) => [p.productTitle, p.returnedLineItems]),
    [
      ["Alpine Down Parka", 3],
      ["Northridge Insulated Jacket", 1],
    ],
  );
  const sales = expectSuccess(
    await executeTool("salesByDay", { preset: "lastWeek", category: "Jackets" }, { loader, today: FIXED_TODAY }),
  );
  const sTotal = (sales.data as ReturnType<typeof salesByDay>).reduce((s, d) => s + cents(d.sales), 0);
  // Oct 21 Northridge Insulated Jacket ($159) + Oct 23 Alpine Down Parka ($197.10) = $356.10
  assert.equal(sTotal, 35610);
});

realTest("real CSV: hoodies / boots / September jakets return empty covered arrays without crashing (AQ-06, AQ-12, AQ-16)", async (loader) => {
  const hoodies = expectSuccess(
    await executeTool("topProductsByRevenue", { start: "2025-08-01", end: "2025-08-31", limit: 5, category: "Hoodies" }, { loader }),
  );
  assert.deepEqual(hoodies.data, []);

  const boots = expectSuccess(
    await executeTool("returnsByProduct", { preset: "allTime", category: "Boots" }, { loader, today: "2025-10-27" }),
  );
  assert.deepEqual(boots.data, []);

  const sepJackets = expectSuccess(
    await executeTool(
      "returnsByProduct",
      { start: "2025-09-01", end: "2025-09-30", category: "jakets", groupBy: "reason" },
      { loader },
    ),
  );
  assert.deepEqual(sepJackets.data, []);
});

realTest("real CSV: repeatCustomers covers October multi-order, summer trend, beanies, and share (AQ-04, AQ-10, AQ-14, AQ-18)", async (loader) => {
  const full = expectSuccess(
    await executeTool("repeatCustomers", { preset: "allTime" }, { loader, today: "2025-10-27" }),
  );
  const f = full.data as ReturnType<typeof repeatCustomers>;
  assert.equal(f.totalOrders, 20);
  assert.equal(f.repeatOrders, 8);
  assert.equal(f.newOrders, 12);
  assert.equal(f.repeatOrderSharePct, 40);
  assert.equal(f.byMonth.map((m) => m.repeatOrders).join(","), "0,1,0,1,1,5");

  const oct = expectSuccess(
    await executeTool("repeatCustomers", { start: "2025-10-01", end: "2025-10-27" }, { loader }),
  );
  const o = oct.data as ReturnType<typeof repeatCustomers>;
  assert.equal(o.repeatOrders, 5);
  assert.equal(o.repeatCustomerCount, 4);
  assert.equal(o.multiOrderCustomersInRange, 1);

  const beanies = expectSuccess(
    await executeTool("repeatCustomers", { preset: "allTime", category: "Beanies, Scarves" }, { loader, today: "2025-10-27" }),
  );
  const b = beanies.data as ReturnType<typeof repeatCustomers>;
  assert.equal(b.totalOrders, 2);
  assert.equal(b.repeatOrders, 1);
  assert.equal(b.repeatOrderSharePct, 50);
});

realTest("real CSV: sweaters filter and POS vs Online Store channel split (AQ-15, AQ-17)", async (loader) => {
  const sweaters = expectSuccess(
    await executeTool("topProductsByRevenue", { preset: "allTime", category: "Sweaters" }, { loader, today: "2025-10-27" }),
  );
  const sw = sweaters.data as ReturnType<typeof topProductsByRevenue>;
  assert.equal(sw[0]?.productTitle, "Merino Crew Sweater");

  const split = expectSuccess(
    await executeTool("salesByChannel", { preset: "allTime", channel: "Point of Sale, Online Store" }, { loader, today: "2025-10-27" }),
  );
  const ch = split.data as ReturnType<typeof salesByChannel>;
  assert.deepEqual(ch.map((c) => c.channel), ["Online Store", "Point of Sale"]);
});

realTest("lenient mode applies defaultRange and normalizes snake_case presets", async (loader) => {
  const def = expectSuccess(
    await executeTool(
      "returnsByProduct",
      {},
      { loader, today: "2025-10-27", defaultRange: { start: "2025-05-01", end: "2025-10-27" }, lenient: true },
    ),
  );
  assert.deepEqual(def.range, { start: "2025-05-01", end: "2025-10-27" });

  const norm = expectSuccess(
    await executeTool("salesByDay", { preset: "last_week", limit: null }, { loader, today: FIXED_TODAY, lenient: true }),
  );
  assert.deepEqual(norm.range, WINDOW);

  const sentinels = expectSuccess(
    await executeTool(
      "salesByDay",
      { preset: "lastWeek", start: "null", end: "null", channel: "all channels", category: "none" },
      { loader, today: FIXED_TODAY, lenient: true },
    ),
  );
  assert.equal((sentinels.data as ReturnType<typeof salesByDay>).reduce((s, d) => s + cents(d.sales), 0), 54350);

  const winterJackets = expectSuccess(
    await executeTool(
      "returnsByProduct",
      { preset: "lastWeek", channel: "null", category: "winter" },
      { loader, today: FIXED_TODAY, lenient: true },
    ),
  );
  assert.deepEqual(
    (winterJackets.data as ReturnType<typeof returnsByProduct>).map((p) => p.productTitle),
    ["Alpine Down Parka", "Northridge Insulated Jacket"],
  );
});

realTest("real CSV: productSalesAndReturns joins sales and returns per product for lastWeek and allTime", async (loader) => {
  const lastWeek = expectSuccess(
    await executeTool("productSalesAndReturns", { preset: "lastWeek" }, { loader, today: FIXED_TODAY }),
  );
  const rows = lastWeek.data as ProductSalesAndReturnsRow[];
  assert.equal(rows[0]?.productTitle, "Alpine Down Parka");
  assert.equal(rows[0]?.sales, 197.1);
  assert.equal(rows[0]?.refundAmount, 657);
  assert.equal(rows[0]?.returnedLineItems, 3);
  assert.equal(rows[0]?.netSales, -459.9);
  assert.equal(rows[1]?.productTitle, "Northridge Insulated Jacket");
  assert.equal(rows[1]?.sales, 159);
  assert.equal(rows[1]?.refundAmount, 135.15);
  assert.equal(rows[1]?.netSales, 23.85);

  const all = expectSuccess(
    await executeTool("productSalesAndReturns", { preset: "allTime", limit: 3 }, { loader, today: "2025-10-27" }),
  );
  const top3 = all.data as ProductSalesAndReturnsRow[];
  assert.equal(top3.length, 3);
  assert.deepEqual(
    top3.map((r) => [r.productTitle, r.sales, r.refundAmount, r.netSales]),
    [
      ["Alpine Down Parka", 854.1, 657, 197.1],
      ["Northridge Insulated Jacket", 596.25, 263.94, 332.31],
      ["Selvedge Slim Jeans", 436.6, 0, 436.6],
    ],
  );
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  let pass = 0;
  let fail = 0;
  let skip = 0;
  let last = "";
  for (const c of cases) {
    if (c.section !== last) {
      console.log(`\n${c.section}`);
      last = c.section;
    }
    let outcome: Outcome = "pass";
    let detail = "";
    try {
      const v = await c.fn();
      if (v === "skip") outcome = "skip";
    } catch (error) {
      outcome = "fail";
      detail = error instanceof Error ? error.message : String(error);
    }
    if (outcome === "pass") pass++;
    else if (outcome === "skip") skip++;
    else fail++;
    const tag = outcome === "pass" ? "PASS" : outcome === "skip" ? "SKIP" : "FAIL";
    console.log(`  ${tag}  ${c.name}`);
    if (detail) console.log(`        ${detail.split("\n").join("\n        ")}`);
  }

  const realMissing = (await realData()) === null;
  console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped, ${cases.length} total`);
  if (realMissing) {
    console.log(
      "NOTE: the real CSV was not found, so section K (golden values) was SKIPPED. " +
        "Run from the project root with the CSV in data/ to execute it.",
    );
  }
  process.exit(fail > 0 ? 1 : 0);
}

void main();
