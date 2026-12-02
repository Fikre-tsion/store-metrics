
/**
 * lib/tools.ts
 *
 * Server-side analytics tool layer for the Shopify Store Analytics assistant.
 * All calculations are delegated to lib/metrics.ts.
 */

import {
  MAX_RANGE_DAYS,
  averageOrderValue,
  isValidIsoDate,
  loadOrderLines,
  ordersByDay,
  resolveRange,
  returnsByProduct,
  salesByDay,
  topProductsByRevenue,
  type DateRange,
  type OrderLine,
  type RangePreset,
  type AverageOrderValueResult,
  type DailyOrders,
  type DailySales,
  type ProductReturns,
  type ProductRevenue,
} from "./metrics";

// ---------------------------------------------------------------------------
// Constants and types
// ---------------------------------------------------------------------------

export const DEFAULT_TOP_PRODUCTS_LIMIT = 10;
export const MAX_TOP_PRODUCTS_LIMIT = 100;

export const TOOL_NAMES = [
  "averageOrderValue",
  "ordersByDay",
  "returnsByProduct",
  "salesByDay",
  "topProductsByRevenue",
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export type ToolErrorCode =
  | "invalid_input"
  | "invalid_date_range"
  | "unsupported_metric"
  | "unknown_tool"
  | "data_load_failed"
  | "internal_error";

export interface ToolRange extends DateRange {
  preset: RangePreset | null;
}

interface ToolDataMap {
  averageOrderValue: AverageOrderValueResult;
  ordersByDay: DailyOrders[];
  returnsByProduct: ProductReturns[];
  salesByDay: DailySales[];
  topProductsByRevenue: ProductRevenue[];
}

export type ToolSuccess = {
  [N in ToolName]: {
    ok: true;
    tool: N;
    range: ToolRange;
    dateBasis: "order_date" | "return_date";
    data: ToolDataMap[N];
  };
}[ToolName];

export interface ToolFailure {
  ok: false;
  error: {
    code: ToolErrorCode;
    message: string;
  };
}

export type ToolResult = ToolSuccess | ToolFailure;

export interface ToolDependencies {
  loadLines?: () => Promise<{ lines: OrderLine[] }>;
  today?: string;
  logError?: (error: unknown) => void;
}

type ToolInput = {
  preset?: RangePreset;
  start?: string;
  end?: string;
  limit?: number;
};

type OpenRouterTool = {
  type: "function";
  function: {
    name: ToolName;
    description: string;
    parameters: {
      type: "object";
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties: false;
    };
  };
};

// ---------------------------------------------------------------------------
// OpenRouter tool definitions
// ---------------------------------------------------------------------------

const dateProperties = {
  preset: {
    type: "string",
    enum: ["thisWeek", "lastWeek", "thisMonth", "lastMonth"],
    description:
      "A named reporting period. Use this OR explicit start and end dates, never both.",
  },
  start: {
    type: "string",
    description: "Inclusive start date in YYYY-MM-DD format.",
  },
  end: {
    type: "string",
    description: "Inclusive end date in YYYY-MM-DD format.",
  },
};

const dateDescription =
  "Provide either preset (thisWeek, lastWeek, thisMonth, lastMonth) OR both start and end dates. Dates are inclusive and must use YYYY-MM-DD.";

function makeTool(
  name: ToolName,
  description: string,
  includeLimit = false,
): OpenRouterTool {
  const properties: Record<string, unknown> = { ...dateProperties };

  if (includeLimit) {
    properties.limit = {
      type: "integer",
      minimum: 1,
      maximum: MAX_TOP_PRODUCTS_LIMIT,
      description: `Maximum number of products to return. Defaults to ${DEFAULT_TOP_PRODUCTS_LIMIT}.`,
    };
  }

  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties,
        required: [],
        additionalProperties: false,
      },
    },
  };
}

