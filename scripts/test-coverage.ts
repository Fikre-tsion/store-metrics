/**
 * scripts/test-coverage.ts
 *
 * Tests the dataset reference date, the coverage guard, chart payloads and the
 * stream protocol. No network, no model.
 */

import assert from "node:assert/strict";
import { getDatasetConfig, DEFAULT_DATASET_AS_OF, DEFAULT_COVERAGE_START } from "../lib/dataset";
import { resolveRange } from "../lib/metrics";
import { assessCoverage, guardToolResult, RETURN_CAVEAT } from "../lib/coverage";
import type { AcceptedToolResult } from "../lib/coverage";
import { buildChartPayload } from "../lib/chart-data";
import { createRequestLoader, executeTool } from "../lib/tools";
import { createSseParser, encodeSseEvent } from "../lib/stream-protocol";
import type { StreamEvent } from "../lib/stream-protocol";

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(error);
  }
}

const AS_OF = "2025-10-27";
const WINDOW = { start: "2025-05-01", end: AS_OF };
const LAST_WEEK = { preset: "lastWeek", start: null, end: null };

const raw = (tool: string, basis: string, start: string, end: string, data: unknown) => ({
  ok: true,
  tool,
  range: { start, end },
  meta: { dateBasis: basis },
  data,
});

const loader = createRequestLoader();

async function run(tool: string, args: Record<string, unknown>, today = AS_OF) {
  const result = await executeTool(tool, JSON.stringify(args), { loader, today });
  return guardToolResult(result, tool, WINDOW);
}

async function chart(tool: string, args: Record<string, unknown>) {
  const outcome = await run(tool, args);
  assert.ok(outcome.accepted, `${tool} was not accepted`);
  const payload = buildChartPayload(outcome.accepted, "t");
  assert.ok(payload, `${tool} produced no chart`);
  return payload;
}

