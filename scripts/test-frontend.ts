/**
 * scripts/test-frontend.ts
 *
 * Tests the browser-side code without a browser: server-side rendering of the
 * page and every chart, the stream client, the message state transitions, and
 * a full run of the real server handler into the real client code.
 *
 * NOT covered here (needs a real browser): clicking, typing, Enter to send,
 * Stop, Try again, scrolling and the responsive layout.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChatApp } from "../components/chat-app";
import { ChartCard, formatLongDate, formatRange, formatValue } from "../components/charts";
import { handleChatRequest } from "../lib/chat";
import { buildChartPayload } from "../lib/chart-data";
import type { ChartPayload } from "../lib/chart-data";
import { guardToolResult } from "../lib/coverage";
import { createRequestLoader, executeTool } from "../lib/tools";
import {
  ChatClientError,
  MAX_MESSAGE_CHARS,
  MAX_REQUEST_MESSAGES,
  applyStreamEvent,
  buildRequestMessages,
  describeError,
  failMessage,
  isRetryable,
  newId,
  streamChat,
} from "../lib/chat-client";
import type { UIMessage } from "../lib/chat-client";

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

const DATASET = { asOf: "2025-10-27", coverageStart: "2025-05-01", coverageEnd: "2025-10-27" };
const WINDOW = { start: DATASET.coverageStart, end: DATASET.coverageEnd };
const LAST_WEEK = { preset: "lastWeek", start: null, end: null };
const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const loader = createRequestLoader();

async function chartFor(tool: string, args: Record<string, unknown>): Promise<ChartPayload> {
  const result = await executeTool(tool, JSON.stringify(args), { loader, today: DATASET.asOf });
  const outcome = guardToolResult(result, tool, WINDOW);
  assert.ok(outcome.accepted, `${tool} was not accepted`);
  const chart = buildChartPayload(outcome.accepted, "t");
  assert.ok(chart, `${tool} produced no chart`);
  return chart;
}

const render = (chart: ChartPayload) => renderToStaticMarkup(createElement(ChartCard, { chart }));

const message = (
  role: "user" | "assistant",
  content: string,
  status: UIMessage["status"] = "done",
): UIMessage => ({ id: newId(), role, content, charts: [], status });

function sseResponse(parts: string[]): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const part of parts) {
          controller.enqueue(encoder.encode(part));
          await sleep(5);
        }
        controller.close();
      },
    }),
    { status: 200, headers: { "Content-Type": "text/event-stream" } },
  );
}

const sseLine = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

async function main(): Promise<void> {
  console.log("\nFrontend tests\n");

  // ---- source safety ------------------------------------------------------

  await test("client code has no unsafe HTML, browser storage or secret references", () => {
    for (const file of ["components/chat-app.tsx", "components/charts.tsx", "lib/chat-client.ts"]) {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      assert.equal(/dangerouslySetInnerHTML|\.innerHTML|eval\(|localStorage|sessionStorage|OPENROUTER|process\.env/.test(source), false, file);
    }
  });

  await test("the browser bundle only reaches browser-safe modules", () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const importPattern = /^\s*(?:import|export)\s+(?!type\b)(?:[^;]*?\bfrom\s+)?["']([^"']+)["']/gm;
    const resolve = (specifier: string, from: string): string | null => {
      const base = specifier.startsWith("@/")
        ? path.join(root, specifier.slice(2))
        : specifier.startsWith(".")
          ? path.resolve(path.dirname(from), specifier)
          : null;
      if (!base) return null;
      for (const extension of ["", ".ts", ".tsx"]) {
        if (existsSync(base + extension)) return base + extension;
      }
      return null;
    };

    const visited = new Set<string>();
    const packages = new Set<string>();
    const queue = [path.join(root, "components/chat-app.tsx")];

    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (visited.has(file)) continue;
      visited.add(file);
      for (const match of readFileSync(file, "utf8").matchAll(importPattern)) {
        const resolved = resolve(match[1], file);
        if (resolved) queue.push(resolved);
        else packages.add(match[1]);
      }
    }

    const files = [...visited].map((f) => path.relative(root, f).split(path.sep).join("/"));
    const serverOnly = files.filter((f) =>
      /^lib\/(metrics|tools|chat|coverage|dataset|request-guard)\.ts$/.test(f),
    );
    assert.deepEqual(serverOnly, [], `server-only modules in the browser bundle: ${serverOnly}`);
    assert.deepEqual(
      [...packages].filter((p) => p.startsWith("node:") || ["fs", "path", "crypto"].includes(p)),
      [],
    );
    assert.ok(files.includes("lib/chat-client.ts") && files.includes("components/charts.tsx"));
  });

  // ---- page ---------------------------------------------------------------

  await test("first screen shows branding, coverage banner, six suggestions and a labelled input", () => {
    const html = renderToStaticMarkup(createElement(ChatApp, { dataset: DATASET }));
    for (const expected of [
      "Store Metrics",
      "What would you like to know?",
      "What were my sales last week?",
      "Show my orders by day.",
      "What is my average order value?",
      "Which products generated the most revenue?",
      "Which products were returned?",
      "Compare sales between October 20 and October 26.",
      "May 1, 2025 to October 27, 2025",
      "measured from October 27, 2025, not from today",
      'for="question"',
      "Clear conversation",
      "Enter to send, Shift+Enter for a new line.",
    ]) {
      assert.ok(html.includes(expected), `missing: ${expected}`);
    }
    assert.equal((html.match(/<li><button/g) ?? []).length, 6);
    assert.match(html, /<button[^>]*disabled[^>]*>Clear conversation/);
    assert.match(html, /<button[^>]*disabled[^>]*>Send/);
  });

  await test("the coverage banner follows the dataset it is given", () => {
    const html = renderToStaticMarkup(
      createElement(ChatApp, { dataset: { asOf: "2025-10-31", coverageStart: "2025-06-01", coverageEnd: "2025-10-31" } }),
    );
    assert.ok(html.includes("June 1, 2025 to October 31, 2025"));
    assert.ok(html.includes("measured from October 31, 2025"));
  });

  // ---- charts -------------------------------------------------------------

  await test("sales line chart shows the golden total, range, basis, a path and an accessible table", async () => {
    const html = render(await chartFor("salesByDay", LAST_WEEK));
    for (const expected of ["role=\"img\"", "Total $543.50", "Oct 20 – Oct 26, 2025", "by order date", "<path", "<table class=\"sr-only\"", "<caption>"]) {
      assert.ok(html.includes(expected), `missing: ${expected}`);
    }
    assert.equal(html.includes("NaN"), false);
  });

  await test("orders column chart renders bars with a count total", async () => {
    const html = render(await chartFor("ordersByDay", LAST_WEEK));
    assert.ok(html.includes("Column chart") && html.includes("<rect") && html.includes("Total 4."));
    assert.equal(html.includes("NaN"), false);
  });

  await test("AOV renders as KPI cards with the golden values", async () => {
    const html = render(await chartFor("averageOrderValue", LAST_WEEK));
    assert.ok(html.includes("$135.88") && html.includes("$543.50") && html.includes(">4<"));
    assert.ok(html.includes("Average order value") && html.includes("Total sales") && html.includes("Orders"));
  });

  await test("top products render as a ranked horizontal bar list", async () => {
    const html = render(await chartFor("topProductsByRevenue", { ...LAST_WEEK, limit: null }));
    assert.ok(html.includes("<ol") && html.includes("units") && html.includes("by order date"));
  });

  await test("returns render the golden products, amounts and return-date basis", async () => {
    const html = render(await chartFor("returnsByProduct", LAST_WEEK));
    for (const expected of ["Alpine Down Parka", "$657.00", "3 returned line items", "Northridge Insulated Jacket", "$135.15", "1 returned line item", "by return date"]) {
      assert.ok(html.includes(expected), `missing: ${expected}`);
    }
  });

  await test("repeatCustomers and salesByChannel render cleanly without crashes", async () => {
    const repSummary = render(await chartFor("repeatCustomers", { preset: "allTime", view: "summary" }));
    assert.ok(repSummary.includes("Repeat customer orders") && repSummary.includes("40% of orders"));

    const repTrend = render(await chartFor("repeatCustomers", { preset: "allTime", view: "trend" }));
    assert.ok(repTrend.includes("<svg") && repTrend.includes("Oct 2025"));
    assert.equal(repTrend.includes("NaN") || repTrend.includes("Invalid"), false);

    const ch = render(await chartFor("salesByChannel", { preset: "allTime", channel: "Point of Sale, Online Store" }));
    assert.ok(ch.includes("Online Store") && ch.includes("Point of Sale"));

    const reorder = render(await chartFor("productSalesAndReturns", LAST_WEEK));
    for (const expected of [
      "Product sales vs. returns (reorder view)",
      "Sales (order date)",
      "Returns (return date)",
      "Alpine Down Parka",
      "$197.10",
      "$657.00",
      "Net -$459.90",
    ]) {
      assert.ok(reorder.includes(expected), `missing: ${expected}`);
    }
    assert.equal(reorder.includes("NaN") || reorder.includes("Infinity"), false);
  });

  await test("a covered period with no activity shows the empty message and no chart", async () => {
    const html = render(await chartFor("returnsByProduct", { preset: null, start: "2025-09-01", end: "2025-09-07" }));
    assert.ok(html.includes("No returns were recorded in this period"));
    assert.equal(html.includes("<ol"), false);
    assert.equal(html.includes("<svg"), false);
  });

  await test("partial coverage shows a visible note naming the requested and available range", async () => {
    const html = render(await chartFor("salesByDay", { preset: null, start: "2025-10-26", end: "2025-10-29" }));
    assert.ok(html.includes('role="note"') && html.includes("Partial data"));
    assert.ok(html.includes("October 27, 2025"));
    assert.ok(html.includes("Oct 26 – Oct 29, 2025"));
  });

  await test("charts stay well-formed for one day, many days and large values", () => {
    const base = {
      id: "t",
      tool: "salesByDay" as const,
      title: "Sales by day",
      range: { start: "2025-05-01", end: "2025-09-27" },
      requestedRange: { start: "2025-05-01", end: "2025-09-27" },
      dateBasis: "order_date" as const,
      coverage: "full" as const,
      coverageNote: null,
      empty: false,
      emptyMessage: null,
      valueFormat: "currency" as const,
    };
    const day = (i: number) => new Date(Date.UTC(2025, 4, 1 + i)).toISOString().slice(0, 10);

    const one = render({ ...base, type: "line", points: [{ x: "2025-05-01", y: 12.5 }] });
    const many = render({ ...base, type: "line", points: Array.from({ length: 150 }, (_, i) => ({ x: day(i), y: (i % 9) * 1234.56 })) });
    const huge = render({ ...base, type: "line", points: [{ x: "2025-05-01", y: 9_876_543.21 }, { x: "2025-05-02", y: 0 }] });
    const bars = render({ ...base, type: "bar", valueFormat: "count", points: Array.from({ length: 40 }, (_, i) => ({ x: day(i), y: i % 4 })) });

    for (const html of [one, many, huge, bars]) {
      assert.ok(html.includes("<svg"));
      assert.equal(html.includes("NaN") || html.includes("Infinity"), false);
    }
    assert.ok(huge.includes("$9,876,543.21") || huge.includes("$10,000,000"));
  });

  await test("formatting helpers use US dollars and unambiguous dates", () => {
    assert.equal(formatValue(135.88, "currency"), "$135.88");
    assert.equal(formatValue(1234.5, "currency"), "$1,234.50");
    assert.equal(formatValue(1234, "count"), "1,234");
    assert.equal(formatRange({ start: "2025-10-27", end: "2025-10-27" }), "Oct 27, 2025");
    assert.equal(formatRange({ start: "2025-10-20", end: "2025-10-26" }), "Oct 20 – Oct 26, 2025");
    assert.equal(formatRange({ start: "2024-12-30", end: "2025-01-02" }), "Dec 30, 2024 – Jan 2, 2025");
    assert.equal(formatLongDate("2025-10-27"), "October 27, 2025");
  });

  // ---- request building ---------------------------------------------------

  await test("request messages leave out failed and empty replies and cut long messages", () => {
    const built = buildRequestMessages([
      message("user", "first question"),
      message("assistant", "this one failed", "error"),
      message("assistant", "", "streaming"),
      message("assistant", "stopped but useful", "stopped"),
      message("user", "x".repeat(MAX_MESSAGE_CHARS + 500)),
    ]);
    assert.deepEqual(built.map((m) => m.role), ["user", "assistant", "user"]);
    assert.equal(built[0].content, "first question");
    assert.equal(built[2].content.length, MAX_MESSAGE_CHARS);
  });

  await test("request messages keep only the most recent ones the server accepts", () => {
    const many = Array.from({ length: 30 }, (_, i) => message("user", `m${i}`));
    const built = buildRequestMessages(many);
    assert.equal(built.length, MAX_REQUEST_MESSAGES);
    assert.equal(built[built.length - 1].content, "m29");
    assert.equal(MAX_REQUEST_MESSAGES, 20);
    assert.equal(MAX_MESSAGE_CHARS, 4000);
  });

  // ---- stream client -------------------------------------------------------

  await test("the stream client reads events as they arrive, including ones split across chunks", async () => {
    const seen: string[] = [];
    await streamChat({
      messages: [{ role: "user", content: "hi" }],
      onEvent: (event) => seen.push(event.type),
      fetchImpl: (async () => sseResponse([
        'event: text\ndata: {"delta":"a"}\n\nevent: te',
        'xt\ndata: {"delta":"b"}\n\nevent: done\ndata: {}\n\n',
      ])) as typeof fetch,
    });
    assert.deepEqual(seen, ["text", "text", "done"]);
  });

  await test("the stream client sends the documented request", async () => {
    let captured: { url: string; init: RequestInit } | null = null;
    await streamChat({
      messages: [{ role: "user", content: "hi" }],
      onEvent: () => undefined,
      fetchImpl: (async (url: unknown, init: RequestInit) => {
        captured = { url: String(url), init };
        return sseResponse(["event: done\ndata: {}\n\n"]);
      }) as typeof fetch,
    });
    assert.ok(captured);
    const { url, init } = captured as { url: string; init: RequestInit };
    assert.equal(url, "/api/chat");
    assert.equal(init.method, "POST");
    assert.equal((init.headers as Record<string, string>)["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(init.body as string), { messages: [{ role: "user", content: "hi" }] });
  });

  await test("an error event ends the stream normally so the message can show it", async () => {
    let state = message("assistant", "", "streaming");
    await streamChat({
      messages: [],
      onEvent: (event) => { state = applyStreamEvent(state, event); },
      fetchImpl: (async () => sseResponse(['event: text\ndata: {"delta":"Partial. "}\n\n', 'event: error\ndata: {"code":"upstream_timeout","message":"Too slow."}\n\n'])) as typeof fetch,
    });
    assert.equal(state.status, "error");
    assert.equal(state.content, "Partial. ");
    assert.deepEqual(state.error, { code: "upstream_timeout", message: "Too slow." });
  });

  await test("a stream that ends without done or error is reported as interrupted", async () => {
    await assert.rejects(
      streamChat({
        messages: [],
        onEvent: () => undefined,
        fetchImpl: (async () => sseResponse(['event: text\ndata: {"delta":"a"}\n\n'])) as typeof fetch,
      }),
      (error: unknown) => error instanceof ChatClientError && error.code === "stream_incomplete",
    );
  });

  await test("HTTP errors become friendly, coded errors", async () => {
    const attempt = (response: Response) =>
      streamChat({ messages: [], onEvent: () => undefined, fetchImpl: (async () => response) as typeof fetch });

    await assert.rejects(attempt(Response.json({ error: { code: "rate_limited", message: "x" } }, { status: 429 })),
      (e: unknown) => e instanceof ChatClientError && e.code === "rate_limited" && e.status === 429 && /wait a moment/.test(e.message));
    await assert.rejects(attempt(Response.json({ error: { code: "missing_configuration", message: "x" } }, { status: 503 })),
      (e: unknown) => e instanceof ChatClientError && e.code === "missing_configuration" && /not configured/.test(e.message));
    await assert.rejects(attempt(Response.json({ error: { code: "upstream_timeout", message: "Server says: slow." } }, { status: 502 })),
      (e: unknown) => e instanceof ChatClientError && e.code === "upstream_timeout" && e.message === "Server says: slow.");
    await assert.rejects(attempt(new Response("<html>gateway</html>", { status: 500 })),
      (e: unknown) => e instanceof ChatClientError && e.code === "http_500" && !e.message.includes("<html>"));
    await assert.rejects(attempt(new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } })),
      (e: unknown) => e instanceof ChatClientError && e.code === "bad_response");
  });

  await test("a network failure is a friendly error and an abort stays an abort", async () => {
    await assert.rejects(
      streamChat({ messages: [], onEvent: () => undefined, fetchImpl: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch }),
      (e: unknown) => e instanceof ChatClientError && e.code === "network",
    );

    const controller = new AbortController();
    const pending = streamChat({
      messages: [],
      signal: controller.signal,
      onEvent: () => undefined,
      fetchImpl: ((_url: unknown, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        })) as typeof fetch,
    });
    controller.abort();
    await assert.rejects(pending, (e: unknown) => (e as Error).name === "AbortError");
  });

  // ---- message state -------------------------------------------------------

  await test("message state transitions: text appends, charts accumulate, done and error are terminal", async () => {
    let state = message("assistant", "", "streaming");
    state = applyStreamEvent(state, { type: "meta", dataset: DATASET });
    assert.equal(state.content, "");
    state = applyStreamEvent(state, { type: "text", delta: "Hello " });
    state = applyStreamEvent(state, { type: "text", delta: "world" });
    state = applyStreamEvent(state, { type: "data", chart: await chartFor("averageOrderValue", LAST_WEEK) });
    assert.equal(state.content, "Hello world");
    assert.equal(state.charts.length, 1);
    assert.equal(state.status, "streaming");
    state = applyStreamEvent(state, { type: "done" });
    assert.equal(state.status, "done");

    const failedState = applyStreamEvent(message("assistant", "x", "streaming"), { type: "error", code: "c", message: "m" });
    assert.equal(failedState.status, "error");
    assert.equal(applyStreamEvent(failedState, { type: "done" }).status, "error", "done must not hide an error");
  });

  await test("stopping keeps the partial answer and failing records a retryable error", () => {
    const partial = { ...message("assistant", "Partial answer", "streaming") };
    const stopped = failMessage(partial, new DOMException("aborted", "AbortError"));
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.content, "Partial answer");

    const errored = failMessage(partial, new ChatClientError("network", "Couldn't reach the server."));
    assert.equal(errored.status, "error");
    assert.equal(errored.content, "Partial answer");
    assert.equal(errored.error?.code, "network");

    assert.deepEqual(describeError(new Error("secret internals")), { code: "unknown", message: "Something went wrong. Please try again." });
    assert.equal(isRetryable("upstream_timeout"), true);
    assert.equal(isRetryable("rate_limited"), true);
    assert.equal(isRetryable("missing_configuration"), false);
    assert.equal(isRetryable("forbidden_origin"), false);
  });

  await test("message ids are unique", () => {
    assert.equal(new Set(Array.from({ length: 200 }, () => newId())).size, 200);
  });

  // ---- end to end ------------------------------------------------------------

  await test("end to end: the real server stream drives the real client state and renders the chart", async () => {
    let round = 0;
    const fakeOpenRouter = (async () =>
      round++ === 0
        ? sseResponse([
            sseLine({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "averageOrderValue", arguments: '{"preset":"lastWeek",' } }] } }] }),
            sseLine({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"start":null,"end":null}' } }] } }] }),
            sseLine({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
          ])
        : sseResponse([
            sseLine({ choices: [{ delta: { content: "Your average order value " } }] }),
            sseLine({ choices: [{ delta: { content: "was $135.88." } }] }),
            sseLine({ choices: [{ delta: {}, finish_reason: "stop" }] }),
            "data: [DONE]\n\n",
          ])) as typeof fetch;

    let state = message("assistant", "", "streaming");
    const order: string[] = [];
    await streamChat({
      messages: [{ role: "user", content: "What is my average order value last week?" }],
      onEvent: (event) => {
        order.push(event.type);
        state = applyStreamEvent(state, event);
      },
      fetchImpl: (async (_url: unknown, init: RequestInit) =>
        handleChatRequest(
          new Request("http://localhost/api/chat", { method: "POST", body: init.body as string, signal: init.signal ?? undefined }),
          { env: { OPENROUTER_API_KEY: "key", OPENROUTER_MODEL: "model" }, fetch: fakeOpenRouter },
        )) as typeof fetch,
    });

    assert.equal(state.status, "done");
    assert.equal(state.content, "Your average order value was $135.88.");
    assert.equal(state.charts.length, 1);
    assert.equal(order[0], "meta");
    assert.equal(order[order.length - 1], "done");
    assert.ok(order.indexOf("data") < order.indexOf("text"));
    assert.ok(render(state.charts[0]).includes("$135.88"));
  });

  await test("end to end: productSalesAndReturns streams paired_bar chart with Alpine Down Parka reorder metrics", async () => {
    let round = 0;
    const fakeOpenRouter = (async () =>
      round++ === 0
        ? sseResponse([
            sseLine({ choices: [{ delta: { tool_calls: [{ index: 0, id: "r1", type: "function", function: { name: "productSalesAndReturns", arguments: '{"preset":"lastWeek"}' } }] } }] }),
            sseLine({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
          ])
        : sseResponse([
            sseLine({ choices: [{ delta: { content: "Alpine Down Parka led last week's sales at $197.10 but recorded $657.00 in returns (3 returned line items, net -$459.90). Pause restocking Alpine Down Parka until return reasons are reviewed." } }] }),
            sseLine({ choices: [{ delta: {}, finish_reason: "stop" }] }),
            "data: [DONE]\n\n",
          ])) as typeof fetch;

    let state = message("assistant", "", "streaming");
    await streamChat({
      messages: [{ role: "user", content: "Compare product sales and returns side by side last week" }],
      onEvent: (event) => {
        state = applyStreamEvent(state, event);
      },
      fetchImpl: (async (_url: unknown, init: RequestInit) =>
        handleChatRequest(
          new Request("http://localhost/api/chat", { method: "POST", body: init.body as string, signal: init.signal ?? undefined }),
          { env: { OPENROUTER_API_KEY: "key", OPENROUTER_MODEL: "model" }, fetch: fakeOpenRouter },
        )) as typeof fetch,
    });

    assert.equal(state.status, "done");
    assert.equal(state.charts.length, 1);
    assert.equal(state.charts[0].type, "paired_bar");
    const html = render(state.charts[0]);
    for (const expected of [
      "Product sales vs. returns (reorder view)",
      "Alpine Down Parka",
      "$197.10",
      "$657.00",
      "Net -$459.90",
      "Northridge Insulated Jacket",
      "$159.00",
      "$135.15",
      "Net $23.85",
    ]) {
      assert.ok(html.includes(expected), `missing from e2e paired_bar HTML: ${expected}`);
    }
  });

  await test("end to end: a server-side failure reaches the client as a coded error state", async () => {
    let state = message("assistant", "", "streaming");
    try {
      await streamChat({
        messages: [{ role: "user", content: "hello there" }],
        onEvent: () => undefined,
        fetchImpl: (async (_url: unknown, init: RequestInit) =>
          handleChatRequest(new Request("http://localhost/api/chat", { method: "POST", body: init.body as string }), { env: {} })) as typeof fetch,
      });
    } catch (error) {
      state = failMessage(state, error);
    }
    assert.equal(state.status, "error");
    assert.equal(state.error?.code, "missing_configuration");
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
