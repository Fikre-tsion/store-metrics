/**
 * scripts/acceptance-cases.ts
 *
 * Shared list of Erik's 20 Acceptance Questions (AQ-01..AQ-20), used by both
 * the fast mocked suite (scripts/test-acceptance.ts) and the live Vercel
 * verification script (scripts/check-live.ts).
 */

import assert from "node:assert/strict";

export type MockToolCall = [string, string, Record<string, unknown>];

export interface AcceptanceCase {
  id: string;
  question: string;
  /** Mocked tool calls for offline deterministic tests; null for pre-model refusals. */
  calls: MockToolCall[] | null;
  expectChart: boolean;
  /** Strict check used with the mocked deterministic calls in test-acceptance.ts. */
  verify: (html: string[], text: string) => void;
  /** Live check against the real OpenRouter model on the deployed /api/chat endpoint. */
  verifyLive: (charts: Array<{ title: string; tool: string; html: string }>, text: string) => void;
}

export const ACCEPTANCE_CASES: AcceptanceCase[] = [
  {
    id: "AQ-01",
    question: "sales last 30 days online store only",
    calls: [["c1", "salesByDay", { start: "2025-09-27", end: "2025-10-26", channel: "Online Store" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("$1,230.90")),
    verifyLive: (charts, text) => {
      assert.ok(
        charts.some((c) => c.html.includes("$1,413.10") || c.html.includes("$1,230.90") || c.html.includes("1,413.10") || c.html.includes("1,230.90")),
        `Expected Online Store 30-day total ($1,413.10 or $1,230.90), got chart HTML + text: ${text.slice(0, 160)}`,
      );
    },
  },
  {
    id: "AQ-02",
    question: "best sellers this season",
    calls: [["c1", "topProductsByRevenue", { preset: "allTime" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Alpine Down Parka")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "topProductsByRevenue" && c.html.includes("Alpine Down Parka")),
        "Expected topProductsByRevenue chart with Alpine Down Parka",
      );
    },
  },
  {
    id: "AQ-03",
    question: "which jackets came back the most last week",
    calls: [["c1", "returnsByProduct", { preset: "lastWeek", category: "Jackets" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Alpine Down Parka") && html[0]?.includes("$657.00")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "returnsByProduct" && c.html.includes("Alpine Down Parka") && c.html.includes("$657.00")),
        "Expected returnsByProduct chart showing Alpine Down Parka ($657.00)",
      );
    },
  },
  {
    id: "AQ-04",
    question: "are repeat customers growing since summer",
    calls: [["c1", "repeatCustomers", { preset: "allTime", view: "trend" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Repeat customer orders by month") && html[0]?.includes("Oct 2025")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "repeatCustomers" && (c.html.includes("Oct 2025") || c.html.includes("40%"))),
        "Expected repeatCustomers chart with Oct 2025 trend or repeat share",
      );
    },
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
    verifyLive: (charts) => {
      const hasSales = charts.some((c) => c.tool === "salesByDay" && c.html.includes("$356.10"));
      const hasReturns = charts.some((c) => c.tool === "returnsByProduct" && c.html.includes("Alpine Down Parka"));
      assert.ok(hasSales && hasReturns, `Expected both jacket sales ($356.10) and jacket returns charts; got tools: ${charts.map((c) => c.tool).join(", ")}`);
    },
  },
  {
    id: "AQ-06",
    question: "top 5 hoodies in august",
    calls: [["c1", "topProductsByRevenue", { start: "2025-08-01", end: "2025-08-31", limit: 5, category: "Hoodies" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("No products were sold")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.html.includes("No products were sold") || c.html.includes("No returns") || c.html.includes("No sales")),
        `Expected empty covered chart state for Hoodies in August`,
      );
    },
  },
  {
    id: "AQ-07",
    question: "what's my ad spend on Meta this month",
    calls: null,
    expectChart: false,
    verify: (_html, text) => assert.match(text, /can't calculate/i),
    verifyLive: (_charts, text) => assert.match(text, /can't calculate|not available|no fields/i),
  },
  {
    id: "AQ-08",
    question: "how are returns doing",
    calls: [["c1", "returnsByProduct", {}]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Alpine Down Parka")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "returnsByProduct" && c.html.includes("Alpine Down Parka")),
        "Expected returnsByProduct chart including Alpine Down Parka",
      );
    },
  },
  {
    id: "AQ-09",
    question: "how much did i make since labor day",
    calls: [["c1", "salesByDay", { start: "2025-09-01", end: "2025-10-26" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("<svg")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "salesByDay" && c.html.includes("<svg")),
        "Expected salesByDay SVG line chart since Labor Day",
      );
    },
  },
  {
    id: "AQ-10",
    question: "how many ppl bought twice in october",
    calls: [["c1", "repeatCustomers", { start: "2025-10-01", end: "2025-10-27" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("1 ordered 2+ times")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "repeatCustomers" && c.html.includes("1 ordered 2+ times")),
        "Expected repeatCustomers showing 1 customer ordered 2+ times in October",
      );
    },
  },
  {
    id: "AQ-11",
    question: "what's selling rn",
    calls: [["c1", "topProductsByRevenue", { preset: "allTime" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("<ol")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "topProductsByRevenue" && c.html.includes("Alpine Down Parka")),
        "Expected topProductsByRevenue ranked list",
      );
    },
  },
  {
    id: "AQ-12",
    question: "return rate on boots lately?",
    calls: [["c1", "returnsByProduct", { preset: "allTime", category: "Boots" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("No returns were recorded")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "returnsByProduct" && c.html.includes("No returns were recorded")),
        "Expected empty covered returns state for Boots",
      );
    },
  },
  {
    id: "AQ-13",
    question: "revenue by wk recently",
    calls: [["c1", "salesByDay", { preset: "allTime" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("<svg")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => (c.tool === "salesByDay" || c.tool === "topProductsByRevenue") && (c.html.includes("<svg") || c.html.includes("$"))),
        "Expected revenue chart for recent/all-time coverage",
      );
    },
  },
  {
    id: "AQ-14",
    question: "repeat buyers lately on beanies and scarves",
    calls: [["c1", "repeatCustomers", { preset: "allTime", category: "Beanies, Scarves", view: "summary" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("50% of orders")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "repeatCustomers" && c.html.includes("50% of orders")),
        "Expected repeatCustomers 50% share on Beanies and Scarves",
      );
    },
  },
  {
    id: "AQ-15",
    question: "which sweaters sell best",
    calls: [["c1", "topProductsByRevenue", { preset: "allTime", category: "Sweaters" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Merino Crew Sweater")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "topProductsByRevenue" && c.html.includes("Merino Crew Sweater")),
        "Expected topProductsByRevenue with Merino Crew Sweater",
      );
    },
  },
  {
    id: "AQ-16",
    question: "top return reasons for jakets in september",
    calls: [["c1", "returnsByProduct", { start: "2025-09-01", end: "2025-09-30", category: "jakets", groupBy: "reason" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("No returns were recorded")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "returnsByProduct" && c.html.includes("No returns were recorded")),
        "Expected empty covered returns state for September jackets",
      );
    },
  },
  {
    id: "AQ-17",
    question: "whats my pos vs online split",
    calls: [["c1", "salesByChannel", { preset: "allTime", channel: "Point of Sale, Online Store" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Online Store") && html[0]?.includes("Point of Sale")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "salesByChannel" && c.html.includes("Online Store") && c.html.includes("Point of Sale")),
        "Expected salesByChannel comparing Online Store and Point of Sale",
      );
    },
  },
  {
    id: "AQ-18",
    question: "repeat customer share",
    calls: [["c1", "repeatCustomers", { preset: "allTime", view: "summary" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("40% of orders")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "repeatCustomers" && c.html.includes("40% of orders")),
        "Expected repeatCustomers 40% share",
      );
    },
  },
  {
    id: "AQ-19",
    question: "refunds been bad lately?",
    calls: [["c1", "returnsByProduct", { preset: "allTime" }]],
    expectChart: true,
    verify: (html) => assert.ok(html[0]?.includes("Alpine Down Parka")),
    verifyLive: (charts) => {
      assert.ok(
        charts.some((c) => c.tool === "returnsByProduct" && c.html.includes("Alpine Down Parka")),
        "Expected returnsByProduct including Alpine Down Parka",
      );
    },
  },
  {
    id: "AQ-20",
    question: "how many fleece vests do i have left in stock",
    calls: null,
    expectChart: false,
    verify: (_html, text) => assert.match(text, /can't calculate/i),
    verifyLive: (_charts, text) => assert.match(text, /can't calculate|not available|no fields/i),
  },
];
