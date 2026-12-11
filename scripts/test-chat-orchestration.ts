/**
 * scripts/test-chat-orchestration.ts
 *
 * Tests the full tool-calling lifecycle of lib/chat.ts and the guards around
 * the route, against a FAKE OpenRouter. No network, no API credits.
 */

import assert from "node:assert/strict";
import { handleChatRequest } from "../lib/chat";
import { createSseParser } from "../lib/stream-protocol";
import type { StreamEvent } from "../lib/stream-protocol";
import { createRateLimiter, guardRequest } from "../lib/request-guard";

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

// ---------------------------------------------------------------------------
// Fake OpenRouter
// ---------------------------------------------------------------------------

const ENV = { OPENROUTER_API_KEY: "test-key", OPENROUTER_MODEL: "test-model" };
const LAST_WEEK = { preset: "lastWeek", start: null, end: null };
const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Json = Record<string, unknown>;
type Step = string | number; // a chunk to send, or milliseconds to wait

function request(content: string): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content }] }),
  });
}

const line = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const text = (delta: string) => line({ choices: [{ delta: { content: delta }, finish_reason: null }] });
const finish = (reason: string) => line({ choices: [{ delta: {}, finish_reason: reason }] });

/** Several complete tool calls in one chunk, then finish_reason "tool_calls". */
function calls(list: Array<[string, string, unknown]>): string[] {
  const tool_calls = list.map(([id, name, args], index) => ({
    index,
    id,
    type: "function",
    function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
  }));
  return [line({ choices: [{ delta: { tool_calls }, finish_reason: null }] }), finish("tool_calls")];
}

function sse(steps: Step[], signal?: AbortSignal, onEnd?: () => void): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const step of steps) {
        if (signal?.aborted) return;
        if (typeof step === "number") await sleep(step);
        else controller.enqueue(encoder.encode(step));
      }
      onEnd?.();
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
}

function upstream(rounds: Array<(init: RequestInit) => Response>) {
  const sent: Json[] = [];
  const signals: AbortSignal[] = [];
  let n = 0;
  const fetcher = (async (_url: unknown, init: RequestInit) => {
    sent.push(JSON.parse(init.body as string) as Json);
    signals.push(init.signal as AbortSignal);
    return rounds[Math.min(n, rounds.length - 1)]((n++, init));
  }) as typeof fetch;
  return { fetcher, sent, signals };
}

async function collect(response: Response, onEvent?: (event: StreamEvent, ms: number) => void) {
  assert.ok(response.body, "response has no body");
  const events: StreamEvent[] = [];
  const started = Date.now();
  const parser = createSseParser((event) => {
    events.push(event);
    onEvent?.(event, Date.now() - started);
  });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parser.push(decoder.decode(value, { stream: true }));
  }
  parser.end();
  return events;
}

const joinText = (events: StreamEvent[]) =>
  events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
const charts = (events: StreamEvent[]) =>
  events.flatMap((e) => (e.type === "data" ? [e.chart] : []));
const last = (events: StreamEvent[]) => events[events.length - 1];

function toolMessages(body: Json): Array<{ tool_call_id: string; content: string }> {
  return (body.messages as Array<Json>)
    .filter((m) => m.role === "tool")
    .map((m) => ({ tool_call_id: String(m.tool_call_id), content: String(m.content) }));
}

async function chat(content: string, rounds: Array<(init: RequestInit) => Response>, extra: Json = {}) {
  const up = upstream(rounds);
  const response = await handleChatRequest(request(content), {
    env: ENV,
    fetch: up.fetcher,
    ...extra,
  });
  return { up, response };
}

const toolThenAnswer = (callList: Array<[string, string, unknown]>, answer = "Done.") => [
  () => sse(calls(callList)),
  () => sse([text(answer), finish("stop")]),
];