export const openRouterTools: OpenRouterTool[] = [
  makeTool(
    "averageOrderValue",
    `Calculate average order value (AOV) for a reporting period. ${dateDescription} AOV is total line-item sales divided by distinct orders. Returns total sales, order count, and average order value. AOV is null when there are no orders. Uses order_date.`,
  ),
  makeTool(
    "ordersByDay",
    `Count distinct Shopify orders for every calendar day in a reporting period, including days with zero orders. Multiple line items belonging to one order count as one order. ${dateDescription} Uses order_date.`,
  ),
  makeTool(
    "returnsByProduct",
    `Summarize returned products for a reporting period, including returned line items, units on returned lines, and refund amounts. The period is filtered by return_date, not order_date. ${dateDescription}`,
  ),
  makeTool(
    "salesByDay",
    `Calculate daily sales for every calendar day in a reporting period, including zero-sales days. Sales are the sum of line_total and refunds are not subtracted. ${dateDescription} Uses order_date.`,
  ),
  makeTool(
    "topProductsByRevenue",
    `Rank products by total revenue for a reporting period. Returns rank, product ID, product title, revenue, units sold, and distinct order count. ${dateDescription} Uses order_date. Optionally provide a limit from 1 to ${MAX_TOP_PRODUCTS_LIMIT}; default is ${DEFAULT_TOP_PRODUCTS_LIMIT}.`,
    true,
  ),
];

// ---------------------------------------------------------------------------
// Request-scoped loader
// ---------------------------------------------------------------------------

/**
 * Shares one loading promise among tool executions in a single request.
 * No global cache is created.
 */
