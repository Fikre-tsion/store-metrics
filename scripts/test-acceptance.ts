/**
 * scripts/test-acceptance.ts
 *
 * Verifies all 20 Acceptance Questions (AQ-01..AQ-20) and Pass Thresholds
 * end-to-end through handleChatRequest + ChartCard rendering (with mocked
 * OpenRouter tool selection, real CSV data, zero network calls).
 */

import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChartCard } from "../components/charts";
import { handleChatRequest } from "../lib/chat";
import { createSseParser } from "../lib/stream-protocol";
import type { StreamEvent } from "../lib/stream-protocol";

const ENV = {
  OPENROUTER_API_KEY: "test-key",
  OPENROUTER_MODEL: "test-model",
};

const encoder = new TextEncoder();

function sse(steps: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const s of steps) controller.enqueue(encoder.encode(s));
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

const line = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

function toolCallStream(calls: Array<[string, string, Record<string, unknown>]>): Response {
  return sse([
    line({
      choices: [
        {
          delta: {
            tool_calls: calls.map(([id, name, args], index) => ({
              index,
              id,
              type: "function",
              function: { name, arguments: JSON.stringify(args) },
            })),
          },
          finish_reason: null,
        },
      ],
    }),
    line({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }),
  ]);
}

function answerStream(text: string): Response {
  return sse([
    line({ choices: [{ delta: { content: text }, finish_reason: null }] }),
    line({ choices: [{ delta: {}, finish_reason: "stop" }] }),
    "data: [DONE]\n\n",
  ]);
}

async function runQuestion(
  question: string,
  calls: Array<[string, string, Record<string, unknown>]> | null,
): Promise<{ events: StreamEvent[]; ms: number; renderedHtml: string[] }> {
  let round = 0;
  const fakeFetch = (async () => {
    if (calls === null) {
      throw new Error("OpenRouter should not be called for out-of-scope question");
    }
    return round++ === 0 ? toolCallStream(calls) : answerStream(`Answered: ${question}`);
  }) as typeof fetch;

  const started = performance.now();
  const response = await handleChatRequest(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: question }] }),
    }),
    { env: ENV, fetch: fakeFetch },
  );

  assert.equal(response.status, 200, question);
  assert.ok(response.body, question);

  const events: StreamEvent[] = [];
  const parser = createSseParser((e) => events.push(e));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parser.push(decoder.decode(value, { stream: true }));
  }
  parser.end();
  const ms = performance.now() - started;

  const charts = events.flatMap((e) => (e.type === "data" ? [e.chart] : []));
  const renderedHtml = charts.map((chart) => renderToStaticMarkup(createElement(ChartCard, { chart })));

  for (const html of renderedHtml) {
    assert.equal(html.includes("NaN") || html.includes("Infinity"), false, question);
  }

  return { events, ms, renderedHtml };
}

type Case = {
  id: string;
  question: string;
  calls: Array<[string, string, Record<string, unknown>]> | null;
  expectChart: boolean;
  verify: (html: string[], text: string) => void;
};