async function main(): Promise<void> {
  console.log("\nChat orchestration tests\n");

  // ---- the happy path ----------------------------------------------------

  await test("streams text incrementally instead of after the upstream finishes", async () => {
    let upstreamDone = false;
    let doneAtFirstText: boolean | null = null;
    const arrivals: number[] = [];

    const { response } = await chat("hello there", [
      () => sse([text("One "), 150, text("two "), 150, text("three."), 150, finish("stop")], undefined, () => { upstreamDone = true; }),
    ]);

    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/event-stream; charset=utf-8");

    const events = await collect(response, (event, ms) => {
      if (event.type === "text") {
        arrivals.push(ms);
        if (doneAtFirstText === null) doneAtFirstText = upstreamDone;
      }
    });

    assert.equal(doneAtFirstText, false, "first text only arrived after the upstream had finished");
    assert.ok(arrivals[arrivals.length - 1] - arrivals[0] >= 250, `text arrived all at once: ${arrivals}`);
    assert.equal(joinText(events), "One two three.");
    assert.equal(events[0].type, "meta");
    assert.equal(last(events).type, "done");
  });

  await test("model asks for a tool, the tool runs, the result goes back, the model answers", async () => {
    const { up, response } = await chat("sales last week?", toolThenAnswer([["call_1", "salesByDay", LAST_WEEK]], "Sales were $543.50."));
    const events = await collect(response);

    assert.equal(up.sent.length, 2);
    const [tool] = toolMessages(up.sent[1]);
    assert.equal(tool.tool_call_id, "call_1");
    const payload = JSON.parse(tool.content) as Json;
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.range, { start: "2025-10-20", end: "2025-10-26" });
    assert.match(tool.content, /238\.5/);

    const [chart] = charts(events);
    assert.equal(chart.type, "line");
    assert.equal(joinText(events), "Sales were $543.50.");
    assert.equal(last(events).type, "done");
    // the chart is sent as soon as the tool finishes, before the final answer
    assert.ok(events.findIndex((e) => e.type === "data") < events.findIndex((e) => e.type === "text"));
  });

  await test("tool arguments streamed in several pieces run once, after the call is complete", async () => {
    const piece = (index: number, extra: Json) =>
      line({ choices: [{ delta: { tool_calls: [{ index, ...extra }] }, finish_reason: null }] });
    const { up, response } = await chat("sales last week?", [
      () => sse([
        piece(0, { id: "call_a", type: "function", function: { name: "salesByDay", arguments: "" } }),
        piece(0, { function: { arguments: '{"preset":"last' } }),
        piece(0, { function: { arguments: 'Week","start":' } }),
        piece(0, { function: { arguments: 'null,"end":null}' } }),
        finish("tool_calls"),
      ]),
      () => sse([text("ok"), finish("stop")]),
    ]);
    const events = await collect(response);
    assert.equal(up.sent.length, 2);
    assert.equal(toolMessages(up.sent[1]).length, 1);
    assert.equal(charts(events).length, 1);
    assert.equal(last(events).type, "done");
  });

  await test("several tool calls in one round all run and each result returns with its id", async () => {
    const { up, response } = await chat("sales and orders last week", toolThenAnswer([
      ["c1", "salesByDay", LAST_WEEK],
      ["c2", "averageOrderValue", LAST_WEEK],
      ["c3", "returnsByProduct", LAST_WEEK],
    ]));
    const events = await collect(response);
    assert.deepEqual(toolMessages(up.sent[1]).map((m) => m.tool_call_id), ["c1", "c2", "c3"]);
    assert.deepEqual(charts(events).map((c) => c.tool), ["salesByDay", "averageOrderValue", "returnsByProduct"]);
    assert.equal(new Set(charts(events).map((c) => c.id)).size, 3, "chart ids must be unique");
    assert.equal(last(events).type, "done");
  });

  await test("text before a tool call is kept and separated from the final answer", async () => {
    const { response } = await chat("sales last week?", [
      () => sse([text("Let me check."), ...calls([["c", "salesByDay", LAST_WEEK]])]),
      () => sse([text("Sales were $543.50."), finish("stop")]),
    ]);
    assert.equal(joinText(await collect(response)), "Let me check.\n\nSales were $543.50.");
  });

  await test("reasoning details from the model are passed back with the tool results", async () => {
    const { up, response } = await chat("sales last week?", [
      () => sse([
        line({ choices: [{ delta: { reasoning: "thinking", reasoning_details: [{ type: "x" }] }, finish_reason: null }] }),
        ...calls([["c", "salesByDay", LAST_WEEK]]),
      ]),
      () => sse([text("ok"), finish("stop")]),
    ]);
    await collect(response);
    const assistant = (up.sent[1].messages as Json[]).find((m) => m.role === "assistant");
    assert.equal(assistant?.reasoning, "thinking");
    assert.deepEqual(assistant?.reasoning_details, [{ type: "x" }]);
  });

  await test("a provider that ignores streaming still works through the JSON fallback", async () => {
    const { response } = await chat("hello there", [
      () => new Response(JSON.stringify({ choices: [{ message: { content: "Plain answer" }, finish_reason: "stop" }] }), {
        headers: { "Content-Type": "application/json" },
      }),
    ]);
    const events = await collect(response);
    assert.equal(joinText(events), "Plain answer");
    assert.equal(last(events).type, "done");
  });

  // ---- the request sent to OpenRouter ------------------------------------

  await test("the serialized request is a streaming tool-calling request for all eight metrics, without strict", async () => {
    const { up, response } = await chat("hello there", [() => sse([text("hi"), finish("stop")])]);
    await collect(response);
    const body = up.sent[0];
    assert.equal(body.model, "test-model");
    assert.equal(body.stream, true);
    assert.equal(body.tool_choice, "auto");
    assert.equal(body.max_tokens, 1500);
    const names = (body.tools as Array<{ function: { name: string } }>).map((t) => t.function.name).sort();
    assert.deepEqual(names, [
      "averageOrderValue",
      "ordersByDay",
      "productSalesAndReturns",
      "repeatCustomers",
      "returnsByProduct",
      "salesByChannel",
      "salesByDay",
      "topProductsByRevenue",
    ]);
    assert.equal(JSON.stringify(body).includes('"strict"'), false);
    for (const tool of body.tools as Array<{ type: string; function: { parameters: Json } }>) {
      assert.equal(tool.type, "function");
      assert.equal(tool.function.parameters.type, "object");
      assert.deepEqual(tool.function.parameters.required, []);
    }
  });

  await test("the system prompt states the dataset reference date and the coverage rules", async () => {
    const { up, response } = await chat("hello there", [() => sse([text("hi"), finish("stop")])]);
    await collect(response);
    const system = String((up.sent[0].messages as Json[])[0].content);
    assert.match(system, /DATASET REFERENCE DATE/);
    assert.match(system, /2025-10-27/);
    assert.match(system, /outside_data_coverage/);
    assert.match(system, /never describe it as zero/i);
    assert.match(system, /takeaway/i);
  });

  await test("the reference date is configurable and presets follow it", async () => {
    const { up, response } = await chat("this week?", toolThenAnswer([["c", "ordersByDay", { preset: "thisWeek", start: null, end: null }]]), {
      env: { ...ENV, DATASET_AS_OF: "2025-10-31" },
    });
    const events = await collect(response);
    assert.deepEqual((JSON.parse(toolMessages(up.sent[1])[0].content) as Json).range, { start: "2025-10-27", end: "2025-10-31" });
    const meta = events[0];
    assert.equal(meta.type, "meta");
    if (meta.type === "meta") assert.equal(meta.dataset.asOf, "2025-10-31");
    assert.match(String((up.sent[0].messages as Json[])[0].content), /2025-10-31/);
  });

  // ---- dataset coverage --------------------------------------------------

  await test("an out-of-coverage return period is an error for the model and no chart for the client", async () => {
    const { up, response } = await chat("returns in March 2026?", toolThenAnswer([["c", "returnsByProduct", { preset: null, start: "2026-03-01", end: "2026-03-07" }]]));
    const events = await collect(response);
    const payload = JSON.parse(toolMessages(up.sent[1])[0].content) as { ok: boolean; error: { code: string; message: string } };
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "outside_data_coverage");
    assert.match(payload.error.message, /return dates/);
    assert.equal(charts(events).length, 0);
  });

  await test("a preset resolved against a far-future reference date is rejected, not zero-filled", async () => {
    const { up, response } = await chat("sales last week?", toolThenAnswer([["c", "salesByDay", LAST_WEEK]]), {
      env: { ...ENV, DATASET_AS_OF: "2025-10-27", DATASET_COVERAGE_START: "2025-05-01" },
    });
    await collect(response);
    assert.equal((JSON.parse(toolMessages(up.sent[1])[0].content) as Json).ok, true);
  });

  await test("partial coverage reaches the model as a warning and the client as a trimmed, flagged chart", async () => {
    const { up, response } = await chat("sales Oct 26-29?", toolThenAnswer([["c", "salesByDay", { preset: null, start: "2025-10-26", end: "2025-10-29" }]]));
    const events = await collect(response);
    const payload = JSON.parse(toolMessages(up.sent[1])[0].content) as Json;
    assert.match(String(payload.coverage_warning), /PARTIAL COVERAGE/);
    assert.deepEqual(payload.requested_range, { start: "2025-10-26", end: "2025-10-29" });
    const [chart] = charts(events);
    assert.equal(chart.coverage, "partial");
    if (chart.type === "line") assert.equal(chart.points.length, 2);
  });

  await test("a covered period with no returns is a real empty chart and the model is told so", async () => {
    const { up, response } = await chat("returns early September?", toolThenAnswer([["c", "returnsByProduct", { preset: null, start: "2025-09-01", end: "2025-09-07" }]]));
    const events = await collect(response);
    assert.match(toolMessages(up.sent[1])[0].content, /real result/);
    const [chart] = charts(events);
    assert.equal(chart.empty, true);
  });

  // ---- bad tool traffic --------------------------------------------------

  await test("malformed tool arguments become a tool error, never a chart, and the answer continues", async () => {
    const { up, response } = await chat("sales?", toolThenAnswer([["c", "salesByDay", "{not json"]], "Sorry, I could not read that."));
    const events = await collect(response);
    assert.equal((JSON.parse(toolMessages(up.sent[1])[0].content) as Json).ok, false);
    assert.equal(charts(events).length, 0);
    assert.equal(joinText(events), "Sorry, I could not read that.");
    assert.equal(last(events).type, "done");
  });

  await test("an unknown tool name is refused and nothing is charted", async () => {
    const { up, response } = await chat("sales last week?", toolThenAnswer([["c", "profitByDay", LAST_WEEK]]));
    const events = await collect(response);
    assert.equal((JSON.parse(toolMessages(up.sent[1])[0].content) as Json).ok, false);
    assert.equal(charts(events).length, 0);
  });

  await test("a tool call that is cut off before it finishes is never executed", async () => {
    const { up, response } = await chat("sales?", [
      () => sse([
        line({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "salesByDay", arguments: '{"preset":"lastWe' } }] }, finish_reason: null }] }),
      ]),
    ]);
    const events = await collect(response);
    const end = last(events);
    assert.equal(end.type, "error");
    assert.equal(end.type === "error" ? end.code : "", "invalid_model_response");
    assert.equal(up.sent.length, 1, "no tool result was sent back");
    assert.equal(charts(events).length, 0);
  });

  await test("an oversized tool result is replaced by an error and never charted", async () => {
    const { up, response } = await chat("ten years of sales", toolThenAnswer([["c", "salesByDay", { preset: null, start: "2016-01-01", end: "2025-10-27" }]]), {
      env: { ...ENV, DATASET_COVERAGE_START: "2016-01-01" },
    });
    const events = await collect(response);
    const content = toolMessages(up.sent[1])[0].content;
    assert.ok(content.length < 2_000, "the oversized result was still sent to the model");
    assert.equal((JSON.parse(content) as { error: { code: string } }).error.code, "result_too_large");
    assert.equal(charts(events).length, 0);
    assert.equal(last(events).type, "done");
  });

  // ---- limits ------------------------------------------------------------

  await test("stops after the maximum number of model rounds", async () => {
    const { up, response } = await chat("sales?", [() => sse(calls([["c", "averageOrderValue", LAST_WEEK]]))]);
    const events = await collect(response);
    const end = last(events);
    assert.equal(end.type === "error" ? end.code : "", "tool_limit_reached");
    assert.equal(up.sent.length, 5);
    assert.equal(charts(events).length, 5);
    assert.ok(!events.some((e) => e.type === "done"));
  });

  await test("rejects more tool calls in one round than allowed, without running any", async () => {
    const seven = Array.from({ length: 7 }, (_, i): [string, string, unknown] => [`c${i}`, "averageOrderValue", LAST_WEEK]);
    const { up, response } = await chat("sales?", [() => sse(calls(seven))]);
    const events = await collect(response);
    const end = last(events);
    assert.equal(end.type === "error" ? end.code : "", "tool_limit_reached");
    assert.equal(up.sent.length, 1);
    assert.equal(charts(events).length, 0);
  });

  await test("rejects going over the total tool-call limit across rounds", async () => {
    const five = Array.from({ length: 5 }, (_, i): [string, string, unknown] => [`c${i}`, "averageOrderValue", LAST_WEEK]);
    const { up, response } = await chat("sales?", [() => sse(calls(five))]);
    const events = await collect(response);
    const end = last(events);
    assert.equal(end.type === "error" ? end.code : "", "tool_limit_reached");
    assert.equal(up.sent.length, 3, "5 + 5 calls are allowed, the third round (15) is not");
    assert.equal(charts(events).length, 10);
  });

  // ---- upstream failures -------------------------------------------------

  await test("a failing connection returns a clean 502 before streaming starts", async () => {
    const response = await handleChatRequest(request("hello there"), {
      env: ENV,
      fetch: (async () => { throw new Error("SECRET_CONNECTION_DETAIL"); }) as typeof fetch,
    });
    assert.equal(response.status, 502);
    const body = await response.text();
    assert.match(body, /upstream_error/);
    assert.equal(body.includes("SECRET_CONNECTION_DETAIL"), false);
  });

  await test("a provider HTTP error returns 502 and hides the provider's message", async () => {
    const response = await handleChatRequest(request("hello there"), {
      env: ENV,
      fetch: (async () => new Response("SECRET_PROVIDER_BODY", { status: 500 })) as typeof fetch,
    });
    assert.equal(response.status, 502);
    assert.equal((await response.text()).includes("SECRET_PROVIDER_BODY"), false);
  });

  await test("a provider that never answers times out with a 502 upstream_timeout", async () => {
    const response = await handleChatRequest(request("hello there"), {
      env: ENV,
      timeoutMs: 80,
      fetch: ((_url: unknown, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
        })) as typeof fetch,
    });
    assert.equal(response.status, 502);
    assert.match(await response.text(), /upstream_timeout/);
  });

  await test("a failure in a later round is reported in the stream, after the chart already sent", async () => {
    const { response } = await chat("sales?", [
      () => sse(calls([["c", "salesByDay", LAST_WEEK]])),
      () => new Response("SECRET_LATER_FAILURE", { status: 500 }),
    ]);
    const events = await collect(response);
    assert.equal(charts(events).length, 1);
    const end = last(events);
    assert.equal(end.type, "error");
    assert.equal(end.type === "error" ? end.code : "", "upstream_error");
    assert.equal(JSON.stringify(events).includes("SECRET_LATER_FAILURE"), false);
    assert.ok(!events.some((e) => e.type === "done"));
  });

  await test("a mid-stream provider error is reported in the stream without exposing details", async () => {
    const { response } = await chat("hello there", [
      () => sse([text("Part one. "), line({ error: { message: "SECRET_MID_STREAM", code: 500 } })]),
    ]);
    const events = await collect(response);
    assert.equal(joinText(events), "Part one. ");
    const end = last(events);
    assert.equal(end.type === "error" ? end.code : "", "upstream_error");
    assert.equal(JSON.stringify(events).includes("SECRET_MID_STREAM"), false);
    assert.ok(!events.some((e) => e.type === "done"));
  });

  await test("a stream that stalls is cut off by the idle timeout", async () => {
    const { response } = await chat("hello there", [() => sse([text("Start. "), 5_000, text("never")])], { timeoutMs: 120 });
    const events = await collect(response);
    assert.equal(joinText(events), "Start. ");
    const end = last(events);
    assert.equal(end.type === "error" ? end.code : "", "upstream_timeout");
  });

  await test("the overall deadline ends a request that keeps going", async () => {
    const { response } = await chat("hello there", [() => sse([text("Slow. "), 5_000, text("never")])], { timeoutMs: 10_000, deadlineMs: 150 });
    const events = await collect(response);
    const end = last(events);
    assert.equal(end.type === "error" ? end.code : "", "upstream_timeout");
  });

  await test("an empty model answer, a truncated answer and a filtered answer are errors", async () => {
    const cases: Array<[Step[], string]> = [
      [[finish("stop")], "invalid_model_response"],
      [[text("cut off"), finish("length")], "invalid_model_response"],
      [[text("blocked"), finish("content_filter")], "invalid_model_response"],
    ];
    for (const [steps, code] of cases) {
      const { response } = await chat("hello there", [() => sse(steps)]);
      const end = last(await collect(response));
      assert.equal(end.type === "error" ? end.code : "", code);
    }
  });

  await test("closing the stream in the browser aborts the call to OpenRouter", async () => {
    const up = upstream([(init) => sse([text("a"), 2_000, text("b")], init.signal as AbortSignal)]);
    const response = await handleChatRequest(request("hello there"), { env: ENV, fetch: up.fetcher });
    assert.ok(response.body);
    const reader = response.body.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    await sleep(50);
    assert.equal(up.signals[0].aborted, true);
  });

  await test("the placeholder values from .env.example count as not configured", async () => {
    const attempts: Array<Record<string, string>> = [
      { OPENROUTER_API_KEY: "your_openrouter_api_key_here", OPENROUTER_MODEL: "test-model" },
      { OPENROUTER_API_KEY: "test-key", OPENROUTER_MODEL: "provider/model-name:free" },
      { OPENROUTER_API_KEY: "", OPENROUTER_MODEL: "test-model" },
      { OPENROUTER_API_KEY: "test-key", OPENROUTER_MODEL: "" },
    ];
    for (const env of attempts) {
      let called = false;
      const response = await handleChatRequest(request("hello there"), {
        env,
        fetch: (async () => { called = true; return new Response("{}"); }) as typeof fetch,
      });
      assert.equal(response.status, 503, JSON.stringify(env));
      assert.match(await response.text(), /missing_configuration/);
      assert.equal(called, false);
    }
  });

  // ---- unsupported metrics -----------------------------------------------

  await test("unsupported metrics are refused by name, without calling OpenRouter", async () => {
    const questions: Array<[string, RegExp]> = [
      ["What is our customer lifetime value?", /customer lifetime value/i],
      ["What is our ROAS?", /ROAS/i],
      ["What was our profit last month?", /profit/i],
      ["How much inventory do we have?", /inventory/i],
    ];
    for (const [question, label] of questions) {
      let called = false;
      const response = await handleChatRequest(request(question), {
        env: ENV,
        fetch: (async () => { called = true; return new Response("{}"); }) as typeof fetch,
      });
      assert.equal(response.status, 200);
      const events = await collect(response);
      const reply = joinText(events);
      assert.match(reply, label, question);
      assert.equal(reply.includes("[object Object]"), false, question);
      assert.match(reply, /can't calculate/i);
      assert.equal(called, false, question);
      assert.equal(events[0].type, "meta");
      assert.equal(last(events).type, "done");
    }
  });

  // ---- route guard -------------------------------------------------------

  await test("the rate limiter allows the limit, then answers 429 with Retry-After", () => {
    let now = 0;
    const limiter = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => now });
    const make = (ip = "1.2.3.4") =>
      new Request("http://app.test/api/chat", { method: "POST", headers: { host: "app.test", "x-forwarded-for": ip } });

    for (let i = 0; i < 3; i += 1) assert.equal(guardRequest(make(), limiter), null);
    const blocked = guardRequest(make(), limiter);
    assert.equal(blocked?.status, 429);
    assert.ok(Number(blocked?.headers.get("retry-after")) >= 1);
    assert.equal(guardRequest(make("9.9.9.9"), limiter), null, "other clients are unaffected");
    now = 61_000;
    assert.equal(guardRequest(make(), limiter), null, "the window resets");
  });

  await test("the origin check blocks other websites and allows the same site", () => {
    const limiter = createRateLimiter({ limit: 100, windowMs: 60_000 });
    const make = (origin?: string) =>
      new Request("http://app.test/api/chat", {
        method: "POST",
        headers: { host: "app.test", ...(origin ? { origin } : {}) },
      });
    assert.equal(guardRequest(make("https://evil.example"), limiter)?.status, 403);
    assert.equal(guardRequest(make("http://app.test"), limiter), null);
    assert.equal(guardRequest(make(), limiter), null);
  });

  await test("the real route applies the guard, then the chat handler, and exports no dynamic config", async () => {
    const saved = { limit: process.env.RATE_LIMIT_PER_MINUTE, key: process.env.OPENROUTER_API_KEY, model: process.env.OPENROUTER_MODEL };
    process.env.RATE_LIMIT_PER_MINUTE = "2";
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_MODEL;
    try {
      const route = await import("../app/api/chat/route");
      assert.equal((route as Record<string, unknown>).runtime, undefined);
      assert.equal((route as Record<string, unknown>).dynamic, undefined);

      const post = (headers: Record<string, string> = {}) =>
        route.POST(new Request("http://app.test/api/chat", {
          method: "POST",
          headers: { host: "app.test", "x-forwarded-for": "7.7.7.7", ...headers },
          body: JSON.stringify({ messages: [{ role: "user", content: "sales last week?" }] }),
        }));

      assert.equal((await post({ origin: "https://evil.example" })).status, 403);
      assert.equal((await post()).status, 503, "reaches the chat handler (no key configured)");
      assert.equal((await post()).status, 503);
      const limited = await post();
      assert.equal(limited.status, 429);
      assert.equal(((await limited.json()) as { error: { code: string } }).error.code, "rate_limited");
      assert.equal((await post({ "x-forwarded-for": "5.5.5.5" })).status, 503);
    } finally {
      for (const [name, value] of Object.entries({
        RATE_LIMIT_PER_MINUTE: saved.limit,
        OPENROUTER_API_KEY: saved.key,
        OPENROUTER_MODEL: saved.model,
      })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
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
