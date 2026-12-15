/**
 * scripts/check-live.ts
 *
 * Sends all 20 Acceptance Questions (AQ-01..AQ-20) to the deployed Vercel
 * /api/chat endpoint using the real OpenRouter model, validates rendered
 * ChartCard values against expected dataset answers, and prints PASS/FAIL.
 *
 * Usage:
 *   npm run check:live
 *   npx tsx scripts/check-live.ts --url=https://store-metrics-4nlon77n2-fkretsion7-8338s-projects.vercel.app
 *   npx tsx scripts/check-live.ts --out=docs/live-results.json --delay-ms=6500
 */

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ChartCard } from "../components/charts";
import type { ChartPayload } from "../lib/chart-data";
import { createSseParser } from "../lib/stream-protocol";
import type { StreamEvent } from "../lib/stream-protocol";
import { ACCEPTANCE_CASES } from "./acceptance-cases";
import type { AcceptanceCase } from "./acceptance-cases";

const DEFAULT_LIVE_URL = "https://store-metrics-4nlon77n2-fkretsion7-8338s-projects.vercel.app";

interface LiveCaseResult {
  id: string;
  question: string;
  ok: boolean;
  httpStatus: number;
  msToChart: number | null;
  msTotal: number;
  tools: string[];
  charts: ChartPayload[];
  answerText: string;
  error?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function parseArg(prefix: string): string | undefined {
  const hit = process.argv.find((arg) => arg.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

function normalizeEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/api/chat") ? trimmed : `${trimmed}/api/chat`;
}

async function runLiveCaseAttempt(
  endpoint: string,
  testCase: AcceptanceCase,
  started: number,
  fetchImpl: typeof fetch,
): Promise<LiveCaseResult> {
  let response: Response | null = null;

  for (let attempt = 0; attempt < 3; attempt++) {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: testCase.question }] }),
    });

    if (response.status !== 429) break;
    const retryAfterSec = Number(response.headers.get("retry-after") ?? "15");
    await response.body?.cancel().catch(() => undefined);
    await sleep((Number.isFinite(retryAfterSec) ? retryAfterSec : 15) * 1000 + 500);
  }

  assert.ok(response, "No HTTP response received");
  const httpStatus = response.status;

  if (httpStatus !== 200 || !response.body) {
    const bodyText = await response.text().catch(() => "");
    return {
      id: testCase.id,
      question: testCase.question,
      ok: false,
      httpStatus,
      msToChart: null,
      msTotal: Math.round(performance.now() - started),
      tools: [],
      charts: [],
      answerText: "",
      error: `HTTP ${httpStatus}: ${bodyText.slice(0, 200)}`,
    };
  }

  const events: StreamEvent[] = [];
  let msToChart: number | null = null;
  const parser = createSseParser((event) => {
    events.push(event);
    if (event.type === "data" && msToChart === null) {
      msToChart = Math.round(performance.now() - started);
    }
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    parser.push(decoder.decode(value, { stream: true }));
  }
  parser.end();

  const msTotal = Math.round(performance.now() - started);
  const charts = events.flatMap((event) => (event.type === "data" ? [event.chart] : []));
  const answerText = events
    .flatMap((event) => (event.type === "text" ? [event.delta] : []))
    .join("")
    .trim();
  const streamErrors = events.flatMap((event) =>
    event.type === "error" ? [`${event.code}: ${event.message}`] : [],
  );
  const finishedDone = events.some((event) => event.type === "done");

  try {
    assert.equal(streamErrors.length, 0, streamErrors.join("; "));
    assert.ok(finishedDone, `${testCase.id} stream did not emit done`);

    const renderedCharts = charts.map((chart) => {
      const html = renderToStaticMarkup(createElement(ChartCard, { chart }));
      assert.equal(html.includes("NaN") || html.includes("Infinity"), false, "Chart rendered NaN/Infinity");
      return { title: chart.title, tool: chart.tool, html };
    });

    if (testCase.expectChart) {
      assert.ok(renderedCharts.length >= 1, `${testCase.id} expected at least one chart`);
    } else {
      assert.equal(renderedCharts.length, 0, `${testCase.id} expected refusal without chart`);
    }

    testCase.verifyLive(renderedCharts, answerText);

    return {
      id: testCase.id,
      question: testCase.question,
      ok: true,
      httpStatus,
      msToChart,
      msTotal,
      tools: charts.map((c) => c.tool),
      charts,
      answerText,
    };
  } catch (err) {
    return {
      id: testCase.id,
      question: testCase.question,
      ok: false,
      httpStatus,
      msToChart,
      msTotal,
      tools: charts.map((c) => c.tool),
      charts,
      answerText,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function runLiveCase(
  endpoint: string,
  testCase: AcceptanceCase,
  fetchImpl: typeof fetch = fetch,
): Promise<LiveCaseResult> {
  const started = performance.now();
  let result: LiveCaseResult;

  for (let attempt = 0; attempt < 2; attempt++) {
    result = await runLiveCaseAttempt(endpoint, testCase, started, fetchImpl);
    if (result.ok || !result.error?.startsWith("upstream_timeout:") || attempt === 1) {
      return result;
    }
    await sleep(1000);
  }

  throw new Error("Live case retry loop ended unexpectedly");
}

async function main() {
  const baseUrl = parseArg("--url=") ?? process.env.LIVE_URL ?? DEFAULT_LIVE_URL;
  const endpoint = normalizeEndpoint(baseUrl);
  const outPath = parseArg("--out=");
  const delayMs = Number(parseArg("--delay-ms=") ?? "6500");
  const onlyArg = parseArg("--only=");
  const onlySet = onlyArg
    ? new Set(onlyArg.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean))
    : null;
  const selectedCases = onlySet
    ? ACCEPTANCE_CASES.filter((c) => onlySet.has(c.id.toUpperCase()))
    : ACCEPTANCE_CASES;

  console.log(`\nChecking live Vercel deployment: ${endpoint} (${selectedCases.length} cases)\n`);
  const results: LiveCaseResult[] = [];
  let passed = 0;

  for (let i = 0; i < selectedCases.length; i++) {
    const testCase = selectedCases[i];
    if (i > 0 && delayMs > 0) {
      await sleep(delayMs);
    }

    const res = await runLiveCase(endpoint, testCase);
    results.push(res);

    const chartTime = res.msToChart !== null ? `${res.msToChart}ms chart` : "no chart";
    const toolsLabel = res.tools.length > 0 ? res.tools.join("+") : "refusal/none";
    if (res.ok) {
      passed += 1;
      console.log(`PASS  ${res.id}  [${toolsLabel}]  ${chartTime}, ${res.msTotal}ms total`);
    } else {
      console.error(`FAIL  ${res.id}  [${toolsLabel}]  ${chartTime}, ${res.msTotal}ms total -> ${res.error}`);
    }
  }

  if (outPath) {
    writeFileSync(outPath, JSON.stringify({ endpoint, checkedAt: new Date().toISOString(), results }, null, 2));
  }

  console.log(`\nLive summary: ${passed}/${results.length} passed (${results.length - passed} failed)\n`);
  if (passed < results.length) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