const CASES: Case[] = [
  {
    id: "AQ-01",
    question: "sales last 30 days online store only",
    calls: [["c1", "salesByDay", { start: "2025-09-27", end: "2025-10-26", channel: "Online Store" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("$1,230.90")),
  },
  {
    id: "AQ-02",
    question: "best sellers this season",
    calls: [["c1", "topProductsByRevenue", { preset: "allTime" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Alpine Down Parka")),
  },
  {
    id: "AQ-03",
    question: "which jackets came back the most last week",
    calls: [["c1", "returnsByProduct", { preset: "lastWeek", category: "Jackets" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Alpine Down Parka") && html[0]?.includes("$657.00")),
  },
  {
    id: "AQ-04",
    question: "are repeat customers growing since summer",
    calls: [["c1", "repeatCustomers", { preset: "allTime", view: "trend" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Repeat customer orders by month") && html[0]?.includes("Oct 2025")),
  },
  {
    id: "AQ-05",
    question: "sales and returns on jackets last week",
    calls: [
      ["c1", "salesByDay", { preset: "lastWeek", category: "Jackets" }],
      ["c2", "returnsByProduct", { preset: "lastWeek", category: "Jackets" }],
    ],
    expectChart: true,
    verify: (html) => assert.equal(html.length, 2),
  },
  {
    id: "AQ-06",
    question: "top 5 hoodies in august",
    calls: [["c1", "topProductsByRevenue", { start: "2025-08-01", end: "2025-08-31", limit: 5, category: "Hoodies" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("No products were sold")),
  },
  {
    id: "AQ-07",
    question: "what's my ad spend on Meta this month",
    calls: null,
    expectChart: false,
    verify: (_html, text) => assert.match(text, /can't calculate/i),
  },
  {
    id: "AQ-08",
    question: "how are returns doing",
    calls: [["c1", "returnsByProduct", {}]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Alpine Down Parka")),
  },
  {
    id: "AQ-09",
    question: "how much did i make since labor day",
    calls: [["c1", "salesByDay", { start: "2025-09-01", end: "2025-10-26" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("<svg")),
  },
  {
    id: "AQ-10",
    question: "how many ppl bought twice in october",
    calls: [["c1", "repeatCustomers", { start: "2025-10-01", end: "2025-10-27" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("1 ordered 2+ times")),
  },
  {
    id: "AQ-11",
    question: "what's selling rn",
    calls: [["c1", "topProductsByRevenue", { preset: "allTime" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("<ol")),
  },
  {
    id: "AQ-12",
    question: "return rate on boots lately?",
    calls: [["c1", "returnsByProduct", { preset: "allTime", category: "Boots" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("No returns were recorded")),
  },
  {
    id: "AQ-13",
    question: "revenue by wk recently",
    calls: [["c1", "salesByDay", { preset: "allTime" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("<svg")),
  },
  {
    id: "AQ-14",
    question: "repeat buyers lately on beanies and scarves",
    calls: [["c1", "repeatCustomers", { preset: "allTime", category: "Beanies, Scarves", view: "summary" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("50% of orders")),
  },
  {
    id: "AQ-15",
    question: "which sweaters sell best",
    calls: [["c1", "topProductsByRevenue", { preset: "allTime", category: "Sweaters" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Merino Crew Sweater")),
  },
  {
    id: "AQ-16",
    question: "top return reasons for jakets in september",
    calls: [["c1", "returnsByProduct", { start: "2025-09-01", end: "2025-09-30", category: "jakets", groupBy: "reason" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("No returns were recorded")),
  },
  {
    id: "AQ-17",
    question: "whats my pos vs online split",
    calls: [["c1", "salesByChannel", { preset: "allTime", channel: "Point of Sale, Online Store" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Online Store") && html[0]?.includes("Point of Sale")),
  },
  {
    id: "AQ-18",
    question: "repeat customer share",
    calls: [["c1", "repeatCustomers", { preset: "allTime", view: "summary" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("40% of orders")),
  },
  {
    id: "AQ-19",
    question: "refunds been bad lately?",
    calls: [["c1", "returnsByProduct", { preset: "allTime" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Alpine Down Parka")),
  },
  {
    id: "AQ-20",
    question: "how many fleece vests do i have left in stock",
    calls: null,
    expectChart: false,
    verify: (_html, text) => assert.match(text, /can't calculate/i),
  },
];

async function main() {
  console.log("\nAcceptance Questions suite (AQ-01..AQ-20)\n");
  let passed = 0;
  let failed = 0;

  for (const c of CASES) {
    try {
      const { events, ms, renderedHtml } = await runQuestion(c.question, c.calls);
      const text = events.flatMap((e) => (e.type === "text" ? [e.delta] : [])).join("");
      assert.equal(events[events.length - 1]?.type, "done", `${c.id} did not finish with done`);
      if (c.expectChart) {
        assert.ok(renderedHtml.length >= 1, `${c.id} expected at least one chart`);
      } else {
        assert.equal(renderedHtml.length, 0, `${c.id} must not emit a chart`);
      }
      assert.ok(ms < 5000, `${c.id} exceeded 5000ms (${ms.toFixed(1)}ms)`);
      c.verify(renderedHtml, text);
      passed += 1;
      console.log(`PASS  ${c.id} (${ms.toFixed(1)}ms)`);
    } catch (error) {
      failed += 1;
      console.error(`FAIL  ${c.id}`);
      console.error(error);
    }
  }

  console.log(`\n${passed} passed, ${failed} failed, ${CASES.length} total\n`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