export function createRequestLoader(
  loader: () => Promise<{ lines: OrderLine[] }>,
): () => Promise<{ lines: OrderLine[] }> {
  let pending: Promise<{ lines: OrderLine[] }> | undefined;

  return () => {
    if (!pending) {
      pending = loader();
    }
    return pending;
  };
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

const VALID_PRESETS: readonly RangePreset[] = [
  "thisWeek",
  "lastWeek",
  "thisMonth",
  "lastMonth",
];

function failure(
  code: ToolErrorCode,
  message: string,
): ToolFailure {
  return {
    ok: false,
    error: { code, message },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function validateInput(
  tool: ToolName,
  input: unknown,
): { ok: true; value: ToolInput } | ToolFailure {
  if (!isRecord(input)) {
    return failure(
      "invalid_input",
      "Tool input must be a JSON object.",
    );
  }

  const allowedKeys =
    tool === "topProductsByRevenue"
      ? ["preset", "start", "end", "limit"]
      : ["preset", "start", "end"];

  for (const key of Object.keys(input)) {
    if (!allowedKeys.includes(key)) {
      return failure(
        "invalid_input",
        `Unexpected input property "${key}".`,
      );
    }
  }

  const hasPreset = Object.hasOwn(input, "preset");
  const hasStart = Object.hasOwn(input, "start");
  const hasEnd = Object.hasOwn(input, "end");

  if (hasPreset && (hasStart || hasEnd)) {
    return failure(
      "invalid_input",
      "Provide either a named preset or an explicit start/end range, not both.",
    );
  }

  if (hasPreset) {
    if (
      typeof input.preset !== "string" ||
      !VALID_PRESETS.includes(input.preset as RangePreset)
    ) {
      return failure(
        "invalid_input",
        `Invalid preset. Supported presets: ${VALID_PRESETS.join(", ")}.`,
      );
    }
  } else if (
    !hasStart ||
    !hasEnd ||
    typeof input.start !== "string" ||
    typeof input.end !== "string"
  ) {
    return failure(
      "invalid_input",
      "Provide either a valid preset or both start and end dates.",
    );
  }

  if (
    tool === "topProductsByRevenue" &&
    Object.hasOwn(input, "limit")
  ) {
    const limit = input.limit;

    if (
      typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_TOP_PRODUCTS_LIMIT
    ) {
      return failure(
        "invalid_input",
        `limit must be a whole number between 1 and ${MAX_TOP_PRODUCTS_LIMIT}.`,
      );
    }
  }

  return {
    ok: true,
    value: input as ToolInput,
  };
}

// ---------------------------------------------------------------------------
// Date range resolution
// ---------------------------------------------------------------------------

function resolveToolRange(
  input: ToolInput,
  today?: string,
): { ok: true; range: ToolRange } | ToolFailure {
  try {
    let range: DateRange;
    let preset: RangePreset | null = null;

    if (input.preset !== undefined) {
      preset = input.preset;
      range = resolveRange(preset, today);
    } else {
      if (
        !isValidIsoDate(input.start) ||
        !isValidIsoDate(input.end)
      ) {
        return failure(
          "invalid_date_range",
          "Both start and end must be real calendar dates formatted YYYY-MM-DD.",
        );
      }

      range = {
        start: input.start,
        end: input.end,
      };
    }

    // assertRange is imported dynamically from the same metrics module
    // through the direct validation below.
    const startTime = Date.parse(`${range.start}T00:00:00Z`);
    const endTime = Date.parse(`${range.end}T00:00:00Z`);

    if (
      !Number.isFinite(startTime) ||
      !Number.isFinite(endTime) ||
      startTime > endTime
    ) {
      return failure(
        "invalid_date_range",
        "The start date cannot be after the end date.",
      );
    }

    const dayCount =
      Math.round((endTime - startTime) / 86_400_000) + 1;

    if (dayCount > MAX_RANGE_DAYS) {
      return failure(
        "invalid_date_range",
        `The requested range exceeds the maximum of ${MAX_RANGE_DAYS} days.`,
      );
    }

    return {
      ok: true,
      range: {
        ...range,
        preset,
      },
    };
  } catch (error) {
    return failure(
      "invalid_date_range",
      error instanceof Error
        ? error.message
        : "The supplied date range is invalid.",
    );
  }
}

// ---------------------------------------------------------------------------
// Unsupported metric detection
// ---------------------------------------------------------------------------

const UNSUPPORTED_METRICS: {
  metric: string;
  patterns: RegExp[];
}[] = [
  {
    metric: "ROAS",
    patterns: [/\broas\b/i, /return on ad spend/i],
  },
  {
    metric: "Customer lifetime value",
    patterns: [
      /customer lifetime value/i,
      /\bclv\b/i,
      /\bltv\b/i,
    ],
  },
  {
    metric: "Repeat customer rate",
    patterns: [
      /repeat customer rate/i,
      /repeat purchase rate/i,
      /returning customer rate/i,
    ],
  },
  {
    metric: "Customer acquisition cost",
    patterns: [
      /customer acquisition cost/i,
      /\bcac\b/i,
    ],
  },
  {
    metric: "Profit margin",
    patterns: [
      /profit margin/i,
      /\bprofitability\b/i,
      /\bnet profit\b/i,
      /\bgross profit\b/i,
    ],
  },
  {
    metric: "Inventory levels",
    patterns: [
      /inventory levels?/i,
      /stock levels?/i,
      /remaining inventory/i,
      /how much stock/i,
    ],
  },
  {
    metric: "Marketing attribution",
    patterns: [
      /marketing attribution/i,
      /which marketing campaign/i,
      /campaign drove/i,
      /attributed sales/i,
    ],
  },
];

export function findUnsupportedMetric(
  question: string,
): { metric: string } | null {
  for (const item of UNSUPPORTED_METRICS) {
    if (item.patterns.some((pattern) => pattern.test(question))) {
      return { metric: item.metric };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Tool execution
// ---------------------------------------------------------------------------

function isToolName(value: unknown): value is ToolName {
  return (
    typeof value === "string" &&
    (TOOL_NAMES as readonly string[]).includes(value)
  );
}

const DATE_BASIS: Record<
  ToolName,
  "order_date" | "return_date"
> = {
  averageOrderValue: "order_date",
  ordersByDay: "order_date",
  returnsByProduct: "return_date",
  salesByDay: "order_date",
  topProductsByRevenue: "order_date",
};

export async function executeTool(
  toolName: unknown,
  input: unknown,
  dependencies: ToolDependencies = {},
): Promise<ToolResult> {
  if (!isToolName(toolName)) {
    const normalized =
      typeof toolName === "string" ? toolName.toLowerCase() : "";

    const unsupportedNames: Record<string, string> = {
      roas: "ROAS",
      customerlifetimevalue: "Customer lifetime value",
      repeatcustomerrate: "Repeat customer rate",
      customeracquisitioncost: "Customer acquisition cost",
      profitmargin: "Profit margin",
      inventorylevels: "Inventory levels",
      marketingattribution: "Marketing attribution",
    };

    const unsupported = Object.hasOwn(unsupportedNames, normalized)
      ? unsupportedNames[normalized]
      : undefined;

    if (unsupported) {
      return failure(
        "unsupported_metric",
        `${unsupported} is not supported by the available Shopify CSV data. Supported metrics: ${TOOL_NAMES.join(", ")}.`,
      );
    }

    return failure(
      "unknown_tool",
      `Unknown tool "${String(toolName)}".`,
    );
  }

  const validated = validateInput(toolName, input);
  if (!validated.ok) return validated;

  const inputValue = validated.value;

  const resolved = resolveToolRange(
    inputValue,
    dependencies.today,
  );

  if (!resolved.ok) return resolved;

  const range = resolved.range;

  const loader =
    dependencies.loadLines ??
    (async () => {
      const result = await loadOrderLines();
      return { lines: result.lines };
    });

  let lines: OrderLine[];

  try {
    const loaded = await loader();
    lines = loaded.lines;

    if (!Array.isArray(lines)) {
      throw new TypeError(
        "The data loader did not return an array of order lines.",
      );
    }
  } catch (error) {
    try {
      dependencies.logError?.(error);
    } catch {
      // Logging failures must not interrupt the response.
    }

    return failure(
      "data_load_failed",
      "Store data could not be loaded. Please try again later.",
    );
  }

  try {
    let data: ToolDataMap[ToolName];

    switch (toolName) {
      case "averageOrderValue":
        data = averageOrderValue(lines, range);
        break;

      case "ordersByDay":
        data = ordersByDay(lines, range);
        break;

      case "returnsByProduct":
        data = returnsByProduct(lines, range);
        break;

      case "salesByDay":
        data = salesByDay(lines, range);
        break;

      case "topProductsByRevenue":
        data = topProductsByRevenue(
          lines,
          range,
          inputValue.limit ?? DEFAULT_TOP_PRODUCTS_LIMIT,
        );
        break;
    }

    return {
      ok: true,
      tool: toolName,
      range,
      dateBasis: DATE_BASIS[toolName],
      data,
    } as ToolSuccess;
  } catch (error) {
    try {
      dependencies.logError?.(error);
    } catch {
      // Logging failures must not interrupt the response.
    }

    return failure(
      "internal_error",
      error instanceof Error
        ? `The ${toolName} calculation could not be completed: ${error.message}`
        : `The ${toolName} calculation could not be completed.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

export const toolRegistry: Record<
  ToolName,
  {
    definition: OpenRouterTool;
    execute: (
      input: unknown,
      dependencies?: ToolDependencies,
    ) => Promise<ToolResult>;
  }
> = {
  averageOrderValue: {
    definition: openRouterTools.find(
      (tool) => tool.function.name === "averageOrderValue",
    )!,
    execute: (input, dependencies) =>
      executeTool("averageOrderValue", input, dependencies),
  },

  ordersByDay: {
    definition: openRouterTools.find(
      (tool) => tool.function.name === "ordersByDay",
    )!,
    execute: (input, dependencies) =>
      executeTool("ordersByDay", input, dependencies),
  },

  returnsByProduct: {
    definition: openRouterTools.find(
      (tool) => tool.function.name === "returnsByProduct",
    )!,
    execute: (input, dependencies) =>
      executeTool("returnsByProduct", input, dependencies),
  },

  salesByDay: {
    definition: openRouterTools.find(
      (tool) => tool.function.name === "salesByDay",
    )!,
    execute: (input, dependencies) =>
      executeTool("salesByDay", input, dependencies),
  },

  topProductsByRevenue: {
    definition: openRouterTools.find(
      (tool) => tool.function.name === "topProductsByRevenue",
    )!,
    execute: (input, dependencies) =>
      executeTool("topProductsByRevenue", input, dependencies),
  },
};
