
/**
 * lib/tools.ts
 *
 * SERVER-ONLY analytics tool layer for the AI merchant assistant (OpenRouter).
 *
 * Responsibilities of this file:
 *   - describe the five tools to the model (strict OpenRouter function schemas)
 *   - validate model-supplied arguments BEFORE any data is loaded
 *   - resolve presets / explicit dates into one exact DateRange
 *   - call the existing functions in lib/metrics.ts (no metric math lives here)
 *   - return one consistent success / failure shape that never leaks internals
 *
 * Nothing in here calculates a metric. Every number comes from lib/metrics.ts.
 */

import {
  MAX_RANGE_DAYS,
  assertRange,
  averageOrderValue,
  isValidIsoDate,
  loadOrderLines,
  ordersByDay,
  resolveRange,
  returnsByProduct,
  salesByDay,
  topProductsByRevenue,
} from "./metrics";
import type { DateRange, ParseResult, RangePreset } from "./metrics";

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export const TOOL_NAMES = [
  "averageOrderValue",
  "ordersByDay",
  "returnsByProduct",
  "salesByDay",
  "topProductsByRevenue",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** Individual names, for callers that import them one by one. */
export const AVERAGE_ORDER_VALUE_TOOL = "averageOrderValue" as const;
export const ORDERS_BY_DAY_TOOL = "ordersByDay" as const;
export const RETURNS_BY_PRODUCT_TOOL = "returnsByProduct" as const;
export const SALES_BY_DAY_TOOL = "salesByDay" as const;
export const TOP_PRODUCTS_BY_REVENUE_TOOL = "topProductsByRevenue" as const;

export const RANGE_PRESETS = ["thisWeek", "lastWeek", "thisMonth", "lastMonth"] as const satisfies readonly RangePreset[];

export const DEFAULT_TOP_PRODUCTS_LIMIT = 10;
export const MAX_TOP_PRODUCTS_LIMIT = 100;

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export type ToolErrorCode =
  | "unknown_tool"
  | "invalid_arguments"
  | "missing_range"
  | "conflicting_range_inputs"
  | "invalid_preset"
  | "invalid_date"
  | "invalid_range"
  | "range_too_large"
  | "invalid_limit"
  | "data_unavailable"
  | "internal_error";

export interface ToolError {
  ok: false;
  /** The tool that was requested, only when it is a known tool; otherwise null. */
  tool: ToolName | null;
  error: {
    code: ToolErrorCode;
    /** Safe to show to the model and the user. Never contains paths or secrets. */
    message: string;
  };
}

/** What each tool returns, taken from the real metric functions. */
export interface ToolDataByName {
  averageOrderValue: ReturnType<typeof averageOrderValue>;
  ordersByDay: ReturnType<typeof ordersByDay>;
  returnsByProduct: ReturnType<typeof returnsByProduct>;
  salesByDay: ReturnType<typeof salesByDay>;
  topProductsByRevenue: ReturnType<typeof topProductsByRevenue>;
}

export interface ToolMeta {
  /** Which CSV date column the filter used. */
  dateBasis: "order_date" | "return_date";
  rangeSource: "preset" | "explicit";
  preset: RangePreset | null;
  /** Rows the CSV parser dropped. Non-zero means the numbers exclude some rows. */
  skippedRowCount: number;
  /** Parser repairs and skips combined. */
  dataIssueCount: number;
}

export interface ToolSuccess<N extends ToolName = ToolName> {
  ok: true;
  tool: N;
  range: DateRange;
  meta: ToolMeta;
  data: ToolDataByName[N];
}

export type ToolResult<N extends ToolName = ToolName> = ToolSuccess<N> | ToolError;

// ---------------------------------------------------------------------------
// OpenRouter function definitions
// ---------------------------------------------------------------------------

type JsonSchemaProperty = {
  type: readonly string[];
  description: string;
  enum?: readonly (string | null)[];
};

export interface OpenRouterTool {
  type: "function";
  function: {
    name: ToolName;
    description: string;
    strict: true;
    parameters: {
      type: "object";
      properties: Record<string, JsonSchemaProperty>;
      /** Strict mode: every property is listed here; optional ones are nullable. */
      required: string[];
      additionalProperties: false;
    };
  };
}

const RANGE_PROPERTIES: Record<string, JsonSchemaProperty> = {
  preset: {
    type: ["string", "null"],
    enum: [...RANGE_PRESETS, null],
    description:
      "Named period. thisWeek = Monday through today. lastWeek = previous Monday through previous Sunday. " +
      "thisMonth = 1st of this month through today. lastMonth = the full previous calendar month. " +
      "Use null when giving start and end. Never combine with start or end.",
  },
  start: {
    type: ["string", "null"],
    description: "First day, inclusive, as a real calendar date YYYY-MM-DD. Use null when using preset. Requires end.",
  },
  end: {
    type: ["string", "null"],
    description: "Last day, inclusive, as a real calendar date YYYY-MM-DD. Use null when using preset. Requires start.",
  },
};

const LIMIT_PROPERTY: JsonSchemaProperty = {
  type: ["integer", "null"],
  description: `Number of products to return, a whole number from 1 to ${MAX_TOP_PRODUCTS_LIMIT}. Use null for the default of ${DEFAULT_TOP_PRODUCTS_LIMIT}.`,
};

function defineTool(name: ToolName, description: string, withLimit: boolean): OpenRouterTool {
  const properties: Record<string, JsonSchemaProperty> = withLimit
    ? { ...RANGE_PROPERTIES, limit: LIMIT_PROPERTY }
    : { ...RANGE_PROPERTIES };

  return {
    type: "function",
    function: {
      name,
      description,
      strict: true,
      parameters: {
        type: "object",
        properties,
        required: Object.keys(properties),
        additionalProperties: false,
      },
    },
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

interface ToolSpec<N extends ToolName> {
  name: N;
  definition: OpenRouterTool;
  /** The CSV date column the metric filters on (for the response meta). */
  dateBasis: ToolMeta["dateBasis"];
  allowsLimit: boolean;
  /** Delegates to lib/metrics.ts. `limit` is already validated; tools without a limit ignore it. */
  run: (lines: ParseResult["lines"], range: DateRange, limit: number) => ToolDataByName[N];
}

type Registry = { readonly [N in ToolName]: ToolSpec<N> };

const specs: Registry = {
  averageOrderValue: {
    name: "averageOrderValue",
    dateBasis: "order_date",
    allowsLimit: false,
    definition: defineTool(
      "averageOrderValue",
      "Average order value for orders placed in a date range (filtered by order date). Returns total sales, " +
        "distinct order count and the average, or null when there are no orders. Sales are before refunds.",
      false,
    ),
    run: (lines, range) => averageOrderValue(lines, range),
  },

  ordersByDay: {
    name: "ordersByDay",
    dateBasis: "order_date",
    allowsLimit: false,
    definition: defineTool(
      "ordersByDay",
      "Number of distinct orders placed on each day in a date range (filtered by order date). " +
        "Every day in the range is returned, with 0 for days without orders.",
      false,
    ),
    run: (lines, range) => ordersByDay(lines, range),
  },

  returnsByProduct: {
    name: "returnsByProduct",
    dateBasis: "return_date",
    allowsLimit: false,
    definition: defineTool(
      "returnsByProduct",
      "Returned products and refund amounts for returns that happened in a date range. " +
        "Filtered by RETURN date, not order date, so an old order returned in the range is included.",
      false,
    ),
    run: (lines, range) => returnsByProduct(lines, range),
  },

  salesByDay: {
    name: "salesByDay",
    dateBasis: "order_date",
    allowsLimit: false,
    definition: defineTool(
      "salesByDay",
      "Sales per day for orders placed in a date range (filtered by order date, before refunds). " +
        "Every day in the range is returned, with 0 for days without orders.",
      false,
    ),
    run: (lines, range) => salesByDay(lines, range),
  },

  topProductsByRevenue: {
    name: "topProductsByRevenue",
    dateBasis: "order_date",
    allowsLimit: true,
    definition: defineTool(
      "topProductsByRevenue",
      "Products ranked by revenue for orders placed in a date range (filtered by order date, before refunds).",
      true,
    ),
    run: (lines, range, limit) => topProductsByRevenue(lines, range, limit),
  },
};

/**
 * Name -> spec. Null prototype and frozen, so names such as "constructor",
 * "__proto__" and "toString" are not found by lookup.
 */
export const toolRegistry: Readonly<Record<ToolName, Readonly<ToolSpec<ToolName>>>> =
  deepFreezeRegistry(specs);

function deepFreezeRegistry(
  source: Registry,
): Readonly<Record<ToolName, Readonly<ToolSpec<ToolName>>>> {
  const out: Record<string, Readonly<ToolSpec<ToolName>>> = Object.create(null) as Record<
    string,
    Readonly<ToolSpec<ToolName>>
  >;

  for (const name of TOOL_NAMES) {
    deepFreeze(source[name].definition);
    out[name] = Object.freeze(source[name]) as unknown as Readonly<ToolSpec<ToolName>>;
  }

  return Object.freeze(out) as Readonly<Record<ToolName, Readonly<ToolSpec<ToolName>>>>;
}

/** The array to send as `tools` in the OpenRouter chat request. */
export const openRouterTools: readonly OpenRouterTool[] = Object.freeze(
  TOOL_NAMES.map((name) => toolRegistry[name].definition),
);

function lookupTool(name: unknown): ToolSpec<ToolName> | null {
  if (typeof name !== "string") return null;
  if (!Object.prototype.hasOwnProperty.call(toolRegistry, name)) return null;
  return toolRegistry[name as ToolName] as ToolSpec<ToolName>;
}

// ---------------------------------------------------------------------------
// Request-scoped data loading
// ---------------------------------------------------------------------------

export type RequestLoader = () => Promise<ParseResult>;

/**
 * Creates a loader that reads the CSV at most once. Create ONE per incoming
 * request and pass it to every executeTool call in that request. Never keep it
 * in a module-level variable: that would share data across requests.
 */
export function createRequestLoader(
  load: () => Promise<ParseResult> = () => loadOrderLines(),
): RequestLoader {
  let pending: Promise<ParseResult> | null = null;

  return () => {
    if (pending === null) {
      pending = Promise.resolve().then(load);
    }
    return pending;
  };
}

// ---------------------------------------------------------------------------
// Unsupported metrics
// ---------------------------------------------------------------------------

export interface UnsupportedMetric {
  id: string;
  label: string;
  /** Safe to show to the user. */
  message: string;
}

const UNSUPPORTED: ReadonlyArray<{ id: string; label: string; pattern: RegExp }> = [
  {
    id: "roas",
    label: "ROAS (return on ad spend)",
    pattern: /\broas\b|return on ad(?:vertising)? spend|ad spend/i,
  },
  {
    id: "customer_lifetime_value",
    label: "customer lifetime value",
    pattern: /customer lifetime value|\bclv\b|\bltv\b|lifetime value/i,
  },
  {
    id: "repeat_customer_rate",
    label: "repeat customer rate",
    pattern: /repeat (?:customer|purchase|buyer)s?(?: rate)?|returning customer rate|customer retention/i,
  },
  {
    id: "customer_acquisition_cost",
    label: "customer acquisition cost",
    pattern: /customer acquisition cost|\bcac\b|cost per acquisition/i,
  },
  {
    id: "profit_margin",
    label: "profit margin",
    pattern: /profit margins?|gross margin|net margin|\bprofit(?:s|ability)?\b/i,
  },
  {
    id: "inventory_levels",
    label: "inventory levels",
    pattern: /inventory|stock levels?|units in stock|\bin stock\b|stock on hand/i,
  },
  {
    id: "marketing_attribution",
    label: "marketing attribution",
    pattern: /marketing attribution|\battribution\b|campaign performance|traffic source/i,
  },
];

/**
 * Returns the first unsupported metric mentioned in `text`, or null.
 * The data has no ad spend, customer, cost, inventory or attribution fields,
 * so these must be refused rather than estimated.
 */
export function findUnsupportedMetric(text: string): UnsupportedMetric | null {
  if (typeof text !== "string") return null;

  for (const u of UNSUPPORTED) {
    if (u.pattern.test(text)) {
      return {
        id: u.id,
        label: u.label,
        message:
          `${u.label} is not available: the store order data has no fields to calculate it. ` +
          "Supported metrics are average order value, orders by day, returns by product, sales by day and top products by revenue.",
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Argument validation
// ---------------------------------------------------------------------------

type Validated =
  | {
      ok: true;
      range: DateRange;
      rangeSource: ToolMeta["rangeSource"];
      preset: RangePreset | null;
      limit: number;
    }
  | ToolError;

const fail = (
  tool: ToolName | null,
  code: ToolErrorCode,
  message: string,
): ToolError => ({
  ok: false,
  tool,
  error: { code, message },
});

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;

  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function parseArguments(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) return {};

  if (typeof raw === "string") {
    if (raw.trim() === "") return {};

    try {
      const parsed: unknown = JSON.parse(raw);
      return isPlainRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  return isPlainRecord(raw) ? raw : null;
}

const isAbsent = (v: unknown): boolean => v === undefined || v === null;

function validateArguments(
  spec: ToolSpec<ToolName>,
  raw: unknown,
  today: string | undefined,
): Validated {
  const tool = spec.name;
  const args = parseArguments(raw);

  if (args === null) {
    return fail(tool, "invalid_arguments", "Arguments must be a JSON object.");
  }

  const allowed = new Set<string>(
    Object.keys(spec.definition.function.parameters.properties),
  );

  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      return fail(tool, "invalid_arguments", "Arguments contain a field this tool does not accept.");
    }
  }

  // limit
  let limit = DEFAULT_TOP_PRODUCTS_LIMIT;

  if (spec.allowsLimit && !isAbsent(args.limit)) {
    const l = args.limit;

    if (
      typeof l !== "number" ||
      !Number.isInteger(l) ||
      l < 1 ||
      l > MAX_TOP_PRODUCTS_LIMIT
    ) {
      return fail(
        tool,
        "invalid_limit",
        `limit must be a whole number from 1 to ${MAX_TOP_PRODUCTS_LIMIT}.`,
      );
    }

    limit = l;
  }

  const { preset, start, end } = args;
  const hasPreset = !isAbsent(preset);
  const hasStart = !isAbsent(start);
  const hasEnd = !isAbsent(end);

  if (hasPreset && (hasStart || hasEnd)) {
    return fail(
      tool,
      "conflicting_range_inputs",
      "Use either a preset or start and end dates, not both.",
    );
  }

  // preset path
  if (hasPreset) {
    if (
      typeof preset !== "string" ||
      !(RANGE_PRESETS as readonly string[]).includes(preset)
    ) {
      return fail(
        tool,
        "invalid_preset",
        `preset must be one of: ${RANGE_PRESETS.join(", ")}.`,
      );
    }

    try {
      const range = resolveRange(preset as RangePreset, today);
      assertRange(range);

      return {
        ok: true,
        range,
        rangeSource: "preset",
        preset: preset as RangePreset,
        limit,
      };
    } catch {
      return fail(
        tool,
        "invalid_range",
        "The preset could not be resolved to a valid date range.",
      );
    }
  }

  // explicit date path
  if (!hasStart && !hasEnd) {
    return fail(tool, "missing_range", "Provide a preset, or both start and end dates.");
  }

  if (hasStart !== hasEnd) {
    return fail(tool, "missing_range", "Provide both start and end dates.");
  }

  // MODIFICATION 1: explicitly verify the input types before date validation.
  if (
    typeof start !== "string" ||
    typeof end !== "string" ||
    !isValidIsoDate(start) ||
    !isValidIsoDate(end)
  ) {
    return fail(
      tool,
      "invalid_date",
      "start and end must be real calendar dates formatted YYYY-MM-DD.",
    );
  }

  if (start > end) {
    return fail(tool, "invalid_range", "start must not be after end.");
  }

  const range: DateRange = { start, end };

  try {
    assertRange(range);
  } catch {
    return fail(
      tool,
      "range_too_large",
      `The date range must not be longer than ${MAX_RANGE_DAYS} days.`,
    );
  }

  return {
    ok: true,
    range,
    rangeSource: "explicit",
    preset: null,
    limit,
  };
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export interface ExecuteToolOptions {
  /** One loader per request. If omitted, a fresh one is created for this call only. */
  loader?: RequestLoader;
  /** "YYYY-MM-DD" used to resolve presets. Defaults to the runtime's current date. */
  today?: string;
  /** Server-side hook for logging the real cause of data_unavailable / internal_error. */
  onInternalError?: (error: unknown) => void;
}

/**
 * Validates, loads and runs one tool. Never throws: every outcome is a ToolResult.
 * Order: find tool -> validate arguments -> load CSV -> run metric.
 */
export async function executeTool(
  name: string,
  args: unknown,
  options: ExecuteToolOptions = {},
): Promise<ToolResult> {
  const spec = lookupTool(name);

  if (spec === null) {
    return fail(
      null,
      "unknown_tool",
      `Unknown tool. Available tools: ${TOOL_NAMES.join(", ")}.`,
    );
  }

  let checked: Validated;

  try {
    checked = validateArguments(spec, args, options.today);
  } catch {
    // e.g. an object whose property getters throw
    return fail(spec.name, "invalid_arguments", "Arguments could not be read.");
  }

  if (!checked.ok) return checked;

  const report = (error: unknown) => {
    try {
      options.onInternalError?.(error);
    } catch {
      // A failing logger must not change the result.
    }
  };

  let parsed: ParseResult;

  try {
    const loader = options.loader ?? createRequestLoader();
    parsed = await loader();
  } catch (error) {
    report(error);
    return fail(
      spec.name,
      "data_unavailable",
      "The store data could not be loaded.",
    );
  }

  try {
    const data = spec.run(parsed.lines, checked.range, checked.limit);

    return {
      ok: true,
      tool: spec.name,
      range: checked.range,
      meta: {
        dateBasis: spec.dateBasis,
        rangeSource: checked.rangeSource,
        preset: checked.preset,
        skippedRowCount: parsed.skippedRowCount,
        dataIssueCount: parsed.issues.length,
      },
      data,
    };
  } catch (error) {
    report(error);
    return fail(
      spec.name,
      "internal_error",
      "The metric could not be calculated.",
    );
  }
}