async function main(): Promise<void> {
  console.log("\nCoverage, chart and protocol tests\n");

  // ---- dataset reference date -------------------------------------------

  await test("dataset defaults are 2025-05-01 to 2025-10-27", () => {
    assert.equal(DEFAULT_DATASET_AS_OF, "2025-10-27");
    assert.equal(DEFAULT_COVERAGE_START, "2025-05-01");
    assert.deepEqual(getDatasetConfig({}), {
      asOf: "2025-10-27",
      coverageStart: "2025-05-01",
      coverageEnd: "2025-10-27",
    });
  });

  await test("dataset reference date is configurable", () => {
    const config = getDatasetConfig({ DATASET_AS_OF: "2025-10-31", DATASET_COVERAGE_START: "2025-06-01" });
    assert.deepEqual(config, { asOf: "2025-10-31", coverageStart: "2025-06-01", coverageEnd: "2025-10-31" });
  });

  await test("invalid dataset settings fall back to the defaults", () => {
    assert.equal(getDatasetConfig({ DATASET_AS_OF: "not-a-date" }).asOf, "2025-10-27");
    assert.equal(getDatasetConfig({ DATASET_AS_OF: "2025-02-30" }).asOf, "2025-10-27");
    assert.equal(getDatasetConfig({ DATASET_AS_OF: "" }).asOf, "2025-10-27");
    assert.equal(getDatasetConfig({ DATASET_COVERAGE_START: "garbage" }).coverageStart, "2025-05-01");
    // a start after the end is not a window
    assert.equal(getDatasetConfig({ DATASET_COVERAGE_START: "2026-01-01" }).coverageStart, "2025-05-01");
  });

  await test("presets resolve against the dataset reference date", () => {
    assert.deepEqual(resolveRange("lastWeek", AS_OF), { start: "2025-10-20", end: "2025-10-26" });
    assert.deepEqual(resolveRange("thisWeek", AS_OF), { start: "2025-10-27", end: "2025-10-27" });
    assert.deepEqual(resolveRange("thisMonth", AS_OF), { start: "2025-10-01", end: "2025-10-27" });
    assert.deepEqual(resolveRange("lastMonth", AS_OF), { start: "2025-09-01", end: "2025-09-30" });
  });

  await test("presets resolved against the real December 2026 date fall outside the data", () => {
    for (const preset of ["thisWeek", "lastWeek", "thisMonth", "lastMonth"] as const) {
      const range = resolveRange(preset, "2026-12-05");
      assert.equal(assessCoverage(range, WINDOW, "order_date").status, "outside", preset);
      assert.equal(assessCoverage(range, WINDOW, "return_date").status, "outside", preset);
    }
  });

  // ---- coverage assessment ----------------------------------------------

  await test("coverage: inside, edges inclusive, partial and outside", () => {
    const a = (start: string, end: string, basis: "order_date" | "return_date" = "order_date") =>
      assessCoverage({ start, end }, WINDOW, basis);

    assert.equal(a("2025-10-20", "2025-10-26").status, "full");
    assert.equal(a("2025-05-01", "2025-10-27").status, "full");
    assert.equal(a("2025-10-27", "2025-10-27").status, "full");
    assert.equal(a("2025-05-01", "2025-05-01").status, "full");

    const after = a("2025-10-27", "2025-10-28");
    assert.equal(after.status, "partial");
    if (after.status === "partial") assert.deepEqual(after.effective, { start: "2025-10-27", end: "2025-10-27" });

    const before = a("2025-04-30", "2025-05-02");
    assert.equal(before.status, "partial");
    if (before.status === "partial") assert.deepEqual(before.effective, { start: "2025-05-01", end: "2025-05-02" });

    assert.equal(a("2025-10-28", "2025-11-03").status, "outside");
    assert.equal(a("2025-01-01", "2025-04-30").status, "outside");
  });

  await test("coverage messages say missing data is not zero, and name the date basis", () => {
    const orderOutside = assessCoverage({ start: "2026-01-01", end: "2026-01-07" }, WINDOW, "order_date");
    assert.equal(orderOutside.status, "outside");
    assert.match(orderOutside.status === "outside" ? orderOutside.message : "", /order dates/);
    assert.match(orderOutside.status === "outside" ? orderOutside.message : "", /missing data, not zero activity/);

    const returnOutside = assessCoverage({ start: "2026-01-01", end: "2026-01-07" }, WINDOW, "return_date");
    assert.match(returnOutside.status === "outside" ? returnOutside.message : "", /return dates/);

    const partial = assessCoverage({ start: "2025-10-26", end: "2025-10-30" }, WINDOW, "order_date");
    assert.match(partial.status === "partial" ? partial.message : "", /PARTIAL COVERAGE/);
  });

  // ---- guard ------------------------------------------------------------

  await test("guard passes tool failures through untouched and never accepts them", () => {
    const failure = { ok: false, tool: "salesByDay", error: { code: "invalid_arguments", message: "x" } };
    const outcome = guardToolResult(failure, "salesByDay", WINDOW);
    assert.equal(outcome.accepted, null);
    assert.deepEqual(outcome.payload, failure);
  });

  await test("guard rejects malformed tool results", () => {
    for (const bad of [null, "text", 42, { ok: true }, raw("salesByDay", "nope", "2025-10-01", "2025-10-02", []), raw("salesByDay", "order_date", "bad", "2025-10-02", [])]) {
      const outcome = guardToolResult(bad, "salesByDay", WINDOW);
      assert.equal(outcome.accepted, null);
      assert.equal((outcome.payload.error as { code: string }).code, "invalid_tool_result");
    }
  });

  await test("out-of-coverage results become a structured error, never zeros", () => {
    const outcome = guardToolResult(
      raw("salesByDay", "order_date", "2026-11-23", "2026-11-29", [{ date: "2026-11-23", sales: 0 }]),
      "salesByDay",
      WINDOW,
    );
    assert.equal(outcome.accepted, null);
    assert.equal(outcome.payload.ok, false);
    const error = outcome.payload.error as Record<string, unknown>;
    assert.equal(error.code, "outside_data_coverage");
    assert.deepEqual(error.requested_range, { start: "2026-11-23", end: "2026-11-29" });
    assert.deepEqual(error.dataset_coverage, WINDOW);
    assert.equal(error.date_basis, "order_date");
    assert.equal("data" in outcome.payload, false);
  });

  await test("returns are checked on return_date, not order_date", async () => {
    const outside = guardToolResult(raw("returnsByProduct", "return_date", "2026-03-01", "2026-03-07", []), "returnsByProduct", WINDOW);
    assert.equal(outside.accepted, null);
    assert.equal((outside.payload.error as { date_basis: string }).date_basis, "return_date");

    const real = await run("returnsByProduct", LAST_WEEK);
    assert.ok(real.accepted);
    assert.equal(real.accepted.dateBasis, "return_date");
    assert.deepEqual(real.accepted.range, { start: "2025-10-20", end: "2025-10-26" });
    assert.equal(real.payload.coverage_warning, RETURN_CAVEAT);
  });

  await test("a covered period with no activity is a real zero and says so", () => {
    const cases: Array<[string, string, unknown]> = [
      ["returnsByProduct", "return_date", []],
      ["topProductsByRevenue", "order_date", []],
      ["averageOrderValue", "order_date", { start: "2025-09-01", end: "2025-09-01", totalSales: 0, orderCount: 0, averageOrderValue: null }],
      ["salesByDay", "order_date", [{ date: "2025-09-01", sales: 0 }, { date: "2025-09-02", sales: 0 }]],
      ["ordersByDay", "order_date", [{ date: "2025-09-01", orders: 0 }]],
    ];
    for (const [tool, basis, data] of cases) {
      const outcome = guardToolResult(raw(tool, basis, "2025-09-01", "2025-09-02", data), tool, WINDOW);
      assert.ok(outcome.accepted, tool);
      assert.match(String(outcome.payload.coverage_note), /real result/, tool);
    }
    const active = guardToolResult(raw("salesByDay", "order_date", "2025-09-01", "2025-09-01", [{ date: "2025-09-01", sales: 5 }]), "salesByDay", WINDOW);
    assert.equal("coverage_note" in active.payload, false);
  });

  await test("partial coverage trims daily series instead of zero-filling past the data", () => {
    const sales = guardToolResult(
      raw("salesByDay", "order_date", "2025-10-26", "2025-10-29", [
        { date: "2025-10-26", sales: 74 },
        { date: "2025-10-27", sales: 10 },
        { date: "2025-10-28", sales: 0 },
        { date: "2025-10-29", sales: 0 },
      ]),
      "salesByDay",
      WINDOW,
    );
    assert.deepEqual((sales.payload.data as Array<{ date: string }>).map((r) => r.date), ["2025-10-26", "2025-10-27"]);
    assert.deepEqual(sales.payload.range, { start: "2025-10-26", end: "2025-10-27" });
    assert.deepEqual(sales.payload.requested_range, { start: "2025-10-26", end: "2025-10-29" });
    assert.match(String(sales.payload.coverage_warning), /PARTIAL COVERAGE/);
    assert.equal(sales.accepted?.coverage, "partial");

    const orders = guardToolResult(
      raw("ordersByDay", "order_date", "2025-10-27", "2025-10-28", [{ date: "2025-10-27", orders: 1 }, { date: "2025-10-28", orders: 0 }]),
      "ordersByDay",
      WINDOW,
    );
    assert.equal((orders.payload.data as unknown[]).length, 1);

    const aov = guardToolResult(
      raw("averageOrderValue", "order_date", "2025-10-26", "2025-10-30", { start: "2025-10-26", end: "2025-10-30", totalSales: 84, orderCount: 2, averageOrderValue: 42 }),
      "averageOrderValue",
      WINDOW,
    );
    const aovData = aov.payload.data as { start: string; end: string };
    assert.deepEqual([aovData.start, aovData.end], ["2025-10-26", "2025-10-27"]);
  });

  // ---- chart payloads: golden values from the real CSV -------------------

  await test("sales chart: Oct 20-26 totals $543.50 over 7 days", async () => {
    const payload = await chart("salesByDay", LAST_WEEK);
    assert.equal(payload.type, "line");
    if (payload.type !== "line") return;
    assert.equal(payload.points.length, 7);
    assert.equal(Math.round(payload.points.reduce((s, p) => s + p.y, 0) * 100) / 100, 543.5);
    assert.equal(payload.valueFormat, "currency");
    assert.equal(payload.empty, false);
    assert.deepEqual(payload.range, { start: "2025-10-20", end: "2025-10-26" });
  });

  await test("orders chart: Oct 20-26 has 4 orders as a count column chart", async () => {
    const payload = await chart("ordersByDay", LAST_WEEK);
    assert.equal(payload.type, "bar");
    assert.equal(payload.valueFormat, "count");
    if (payload.type === "bar") assert.equal(payload.points.reduce((s, p) => s + p.y, 0), 4);
  });

  await test("AOV chart: $135.88 on $543.50 and 4 orders", async () => {
    const payload = await chart("averageOrderValue", LAST_WEEK);
    assert.equal(payload.type, "kpi");
    if (payload.type === "kpi") assert.deepEqual(payload.items.map((i) => i.value), [135.88, 543.5, 4]);
  });

  await test("top products chart is a ranked horizontal bar list", async () => {
    const payload = await chart("topProductsByRevenue", { ...LAST_WEEK, limit: null });
    assert.equal(payload.type, "hbar");
    if (payload.type !== "hbar") return;
    assert.ok(payload.rows.length > 0);
    const values = payload.rows.map((r) => r.value);
    assert.deepEqual([...values].sort((a, b) => b - a), values);
  });

  await test("returns chart: P-1001 $657 over 3 line items, P-1002 $135.15 over 1", async () => {
    const payload = await chart("returnsByProduct", LAST_WEEK);
    assert.equal(payload.type, "hbar");
    if (payload.type !== "hbar") return;
    assert.deepEqual(
      payload.rows.map((r) => [r.value, r.detail]),
      [[657, "3 returned line items"], [135.15, "1 returned line item"]],
    );
    assert.equal(payload.dateBasis, "return_date");
  });

  await test("reorder chart: productSalesAndReturns builds paired bars with negative net on Parka last week", async () => {
    const payload = await chart("productSalesAndReturns", LAST_WEEK);
    assert.equal(payload.type, "paired_bar");
    if (payload.type !== "paired_bar") return;
    assert.equal(payload.rows[0]?.label, "Alpine Down Parka");
    assert.equal(payload.rows[0]?.primaryValue, 197.1);
    assert.equal(payload.rows[0]?.secondaryValue, 657);
    assert.ok(payload.rows[0]?.detail.includes("Net -$459.90"));
    assert.ok(payload.rows[0]?.detail.includes("3 returns"));
  });

  await test("covered-but-empty returns chart is flagged empty with a clear message", async () => {
    const payload = await chart("returnsByProduct", { preset: null, start: "2025-09-01", end: "2025-09-07" });
    assert.equal(payload.empty, true);
    assert.match(payload.emptyMessage ?? "", /covered by the dataset/);
  });

  await test("partial coverage chart is flagged partial and trimmed", async () => {
    const payload = await chart("salesByDay", { preset: null, start: "2025-10-26", end: "2025-10-29" });
    assert.equal(payload.coverage, "partial");
    assert.deepEqual(payload.requestedRange, { start: "2025-10-26", end: "2025-10-29" });
    assert.deepEqual(payload.range, { start: "2025-10-26", end: "2025-10-27" });
    if (payload.type === "line") assert.equal(payload.points.length, 2);
  });

  await test("failed, unsupported and out-of-coverage queries never produce a chart", async () => {
    const outside = await run("salesByDay", { preset: null, start: "2026-11-23", end: "2026-11-29" });
    assert.equal(outside.accepted, null);
    const invalid = await run("salesByDay", { preset: null, start: "nope", end: "2025-10-01" });
    assert.equal(invalid.accepted, null);
    const unknownTool = await run("profitByDay", LAST_WEEK);
    assert.equal(unknownTool.accepted, null);
  });

  await test("malformed data is rejected rather than charted", () => {
    const base: Omit<AcceptedToolResult, "tool" | "data"> = {
      range: { start: "2025-10-01", end: "2025-10-01" },
      requestedRange: { start: "2025-10-01", end: "2025-10-01" },
      dateBasis: "order_date",
      coverage: "full",
      coverageNote: null,
    };
    const bad: Array<[AcceptedToolResult["tool"], unknown]> = [
      ["salesByDay", [{ date: "2025-10-01", sales: "x" }]],
      ["salesByDay", [{ date: "2025-10-01", sales: Number.NaN }]],
      ["salesByDay", "not an array"],
      ["ordersByDay", [{ date: "bad", orders: 1 }]],
      ["topProductsByRevenue", [{ productTitle: "", revenue: 1, unitsSold: 1, orderCount: 1 }]],
      ["returnsByProduct", [{ productTitle: "A", refundAmount: "1", returnedLineItems: 1 }]],
      ["productSalesAndReturns", [{ productTitle: "A", sales: "bad", refundAmount: 1, unitsSold: 1, returnedLineItems: 1, netSales: 0 }]],
      ["averageOrderValue", { totalSales: 1, orderCount: 1, averageOrderValue: "2" }],
    ];
    for (const [tool, data] of bad) {
      assert.equal(buildChartPayload({ ...base, tool, data }, "t"), null, `${tool} ${JSON.stringify(data)}`);
    }
    assert.equal(buildChartPayload({ ...base, tool: "profitByDay" as AcceptedToolResult["tool"], data: [] }, "t"), null);
  });

  // ---- stream protocol ---------------------------------------------------

  const sample: StreamEvent[] = [
    { type: "meta", dataset: { asOf: "2025-10-27", coverageStart: "2025-05-01", coverageEnd: "2025-10-27" } },
    { type: "text", delta: "line one\nline two \"quoted\" é ✓" },
    { type: "error", code: "upstream_error", message: "Try again." },
    { type: "done" },
  ];

  await test("stream protocol round-trips at any chunk size", () => {
    const wire = sample.map(encodeSseEvent).join("");
    for (const size of [1, 2, 3, 7, 64, 100_000]) {
      const got: StreamEvent[] = [];
      const parser = createSseParser((event) => got.push(event));
      for (let i = 0; i < wire.length; i += size) parser.push(wire.slice(i, i + size));
      parser.end();
      assert.deepEqual(got, sample, `chunk size ${size}`);
    }
  });

  await test("stream protocol keeps every data field on a single line", () => {
    const encoded = encodeSseEvent({ type: "text", delta: "a\nb\r\nc" });
    assert.equal(encoded.split("\n").filter((l) => l.startsWith("data:")).length, 1);
    assert.ok(encoded.endsWith("\n\n"));
  });

  await test("stream parser ignores comments, unknown events, bad JSON and bad shapes", () => {
    const got: StreamEvent[] = [];
    const parser = createSseParser((event) => got.push(event));
    parser.push(": keep-alive\n\n");
    parser.push('event: mystery\ndata: {"x":1}\n\n');
    parser.push("event: text\ndata: {not json}\n\n");
    parser.push('event: text\ndata: {"delta":5}\n\n');
    parser.push("event: done\r\ndata: {}\r\n\r\n");
    parser.end();
    assert.deepEqual(got, [{ type: "done" }]);
  });

  await test("stream parser flushes a final unterminated event on end()", () => {
    const got: StreamEvent[] = [];
    const parser = createSseParser((event) => got.push(event));
    parser.push('event: text\ndata: {"delta":"tail"}');
    assert.equal(got.length, 0);
    parser.end();
    assert.deepEqual(got, [{ type: "text", delta: "tail" }]);
  });

  console.log("\n------------------------------");
  console.log(`Passed: ${passed}`);
  console.log(`Failed: ${failed}`);
  console.log(`Total:  ${passed + failed}`);
  console.log("------------------------------\n");

  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
