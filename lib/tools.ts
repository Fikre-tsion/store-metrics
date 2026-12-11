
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
  repeatCustomers,
  resolveRange,
  returnsByProduct,
  returnsByReason,
  salesByChannel,
  salesByDay,
  topProductsByRevenue,
} from "./metrics";
import type {
  DateRange,
  MetricFilter,
  ParseResult,
  ProductReturns,
  ProductRevenue,
  RangePreset,
} from "./metrics";
import { DEFAULT_COVERAGE_START, DEFAULT_DATASET_AS_OF } from "./dataset";

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

export const TOOL_NAMES = [
  "averageOrderValue",
  "ordersByDay",
  "productSalesAndReturns",
  "repeatCustomers",
  "returnsByProduct",
  "salesByChannel",
  "salesByDay",
  "topProductsByRevenue",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** Individual names, for callers that import them one by one. */
export const AVERAGE_ORDER_VALUE_TOOL = "averageOrderValue" as const;
export const ORDERS_BY_DAY_TOOL = "ordersByDay" as const;
export const PRODUCT_SALES_AND_RETURNS_TOOL = "productSalesAndReturns" as const;
export const REPEAT_CUSTOMERS_TOOL = "repeatCustomers" as const;
export const RETURNS_BY_PRODUCT_TOOL = "returnsByProduct" as const;
export const SALES_BY_CHANNEL_TOOL = "salesByChannel" as const;
export const SALES_BY_DAY_TOOL = "salesByDay" as const;
export const TOP_PRODUCTS_BY_REVENUE_TOOL = "topProductsByRevenue" as const;

export type ToolRangePreset = RangePreset | "allTime";

export const RANGE_PRESETS = [
  "thisWeek",
  "lastWeek",
  "thisMonth",
  "lastMonth",
  "last30Days",
  "allTime",
] as const satisfies readonly ToolRangePreset[];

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

export interface ProductSalesAndReturnsRow {
  rank: number;
  productId: string;
  productTitle: string;
  sales: number;
  unitsSold: number;
  orderCount: number;
  refundAmount: number;
  returnedLineItems: number;
  unitsOnReturnedLines: number;
  netSales: number;
}

/** What each tool returns, taken from the real metric functions. */
export interface ToolDataByName {
  averageOrderValue: ReturnType<typeof averageOrderValue>;
  ordersByDay: ReturnType<typeof ordersByDay>;
  productSalesAndReturns: ProductSalesAndReturnsRow[];
  repeatCustomers: ReturnType<typeof repeatCustomers>;
  returnsByProduct: ReturnType<typeof returnsByProduct> | ReturnType<typeof returnsByReason>;
  salesByChannel: ReturnType<typeof salesByChannel>;
  salesByDay: ReturnType<typeof salesByDay>;
  topProductsByRevenue: ReturnType<typeof topProductsByRevenue>;
}

export interface ToolMeta {
  /** Which CSV date column the filter used. */
  dateBasis: "order_date" | "return_date";
  rangeSource: "preset" | "explicit";
  preset: ToolRangePreset | null;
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
      "thisMonth = 1st of this month through today. lastMonth = full previous calendar month. " +
      "last30Days = past 30 days through today. allTime = full dataset coverage (use for vague or omitted dates like 'lately', 'recently', 'this season', 'since summer'). " +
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
  channel: {
    type: ["string", "null"],
    description:
      "Optional sales channel filter (e.g. 'Online Store', 'Point of Sale', 'Shop app', 'Instagram', or comma-separated list). Use null for all channels.",
  },
  category: {
    type: ["string", "null"],
    description:
      "Optional product category or product type filter (e.g. 'Jackets', 'Outerwear', 'Sweaters', 'Beanies, Scarves', 'Hoodies', 'Boots'). Use null for all products.",
  },
};

const LIMIT_PROPERTY: JsonSchemaProperty = {
  type: ["integer", "null"],
  description: `Number of products to return, a whole number from 1 to ${MAX_TOP_PRODUCTS_LIMIT}. Use null for the default of ${DEFAULT_TOP_PRODUCTS_LIMIT}.`,
};

const RETURN_GROUP_BY_PROPERTY: JsonSchemaProperty = {
  type: ["string", "null"],
  enum: ["product", "reason", null],
  description:
    "How to group returns: 'product' (default, or null) for returned products, or 'reason' for top return reasons.",
};

const REPEAT_VIEW_PROPERTY: JsonSchemaProperty = {
  type: ["string", "null"],
  enum: ["summary", "trend", null],
  description:
    "Chart view: 'trend' for monthly repeat-order growth over time (e.g. 'growing since summer'), or 'summary' (or null) for repeat vs. new order share.",
};

function defineTool(
  name: ToolName,
  description: string,
  extraProperties: Record<string, JsonSchemaProperty> = {},
): OpenRouterTool {
  const properties: Record<string, JsonSchemaProperty> = {
    ...RANGE_PROPERTIES,
    ...extraProperties,
  };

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

interface ToolOptionsInput {
  limit: number;
  filter: MetricFilter;
  groupBy: "product" | "reason" | null;
  view: "summary" | "trend" | null;
}

interface ToolSpec<N extends ToolName> {
  name: N;
  definition: OpenRouterTool;
  /** The CSV date column the metric filters on (for the response meta). */
  dateBasis: ToolMeta["dateBasis"];
  allowsLimit: boolean;
  allowsGroupBy?: boolean;
  allowsView?: boolean;
  /** Delegates to lib/metrics.ts. Arguments are already validated. */
  run: (lines: ParseResult["lines"], range: DateRange, opts: ToolOptionsInput) => ToolDataByName[N];
}

type Registry = { readonly [N in ToolName]: ToolSpec<N> };

const roundMoney = (value: number): number => Math.round(value * 100) / 100;

/**
 * Joins topProductsByRevenue (by order_date) and returnsByProduct (by return_date)
 * per product so reorder decisions weigh gross revenue alongside refunds.
 */
function joinProductSalesAndReturns(
  lines: ParseResult["lines"],
  range: DateRange,
  limit: number,
  filter: MetricFilter,
): ProductSalesAndReturnsRow[] {
  const sold: ProductRevenue[] = topProductsByRevenue(lines, range, MAX_TOP_PRODUCTS_LIMIT, filter);
  const returned: ProductReturns[] = returnsByProduct(lines, range, filter);
  const byProduct = new Map<string, Omit<ProductSalesAndReturnsRow, "rank">>();

  for (const item of sold) {
    byProduct.set(item.productId, {
      productId: item.productId,
      productTitle: item.productTitle,
      sales: item.revenue,
      unitsSold: item.unitsSold,
      orderCount: item.orderCount,
      refundAmount: 0,
      returnedLineItems: 0,
      unitsOnReturnedLines: 0,
      netSales: item.revenue,
    });
  }

  for (const ret of returned) {
    const existing = byProduct.get(ret.productId);
    if (existing) {
      existing.refundAmount = ret.refundAmount;
      existing.returnedLineItems = ret.returnedLineItems;
      existing.unitsOnReturnedLines = ret.unitsOnReturnedLines;
      existing.netSales = roundMoney(existing.sales - ret.refundAmount);
    } else {
      byProduct.set(ret.productId, {
        productId: ret.productId,
        productTitle: ret.productTitle,
        sales: 0,
        unitsSold: 0,
        orderCount: 0,
        refundAmount: ret.refundAmount,
        returnedLineItems: ret.returnedLineItems,
        unitsOnReturnedLines: ret.unitsOnReturnedLines,
        netSales: roundMoney(-ret.refundAmount),
      });
    }
  }

  return [...byProduct.values()]
    .sort(
      (a, b) =>
        b.sales - a.sales ||
        b.refundAmount - a.refundAmount ||
        a.productId.localeCompare(b.productId),
    )
    .slice(0, limit)
    .map((row, index) => ({ rank: index + 1, ...row }));
}

const specs: Registry = {
  averageOrderValue: {
    name: "averageOrderValue",
    dateBasis: "order_date",
    allowsLimit: false,
    definition: defineTool(
      "averageOrderValue",
      "Average order value for orders placed in a date range (filtered by order date). Returns total sales, " +
        "distinct order count and the average, or null when there are no orders. Sales are before refunds.",
    ),
    run: (lines, range, opts) => averageOrderValue(lines, range, opts.filter),
  },

  ordersByDay: {
    name: "ordersByDay",
    dateBasis: "order_date",
    allowsLimit: false,
    definition: defineTool(
      "ordersByDay",
      "Number of distinct orders placed on each day in a date range (filtered by order date). " +
        "Every day in the range is returned, with 0 for days without orders.",
    ),
    run: (lines, range, opts) => ordersByDay(lines, range, opts.filter),
  },

  productSalesAndReturns: {
    name: "productSalesAndReturns",
    dateBasis: "order_date",
    allowsLimit: true,
    definition: defineTool(
      "productSalesAndReturns",
      "Reorder comparison view putting each product's gross sales (filtered by order date) and refunds/returns " +
        "(filtered by return date) side by side in one chart to assess net demand before reordering.",
      { limit: LIMIT_PROPERTY },
    ),
    run: (lines, range, opts) =>
      joinProductSalesAndReturns(lines, range, opts.limit, opts.filter),
  },

  repeatCustomers: {
    name: "repeatCustomers",
    dateBasis: "order_date",
    allowsLimit: false,
    allowsView: true,
    definition: defineTool(
      "repeatCustomers",
      "Repeat vs. new customer orders, repeat customer count, multi-order customer count, repeat order share %, " +
        "and monthly repeat customer trend (filtered by order date).",
      { view: REPEAT_VIEW_PROPERTY },
    ),
    run: (lines, range, opts) => {
      const result = repeatCustomers(lines, range, opts.filter);
      if (opts.view) {
        return { ...result, view: opts.view } as ReturnType<typeof repeatCustomers> & { view?: "summary" | "trend" };
      }
      return result;
    },
  },

  returnsByProduct: {
    name: "returnsByProduct",
    dateBasis: "return_date",
    allowsLimit: false,
    allowsGroupBy: true,
    definition: defineTool(
      "returnsByProduct",
      "Returned products and refund amounts for returns that happened in a date range, or top return reasons when groupBy='reason'. " +
        "Filtered by RETURN date, not order date, so an old order returned in the range is included.",
      { groupBy: RETURN_GROUP_BY_PROPERTY },
    ),
    run: (lines, range, opts) =>
      opts.groupBy === "reason"
        ? returnsByReason(lines, range, opts.filter)
        : returnsByProduct(lines, range, opts.filter),
  },

  salesByChannel: {
    name: "salesByChannel",
    dateBasis: "order_date",
    allowsLimit: false,
    definition: defineTool(
      "salesByChannel",
      "Sales revenue, distinct order count, and percentage split broken down by sales channel " +
        "(e.g. Online Store vs Point of Sale, filtered by order date, before refunds).",
    ),
    run: (lines, range, opts) => salesByChannel(lines, range, opts.filter),
  },

  salesByDay: {
    name: "salesByDay",
    dateBasis: "order_date",
    allowsLimit: false,
    definition: defineTool(
      "salesByDay",
      "Sales per day for orders placed in a date range (filtered by order date, before refunds). " +
        "Every day in the range is returned, with 0 for days without orders.",
    ),
    run: (lines, range, opts) => salesByDay(lines, range, opts.filter),
  },

  topProductsByRevenue: {
    name: "topProductsByRevenue",
    dateBasis: "order_date",
    allowsLimit: true,
    definition: defineTool(
      "topProductsByRevenue",
      "Products ranked by revenue for orders placed in a date range (filtered by order date, before refunds).",
      { limit: LIMIT_PROPERTY },
    ),
    run: (lines, range, opts) => topProductsByRevenue(lines, range, opts.limit, opts.filter),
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
    pattern: /\broas\b|return on ad(?:vertising)? spend|ad spend|\b(?:meta|facebook|google|tiktok) ads\b/i,
  },
  {
    id: "customer_lifetime_value",
    label: "customer lifetime value",
    pattern: /customer lifetime value|\bclv\b|\bltv\b|lifetime value/i,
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
    pattern: /inventory|stock levels?|units in stock|\bin stock\b|stock on hand|left in stock/i,
  },
  {
    id: "marketing_attribution",
    label: "marketing attribution",
    pattern: /marketing attribution|\battribution\b|campaign performance|traffic source/i,
  },
];

/**
 * Returns the first unsupported metric mentioned in `text`, or null.
 * The data has no ad spend, cost, inventory or attribution fields,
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
          "Supported metrics are average order value, orders by day, product sales and returns, repeat customers, returns by product, sales by channel, sales by day and top products by revenue.",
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
      preset: ToolRangePreset | null;
      limit: number;
      filter: MetricFilter;
      groupBy: "product" | "reason" | null;
      view: "summary" | "trend" | null;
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

const SENTINEL_NULLS = new Set([
  "",
  "null",
  "nil",
  "none",
  "undefined",
  "unset",
  "n/a",
  "na",
  "false",
  "-",
]);

const WILDCARD_FILTERS = new Set([
  "all",
  "all channels",
  "all sales channels",
  "all categories",
  "all product categories",
  "all products",
  "all items",
  "any",
  "any channel",
  "any category",
  "any product",
  "every",
  "every channel",
  "every category",
  "everything",
  "overall",
  "total",
  "storewide",
  "entire store",
  "no filter",
  "*",
]);

function stripNullishString(raw: unknown, lenient: boolean): unknown {
  if (!lenient || typeof raw !== "string") return raw;
  return SENTINEL_NULLS.has(raw.trim().toLowerCase()) ? null : raw;
}

function normalizeFilterToken(raw: string, lenient: boolean): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!lenient) return trimmed;
  const collapsed = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (SENTINEL_NULLS.has(collapsed) || WILDCARD_FILTERS.has(collapsed)) {
    return null;
  }
  if (collapsed.startsWith("all ") && collapsed.length > 4) {
    return trimmed.slice(4).trim() || null;
  }
  return trimmed;
}

function normalizePreset(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const key = raw.trim().toLowerCase().replace(/[\s_-]+/g, "");
  switch (key) {
    case "thisweek":
    case "currentweek":
      return "thisWeek";
    case "lastweek":
    case "pastweek":
    case "previousweek":
      return "lastWeek";
    case "thismonth":
    case "currentmonth":
      return "thisMonth";
    case "lastmonth":
    case "pastmonth":
    case "previousmonth":
      return "lastMonth";
    case "last30days":
    case "past30days":
    case "30days":
    case "30d":
      return "last30Days";
    case "alltime":
    case "all":
    case "default":
    case "full":
    case "fullcoverage":
    case "season":
    case "thisseason":
    case "overall":
      return "allTime";
    default:
      return raw;
  }
}

function validateFilterField(
  tool: ToolName,
  raw: unknown,
  lenient: boolean,
): { ok: true; value: string | null } | ToolError {
  const cleanedRaw = stripNullishString(raw, lenient);
  if (isAbsent(cleanedRaw)) return { ok: true, value: null };
  if (lenient && Array.isArray(cleanedRaw)) {
    const parts = cleanedRaw
      .filter((v): v is string => typeof v === "string")
      .map((v) => normalizeFilterToken(v, true))
      .filter((v): v is string => v !== null);
    return { ok: true, value: parts.length > 0 ? parts.join(", ") : null };
  }
  if (typeof cleanedRaw !== "string") {
    return fail(tool, "invalid_arguments", "Filter fields must be strings.");
  }
  return { ok: true, value: normalizeFilterToken(cleanedRaw, lenient) };
}

function validateArguments(
  spec: ToolSpec<ToolName>,
  raw: unknown,
  options: ExecuteToolOptions,
): Validated {
  const tool = spec.name;
  const today = options.today;
  const lenient = options.lenient === true;
  const parsedArgs = parseArguments(raw);

  if (parsedArgs === null) {
    return fail(tool, "invalid_arguments", "Arguments must be a JSON object.");
  }

  const allowed = new Set<string>(
    Object.keys(spec.definition.function.parameters.properties),
  );

  const args: Record<string, unknown> = { ...parsedArgs };

  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) {
      if (lenient) {
        delete args[key];
      } else {
        return fail(tool, "invalid_arguments", "Arguments contain a field this tool does not accept.");
      }
    }
  }

  // channel and category filters
  const channelChecked = validateFilterField(tool, args.channel, lenient);
  if (!channelChecked.ok) return channelChecked;
  const categoryChecked = validateFilterField(tool, args.category, lenient);
  if (!categoryChecked.ok) return categoryChecked;

  const filter: MetricFilter = {
    channel: channelChecked.value,
    category: categoryChecked.value,
  };

  // limit
  let limit = DEFAULT_TOP_PRODUCTS_LIMIT;
  const rawLimitArg = stripNullishString(args.limit, lenient);

  if (spec.allowsLimit && !isAbsent(rawLimitArg)) {
    const l =
      lenient && typeof rawLimitArg === "string" && /^\d+$/.test(rawLimitArg.trim())
        ? Number(rawLimitArg.trim())
        : rawLimitArg;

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

  // groupBy (returnsByProduct)
  let groupBy: "product" | "reason" | null = null;
  const rawGroupByArg = stripNullishString(args.groupBy, lenient);
  if (spec.allowsGroupBy && !isAbsent(rawGroupByArg)) {
    const normalizedGroupBy =
      lenient && typeof rawGroupByArg === "string" ? rawGroupByArg.trim().toLowerCase() : rawGroupByArg;
    if (normalizedGroupBy !== "product" && normalizedGroupBy !== "reason") {
      return fail(tool, "invalid_arguments", "groupBy must be 'product' or 'reason'.");
    }
    groupBy = normalizedGroupBy;
  }

  // view (repeatCustomers)
  let view: "summary" | "trend" | null = null;
  const rawViewArg = stripNullishString(args.view, lenient);
  if (spec.allowsView && !isAbsent(rawViewArg)) {
    const normalizedView =
      lenient && typeof rawViewArg === "string" ? rawViewArg.trim().toLowerCase() : rawViewArg;
    if (normalizedView !== "summary" && normalizedView !== "trend") {
      return fail(tool, "invalid_arguments", "view must be 'summary' or 'trend'.");
    }
    view = normalizedView;
  }

  const rawPresetBase = stripNullishString(args.preset, lenient);
  const rawPreset = lenient ? normalizePreset(rawPresetBase) : rawPresetBase;
  const start = stripNullishString(args.start, lenient);
  const end = stripNullishString(args.end, lenient);
  const hasPreset = !isAbsent(rawPreset);
  const hasStart = !isAbsent(start);
  const hasEnd = !isAbsent(end);

  if (hasPreset && (hasStart || hasEnd)) {
    if (lenient && hasStart && hasEnd) {
      // Fall through to explicit range when model sent both in lenient mode.
    } else {
      return fail(
        tool,
        "conflicting_range_inputs",
        "Use either a preset or start and end dates, not both.",
      );
    }
  }

  // preset path (when not overridden by explicit dates in lenient mode)
  if (hasPreset && !(lenient && hasStart && hasEnd)) {
    if (
      typeof rawPreset !== "string" ||
      !(RANGE_PRESETS as readonly string[]).includes(rawPreset)
    ) {
      return fail(
        tool,
        "invalid_preset",
        `preset must be one of: ${RANGE_PRESETS.join(", ")}.`,
      );
    }

    try {
      let range: DateRange;
      if (rawPreset === "allTime") {
        const endDate = today ?? options.defaultRange?.end ?? DEFAULT_DATASET_AS_OF;
        const startDate = options.defaultRange?.start ?? DEFAULT_COVERAGE_START;
        range = { start: startDate <= endDate ? startDate : endDate, end: endDate };
      } else {
        range = resolveRange(rawPreset as RangePreset, today);
      }
      assertRange(range);

      return {
        ok: true,
        range,
        rangeSource: "preset",
        preset: rawPreset as ToolRangePreset,
        limit,
        filter,
        groupBy,
        view,
      };
    } catch {
      return fail(
        tool,
        "invalid_range",
        "The preset could not be resolved to a valid date range.",
      );
    }
  }

  // explicit date path or defaultRange fallback
  if (!hasStart && !hasEnd) {
    if (options.defaultRange) {
      try {
        assertRange(options.defaultRange);
        return {
          ok: true,
          range: options.defaultRange,
          rangeSource: "preset",
          preset: "allTime",
          limit,
          filter,
          groupBy,
          view,
        };
      } catch {
        // fall through to missing_range
      }
    }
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
    filter,
    groupBy,
    view,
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
  /** Fallback team default range when dates are omitted in live chat. */
  defaultRange?: DateRange;
  /** Accept tolerant LLM formatting (preset casing/snake_case, extra null fields). */
  lenient?: boolean;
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
    checked = validateArguments(spec, args, options);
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
    const data = spec.run(parsed.lines, checked.range, {
      limit: checked.limit,
      filter: checked.filter,
      groupBy: checked.groupBy,
      view: checked.view,
    });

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
