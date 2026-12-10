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
import { ACCEPTANCE_CASES } from "./acceptance-cases";
import type { MockToolCall } from "./acceptance-cases";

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
  calls: MockToolCall[] | null,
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

async function main() {
  console.log("\nAcceptance Questions suite (AQ-01..AQ-20)\n");
  let passed = 0;
  let failed = 0;

  for (const c of ACCEPTANCE_CASES) {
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

  console.log(`\n${passed} passed, ${failed} failed, ${ACCEPTANCE_CASES.length} total\n`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
