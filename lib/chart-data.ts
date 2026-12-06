/**
 * lib/chart-data.ts
 *
 * Structured, chart-ready payloads sent to the client in `data` stream events.
 * They are built ONLY from successful, coverage-checked tool results, so the
 * client never has to parse prose and never charts a failed query.
 *
 * Types in this file are shared with the browser (import type only).
 */

import type { AcceptedToolResult } from "./coverage";
import type { ToolName } from "./tools";

export type ValueFormat = "currency" | "count";

export interface ChartBase {
  /** Unique within one response. */
  id: string;
  tool: ToolName;
  title: string;
  /** Dates are inclusive, YYYY-MM-DD. */
  range: { start: string; end: string };
  requestedRange: { start: string; end: string };
  dateBasis: "order_date" | "return_date";
  coverage: "full" | "partial";
  coverageNote: string | null;
  /** True when the period is covered but has no activity (a real zero). */
  empty: boolean;
  emptyMessage: string | null;
  valueFormat: ValueFormat;
}

export interface SeriesPoint {
  x: string;
  y: number;
}

export interface BarRow {
  label: string;
  value: number;
  detail: string;
}

export interface KpiItem {
  label: string;
  value: number | null;
  format: ValueFormat;
}

export type ChartPayload =
  | (ChartBase & { type: "line"; points: SeriesPoint[] })
  | (ChartBase & { type: "bar"; points: SeriesPoint[] })
  | (ChartBase & { type: "hbar"; rows: BarRow[] })
  | (ChartBase & { type: "kpi"; items: KpiItem[] });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Returns null when the data does not have the expected shape. */
export function buildChartPayload(accepted: AcceptedToolResult, id: string): ChartPayload | null {
  const base = {
    id,
    tool: accepted.tool,
    range: accepted.range,
    requestedRange: accepted.requestedRange,
    dateBasis: accepted.dateBasis,
    coverage: accepted.coverage,
    coverageNote: accepted.coverageNote,
  };
  const data = accepted.data;

  switch (accepted.tool) {
    case "salesByDay":
    case "ordersByDay": {
      if (!Array.isArray(data)) return null;
      const key = accepted.tool === "salesByDay" ? "sales" : "orders";
      const points: SeriesPoint[] = [];
      for (const row of data) {
        if (!isRecord(row) || !isDay(row.date) || !isNum(row[key])) return null;
        points.push({ x: row.date, y: row[key] });
      }
      const empty = points.every((p) => p.y === 0);
      const sales = accepted.tool === "salesByDay";
      return {
        ...base,
        type: sales ? "line" : "bar",
        title: sales ? "Sales by day" : "Orders by day",
        valueFormat: sales ? "currency" : "count",
        empty,
        emptyMessage: empty
          ? sales
            ? "No sales were recorded on these days. The period is covered by the dataset."
            : "No orders were placed on these days. The period is covered by the dataset."
          : null,
        points,
      };
    }

    case "topProductsByRevenue": {
      if (!Array.isArray(data)) return null;
      const rows: BarRow[] = [];
      for (const row of data) {
        if (
          !isRecord(row) ||
          !isStr(row.productTitle) ||
          !isNum(row.revenue) ||
          !isNum(row.unitsSold) ||
          !isNum(row.orderCount)
        ) {
          return null;
        }
        rows.push({
          label: row.productTitle,
          value: row.revenue,
          detail: `${plural(row.unitsSold, "unit", "units")} · ${plural(row.orderCount, "order", "orders")}`,
        });
      }
      return {
        ...base,
        type: "hbar",
        title: "Top products by revenue",
        valueFormat: "currency",
        empty: rows.length === 0,
        emptyMessage:
          rows.length === 0
            ? "No products were sold in this period. The period is covered by the dataset."
            : null,
        rows,
      };
    }

    case "returnsByProduct": {
      if (!Array.isArray(data)) return null;
      const rows: BarRow[] = [];
      for (const row of data) {
        if (
          !isRecord(row) ||
          !isStr(row.productTitle) ||
          !isNum(row.refundAmount) ||
          !isNum(row.returnedLineItems)
        ) {
          return null;
        }
        rows.push({
          label: row.productTitle,
          value: row.refundAmount,
          detail: plural(row.returnedLineItems, "returned line item", "returned line items"),
        });
      }
      return {
        ...base,
        type: "hbar",
        title: "Returns by product (refund amount)",
        valueFormat: "currency",
        empty: rows.length === 0,
        emptyMessage:
          rows.length === 0
            ? "No returns were recorded in this period. The period is covered by the dataset."
            : null,
        rows,
      };
    }

    case "averageOrderValue": {
      if (
        !isRecord(data) ||
        !isNum(data.totalSales) ||
        !isNum(data.orderCount) ||
        !(data.averageOrderValue === null || isNum(data.averageOrderValue))
      ) {
        return null;
      }
      const empty = data.orderCount === 0;
      return {
        ...base,
        type: "kpi",
        title: "Average order value",
        valueFormat: "currency",
        empty,
        emptyMessage: empty
          ? "No orders were placed in this period, so there is no average. The period is covered by the dataset."
          : null,
        items: [
          { label: "Average order value", value: data.averageOrderValue, format: "currency" },
          { label: "Total sales", value: data.totalSales, format: "currency" },
          { label: "Orders", value: data.orderCount, format: "count" },
        ],
      };
    }

    default:
      return null;
  }
}
