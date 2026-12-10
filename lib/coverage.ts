/**
 * lib/coverage.ts
 *
 * Dataset-coverage guard applied to every tool result BEFORE the model or the
 * client sees it. Pure functions, no I/O.
 *
 * It separates two situations that must never be confused:
 *   - a covered period with no activity  -> a real zero / empty result
 *   - a period the dataset knows nothing about -> an error, never a zero
 *
 * The date column used for the check follows the metric: order_date for
 * sales, orders, AOV and top products; return_date for returns.
 */

import { isValidIsoDate } from "./metrics";
import type { DateRange } from "./metrics";
import type { ToolName } from "./tools";

export type DateBasis = "order_date" | "return_date";

export interface CoverageWindow {
  start: string;
  end: string;
}

export type CoverageAssessment =
  | { status: "full"; effective: DateRange }
  | { status: "partial"; effective: DateRange; message: string }
  | { status: "outside"; message: string };

const BASIS_LABEL: Record<DateBasis, string> = {
  order_date: "order dates",
  return_date: "return dates",
};

export const RETURN_CAVEAT =
  "Return figures represent recorded return information present in the supplied CSV. " +
  "Complete return-date coverage has not been independently verified.";

export const EMPTY_COVERED_NOTE =
  "The requested period is fully covered by the dataset and contains no matching records, " +
  "so zero or none is a real result for this period.";

export function assessCoverage(
  requested: DateRange,
  window: CoverageWindow,
  basis: DateBasis,
): CoverageAssessment {
  const label = BASIS_LABEL[basis];
  const available = `${window.start} to ${window.end}`;

  if (requested.end < window.start || requested.start > window.end) {
    return {
      status: "outside",
      message:
        `The dataset has no information for ${label} ${requested.start} to ${requested.end}. ` +
        `Available ${label} coverage is ${available}. ` +
        "This is missing data, not zero activity: no figures can be reported for this period.",
    };
  }

  const effective: DateRange = {
    start: requested.start < window.start ? window.start : requested.start,
    end: requested.end > window.end ? window.end : requested.end,
  };

  if (effective.start === requested.start && effective.end === requested.end) {
    return { status: "full", effective };
  }

  return {
    status: "partial",
    effective,
    message:
      `PARTIAL COVERAGE: the requested ${label} range is ${requested.start} to ${requested.end}, ` +
      `but the dataset only covers ${available}. The figures represent only ` +
      `${effective.start} to ${effective.end} and must not be presented as the complete requested period.`,
  };
}

/** What a successful, coverage-checked tool result looks like. */
export interface AcceptedToolResult {
  tool: ToolName;
  /** Effective range: the requested range clipped to the dataset window. */
  range: DateRange;
  requestedRange: DateRange;
  dateBasis: DateBasis;
  coverage: "full" | "partial";
  coverageNote: string | null;
  data: unknown;
}

export interface GuardOutcome {
  /** JSON-serialisable object that is sent to the model. */
  payload: Record<string, unknown>;
  /** Present only for successful, covered results. Charts are built from this. */
  accepted: AcceptedToolResult | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inRange(date: unknown, range: DateRange): boolean {
  return typeof date === "string" && date >= range.start && date <= range.end;
}

function isEmptyData(tool: string, data: unknown): boolean {
  if (tool === "averageOrderValue") {
    return isRecord(data) && data.orderCount === 0;
  }
  if (tool === "repeatCustomers") {
    return isRecord(data) && data.totalOrders === 0;
  }
  if (!Array.isArray(data)) return false;
  if (data.length === 0) return true;
  if (tool === "salesByDay") return data.every((r) => isRecord(r) && r.sales === 0);
  if (tool === "ordersByDay") return data.every((r) => isRecord(r) && r.orders === 0);
  return false;
}

function trimData(tool: string, data: unknown, effective: DateRange): unknown {
  if ((tool === "salesByDay" || tool === "ordersByDay") && Array.isArray(data)) {
    return data.filter((row) => isRecord(row) && inRange(row.date, effective));
  }
  if ((tool === "averageOrderValue" || tool === "repeatCustomers") && isRecord(data)) {
    return { ...data, start: effective.start, end: effective.end };
  }
  return data;
}

function failure(tool: string, code: string, message: string, extra: Record<string, unknown> = {}) {
  return { ok: false, tool, error: { code, message, ...extra } };
}

/**
 * Applies the coverage rules to one raw tool result (the object returned by
 * executeTool in lib/tools.ts).
 */
export function guardToolResult(
  raw: unknown,
  toolName: string,
  window: CoverageWindow,
): GuardOutcome {
  if (!isRecord(raw)) {
    return {
      payload: failure(toolName, "invalid_tool_result", "The tool returned an invalid result."),
      accepted: null,
    };
  }

  if (raw.ok !== true) {
    return { payload: raw, accepted: null };
  }

  const meta = isRecord(raw.meta) ? raw.meta : {};
  const basis = meta.dateBasis;
  const range = raw.range;

  if (
    (basis !== "order_date" && basis !== "return_date") ||
    !isRecord(range) ||
    !isValidIsoDate(range.start) ||
    !isValidIsoDate(range.end)
  ) {
    return {
      payload: failure(toolName, "invalid_tool_result", "The tool returned an invalid result."),
      accepted: null,
    };
  }

  const requested: DateRange = { start: range.start, end: range.end };
  const assessment = assessCoverage(requested, window, basis);

  if (assessment.status === "outside") {
    return {
      payload: failure(toolName, "outside_data_coverage", assessment.message, {
        requested_range: requested,
        dataset_coverage: window,
        date_basis: basis,
      }),
      accepted: null,
    };
  }

  const data = trimData(toolName, raw.data, assessment.effective);
  const notes: string[] = [];
  if (assessment.status === "partial") notes.push(assessment.message);
  if (basis === "return_date") notes.push(RETURN_CAVEAT);

  const empty = isEmptyData(toolName, data);

  const payload: Record<string, unknown> = {
    ...raw,
    range: assessment.effective,
    data,
    coverage: { status: assessment.status, dataset_window: window },
  };
  if (assessment.status === "partial") payload.requested_range = requested;
  if (notes.length > 0) payload.coverage_warning = notes.join(" ");
  if (empty) payload.coverage_note = EMPTY_COVERED_NOTE;

  return {
    payload,
    accepted: {
      tool: toolName as ToolName,
      range: assessment.effective,
      requestedRange: requested,
      dateBasis: basis,
      coverage: assessment.status,
      coverageNote: assessment.status === "partial" ? assessment.message : null,
      data,
    },
  };
}
