/**
 * lib/chat.ts
 *
 * Server-only orchestration for POST /api/chat.
 *
 * Responsibilities:
 * 1. Validate incoming chat requests.
 * 2. Refuse unsupported metrics before calling the model.
 * 3. Run a bounded OpenRouter tool-calling loop with REAL streaming:
 *    text deltas are forwarded as they arrive, tool-call arguments are
 *    accumulated and only executed once the model has finished the call.
 * 4. Execute all calculations through lib/tools.ts.
 * 5. Pass every tool result through the dataset-coverage guard
 *    (lib/coverage.ts) before the model or the client sees it.
 * 6. Emit chart-ready `data` events built only from guarded results.
 *
 * Response contract: see lib/stream-protocol.ts and README.md.
 *   - Problems found before streaming starts -> HTTP error + JSON body.
 *   - Everything after that -> 200 text/event-stream, ending in `done` or `error`.
 */

import {
  TOOL_NAMES,
  openRouterTools,
  createRequestLoader,
  executeTool,
  findUnsupportedMetric,
} from "./tools";
import { getDatasetConfig } from "./dataset";
import type { DatasetConfig, DatasetEnv } from "./dataset";
import { guardToolResult } from "./coverage";
import { buildChartPayload } from "./chart-data";
import { encodeSseEvent } from "./stream-protocol";
import type { StreamEvent } from "./stream-protocol";

const OPENROUTER_URL =
  "https://openrouter.ai/api/v1/chat/completions";

const MAX_MESSAGES = 20;
const MAX_MESSAGE_CHARS = 4_000;
const MAX_BODY_BYTES = 100_000;

const MAX_ROUNDS = 5;
const MAX_CALLS_PER_ROUND = 6;
const MAX_TOTAL_CALLS = 12;

const MAX_TOOL_RESULT_CHARS = 40_000;
const MAX_COMPLETION_TOKENS = 1_500;
/** Connection timeout, and the longest allowed silence between stream chunks. */
const DEFAULT_TIMEOUT_MS = 30_000;
/** Whole-request ceiling, kept under common 60 s serverless limits. */
const DEFAULT_DEADLINE_MS = 55_000;

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

type OpenRouterToolCall = {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
};

type ModelMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: OpenRouterToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning?: string;
  reasoning_details?: unknown;
};

type ChatRequestBody = {
  messages: ChatMessage[];
};

type ChatErrorCode =
  | "invalid_request"
  | "missing_configuration"
  | "upstream_error"
  | "upstream_timeout"
  | "invalid_model_response"
  | "tool_limit_reached";

type ChatError = {
  error: {
    code: ChatErrorCode;
    message: string;
  };
};

type ChatDependencies = {
  env?: DatasetEnv & {
    OPENROUTER_API_KEY?: string;
    OPENROUTER_MODEL?: string;
  };
  fetch?: typeof fetch;
  /** Connection timeout and maximum idle time between stream chunks. */
  timeoutMs?: number;
  /** Ceiling for the whole request. */
  deadlineMs?: number;
  logError?: (message: string, error?: unknown) => void;
};

type ParsedCompletion = {
  content: string;
  toolCalls: OpenRouterToolCall[];
  finishReason: string | null;
  reasoning?: string;
  reasoningDetails?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value)
  );
}

function jsonError(
  status: number,
  code: ChatErrorCode,
  message: string,
): Response {
  const body: ChatError = {
    error: {
      code,
      message,
    },
  };

  return Response.json(body, { status });
}

function parseChatRequest(
  value: unknown,
):
  | {
      ok: true;
      data: ChatRequestBody;
    }
  | {
      ok: false;
      message: string;
    } {
  if (!isRecord(value) || !Array.isArray(value.messages)) {
    return {
      ok: false,
      message: "Request must contain a messages array.",
    };
  }

  if (
    value.messages.length === 0 ||
    value.messages.length > MAX_MESSAGES
  ) {
    return {
      ok: false,
      message: `Send between 1 and ${MAX_MESSAGES} messages.`,
    };
  }

  const messages: ChatMessage[] = [];

  for (const message of value.messages) {
    if (!isRecord(message)) {
      return {
        ok: false,
        message: "Each message must be an object.",
      };
    }

    if (
      message.role !== "user" &&
      message.role !== "assistant"
    ) {
      return {
        ok: false,
        message:
          "Only user and assistant messages are accepted.",
      };
    }

    if (
      typeof message.content !== "string" ||
      message.content.trim().length === 0
    ) {
      return {
        ok: false,
        message: "Every message must contain text.",
      };
    }

    if (message.content.length > MAX_MESSAGE_CHARS) {
      return {
        ok: false,
        message: `Each message must be at most ${MAX_MESSAGE_CHARS} characters.`,
      };
    }

    messages.push({
      role: message.role,
      content: message.content.trim(),
    });
  }

  if (messages[messages.length - 1].role !== "user") {
    return {
      ok: false,
      message: "The last message must be from the user.",
    };
  }

  return {
    ok: true,
    data: {
      messages,
    },
  };
}

/**
 * Read the request body with a real byte limit.
 */
async function readLimitedBody(
  request: Request,
): Promise<string> {
  const contentLength = request.headers.get("content-length");

  if (contentLength) {
    const declaredLength = Number(contentLength);

    if (
      Number.isFinite(declaredLength) &&
      declaredLength > MAX_BODY_BYTES
    ) {
      throw new Error("BODY_TOO_LARGE");
    }
  }

  if (!request.body) {
    throw new Error("EMPTY_BODY");
  }

  const reader = request.body.getReader();

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      totalBytes += value.byteLength;

      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel();
        throw new Error("BODY_TOO_LARGE");
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);

  let offset = 0;

  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(combined);
}

function buildSystemPrompt(dataset: DatasetConfig): string {
  return `
You are a Shopify store analytics assistant.

DATA SOURCE
You answer questions using the supplied Shopify Store Order History CSV, a historical export.

DATASET REFERENCE DATE
${dataset.asOf}. The data covers ${dataset.coverageStart} through ${dataset.coverageEnd}.
Relative periods (this week, last week, this month, last month, last 30 days, all time) are resolved by the tools against ${dataset.asOf}, NOT against the real current date.
- For relative periods, use preset: "thisWeek", "lastWeek", "thisMonth", "lastMonth", "last30Days", or "allTime".
- For vague dates ("this season", "since summer", "lately", "recently", "rn") or when no date is given, ALWAYS call the tool immediately using preset: "allTime" (${dataset.coverageStart} through ${dataset.coverageEnd}). Never ask the user to clarify dates instead of calling a tool.
- Labor Day 2025 was 2025-09-01 ("since labor day" => start: "2025-09-01", end: "${dataset.asOf}").

FILTERS & TOOL SELECTION
- Only pass channel when the user explicitly filters by a sales channel ("Online Store", "Point of Sale", "Shop app", "Instagram"); omit it or pass null otherwise (never pass "all" or "null" strings).
- Only pass category when the user explicitly filters by a product category or product type (e.g. "Jackets", "Sweaters", "Beanies, Scarves", "Hoodies", "Boots"), fixing obvious typos (e.g. "jakets" => "Jackets"). For jacket or winter jacket questions, pass category: "Jackets" (or "Outerwear"). Otherwise omit it or pass null.
- Tool mapping:
  * salesByDay: sales or revenue over time (supports channel/category filter)
  * salesByChannel: POS vs. online split or channel comparison
  * ordersByDay: distinct order count over time
  * averageOrderValue: average order value KPIs
  * topProductsByRevenue: best sellers / top products (supports limit, channel, category)
  * returnsByProduct: returns, refunds, or return rate (pass groupBy: "reason" for top return reasons)
  * productSalesAndReturns: reorder view / side-by-side comparison of gross product sales and returns/refunds in one bar chart (supports limit, channel, category). Use when the merchant asks for a reorder view, Black Friday reorder check, side-by-side product sales vs. returns, or which products are really selling net of returns.
  * repeatCustomers: repeat customers/buyers, multi-order customers, repeat share, or repeat growth (pass view: "trend" for growth over time, "summary" for share/counts)
- For general combined category questions (e.g. "sales and returns on jackets last week"), call both salesByDay and returnsByProduct in the same round. Only use productSalesAndReturns when asked for a reorder view, net selling after returns, or side-by-side per-product sales vs. returns.

IMPORTANT RULES

1. Never invent store metrics.
2. Never perform your own metric calculations when a tool exists.
3. Use the available tools for numerical store questions.
4. If a tool returns the error outside_data_coverage, the dataset has no information for that period. Say so plainly. Never describe it as zero sales, zero orders or zero returns.
5. If a result has coverage_warning about partial coverage, state clearly that it covers only the available portion and give that range. Never present it as the complete requested period.
6. A result with coverage_note is a covered period with no activity: zero or none is then a real result.
7. Return metrics represent recorded return information present in the supplied CSV. Do not claim complete historical return-date coverage unless the data explicitly supports it.
8. Do not invent unsupported metrics such as ad spend, ROAS, CAC, CLV/LTV, profit, profit margin, inventory/stock levels, or marketing attribution.
9. If a tool fails, explain that the requested data could not be retrieved. Never fabricate a replacement.
10. Sales, orders, AOV, repeat customers, and top products use order_date.
11. Returns use return_date.
12. Do not mix order dates and return dates.
13. The CSV is line-item grain. One order can occupy multiple rows. Distinct order counts must come from the tool logic.
14. Keep answers concise (2–4 short sentences) and merchant-friendly, in plain text only (no Markdown **bold**, tables, or headings): the app draws charts for the data separately. For series longer than 14 days, never compute week-by-week tables or list every day—state only the overall total, peak day, and takeaway.
15. State the date range used for the result, and that the data runs through ${dataset.asOf}.
16. When a tool succeeds with non-empty data, end your reply with one concise plain-language takeaway sentence naming the top product, channel, day, or reason from the tool result and what it means for stock planning or reorder decisions (without inventing stock counts).

AVAILABLE TOOLS

${TOOL_NAMES.map((name) => `- ${name}`).join("\n")}
`.trim();
}

/**
 * The tool schemas in lib/tools.ts are written for strict mode (every property
 * required, optional ones nullable). Free OpenRouter models and their
 * providers do not all accept `strict` or union types, so `strict` is removed
 * before sending. lib/tools.ts accepts omitted or null optional fields, so the
 * server-side validation is unchanged. The serialized request is covered by
 * scripts/test-chat-orchestration.ts.
 */
function stripStrict(tools: unknown): unknown {
  if (!Array.isArray(tools)) {
    return tools;
  }

  return tools.map((tool) => {
    if (!isRecord(tool)) {
      return tool;
    }

    const copy = {
      ...tool,
    };

    if (isRecord(copy.function)) {
      const functionCopy = {
        ...copy.function,
      };

      delete functionCopy.strict;

      if (isRecord(functionCopy.parameters)) {
        functionCopy.parameters = {
          ...functionCopy.parameters,
          required: [],
        };
      }

      copy.function = functionCopy;
    }

    delete copy.strict;

    return copy;
  });
}

// ---------------------------------------------------------------------------
// Errors and cancellation
// ---------------------------------------------------------------------------

class RoundError extends Error {
  constructor(
    readonly status: number,
    readonly code: ChatErrorCode,
    readonly publicMessage: string,
  ) {
    super(publicMessage);
  }
}

/** The browser went away or aborted: nothing more should be sent. */
class ClientAbort extends Error {}

type RunContext = {
  signal: AbortSignal;
  deadlineHit: () => boolean;
  abort: () => void;
  dispose: () => void;
};

function createRunContext(
  request: Request,
  deadlineMs: number,
): RunContext {
  const controller = new AbortController();
  let deadline = false;

  const timer = setTimeout(() => {
    deadline = true;
    controller.abort();
  }, deadlineMs);

  const onRequestAbort = () => controller.abort();

  if (request.signal.aborted) {
    controller.abort();
  } else {
    request.signal.addEventListener(
      "abort",
      onRequestAbort,
      { once: true },
    );
  }

  return {
    signal: controller.signal,
    deadlineHit: () => deadline,
    abort: () => controller.abort(),
    dispose: () => {
      clearTimeout(timer);
      request.signal.removeEventListener(
        "abort",
        onRequestAbort,
      );
    },
  };
}

type RoundHandle = {
  signal: AbortSignal;
  touch: () => void;
  clear: () => void;
  timedOut: () => boolean;
};

/** One upstream call: aborts on idle timeout or when the whole request aborts. */
function createRoundHandle(
  timeoutMs: number,
  parent: AbortSignal,
): RoundHandle {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  };

  const onParentAbort = () => controller.abort();

  if (parent.aborted) {
    controller.abort();
  } else {
    parent.addEventListener("abort", onParentAbort, {
      once: true,
    });
  }

  arm();

  return {
    signal: controller.signal,
    touch: arm,
    clear: () => {
      clearTimeout(timer);
      parent.removeEventListener("abort", onParentAbort);
    },
    timedOut: () => timedOut,
  };
}

const TIMEOUT_MESSAGE =
  "The AI service took too long to respond. Please try again.";

function classifyFailure(
  error: unknown,
  handle: RoundHandle,
  context: RunContext,
  fallback: RoundError,
): RoundError | ClientAbort {
  if (error instanceof RoundError) {
    return error;
  }

  if (context.signal.aborted) {
    return context.deadlineHit()
      ? new RoundError(502, "upstream_timeout", TIMEOUT_MESSAGE)
      : new ClientAbort();
  }

  if (handle.timedOut()) {
    return new RoundError(502, "upstream_timeout", TIMEOUT_MESSAGE);
  }

  return fallback;
}

// ---------------------------------------------------------------------------
// Upstream: one OpenRouter round
// ---------------------------------------------------------------------------

type RoundSource =
  | {
      kind: "sse";
      response: Response;
      handle: RoundHandle;
    }
  | {
      kind: "json";
      completion: ParsedCompletion;
    };

function parseCompletion(
  payload: unknown,
):
  | {
      ok: true;
      completion: ParsedCompletion;
    }
  | {
      ok: false;
      message: string;
    } {
  if (
    !isRecord(payload) ||
    !Array.isArray(payload.choices)
  ) {
    return {
      ok: false,
      message: "The model response was malformed.",
    };
  }

  const choice = payload.choices[0];

  if (
    !isRecord(choice) ||
    !isRecord(choice.message)
  ) {
    return {
      ok: false,
      message: "The model did not return a valid message.",
    };
  }

  const message = choice.message;

  const content =
    typeof message.content === "string"
      ? message.content
      : "";

  const toolCalls: OpenRouterToolCall[] = [];

  if (Array.isArray(message.tool_calls)) {
    for (const call of message.tool_calls) {
      if (
        !isRecord(call) ||
        !isRecord(call.function)
      ) {
        return {
          ok: false,
          message: "The model returned an invalid tool call.",
        };
      }

      if (
        typeof call.id !== "string" ||
        typeof call.function.name !== "string" ||
        typeof call.function.arguments !== "string"
      ) {
        return {
          ok: false,
          message: "The model returned an invalid tool call.",
        };
      }

      toolCalls.push({
        id: call.id,
        type: "function",
        function: {
          name: call.function.name,
          arguments: call.function.arguments,
        },
      });
    }
  }

  return {
    ok: true,
    completion: {
      content,
      toolCalls,
      finishReason:
        typeof choice.finish_reason === "string"
          ? choice.finish_reason
          : null,
      reasoning:
        typeof message.reasoning === "string"
          ? message.reasoning
          : undefined,
      reasoningDetails:
        message.reasoning_details,
    },
  };
}

function assertFinishReason(finishReason: string | null): void {
  if (finishReason === "length") {
    throw new RoundError(
      502,
      "invalid_model_response",
      "The AI response was cut off. Please ask a shorter question.",
    );
  }

  if (finishReason === "content_filter") {
    throw new RoundError(
      502,
      "invalid_model_response",
      "The AI service could not complete this response.",
    );
  }
}

/**
 * Sends one request and returns as soon as the response headers arrive.
 * A text/event-stream body is left unread for consumeRound. Anything else is
 * treated as a complete (non-streaming) completion: a documented fallback for
 * providers that ignore `stream: true`.
 */
async function openRound(
  messages: ModelMessage[],
  apiKey: string,
  model: string,
  dependencies: ChatDependencies,
  context: RunContext,
): Promise<RoundSource> {
  const fetcher = dependencies.fetch ?? fetch;
  const handle = createRoundHandle(
    dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    context.signal,
  );

  let response: Response;

  try {
    response = await fetcher(OPENROUTER_URL, {
      method: "POST",

      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },

      body: JSON.stringify({
        model,
        messages,
        tools: stripStrict(openRouterTools),
        tool_choice: "auto",
        temperature: 0.1,
        max_tokens: MAX_COMPLETION_TOKENS,
        stream: true,
      }),

      signal: handle.signal,
    });
  } catch (error) {
    handle.clear();

    const failure = classifyFailure(
      error,
      handle,
      context,
      new RoundError(
        502,
        "upstream_error",
        "The AI service could not be reached. Please try again.",
      ),
    );

    if (failure instanceof RoundError) {
      dependencies.logError?.(
        failure.code === "upstream_timeout"
          ? "OpenRouter request timed out."
          : "OpenRouter request failed.",
        error,
      );
    }

    throw failure;
  }

  if (!response.ok) {
    handle.clear();
    const rawDetail = await response.text().catch(() => "");
    const safeDetail = rawDetail.replace(/\s+/g, " ").trim().slice(0, 180);

    dependencies.logError?.(
      safeDetail
        ? `OpenRouter returned HTTP ${response.status}: ${safeDetail}`
        : `OpenRouter returned HTTP ${response.status}.`,
    );

    throw new RoundError(
      502,
      "upstream_error",
      "The AI service returned an error. Please try again.",
    );
  }

  const contentType =
    response.headers.get("content-type") ?? "";

  if (contentType.includes("text/event-stream")) {
    return { kind: "sse", response, handle };
  }

  let payload: unknown;

  try {
    payload = await response.json();
  } catch (error) {
    handle.clear();

    throw classifyFailure(
      error,
      handle,
      context,
      new RoundError(
        502,
        "invalid_model_response",
        "The AI service returned an unreadable response.",
      ),
    );
  }

  handle.clear();

  const parsed = parseCompletion(payload);

  if (!parsed.ok) {
    throw new RoundError(
      502,
      "invalid_model_response",
      parsed.message,
    );
  }

  assertFinishReason(parsed.completion.finishReason);

  return { kind: "json", completion: parsed.completion };
}

/**
 * Reads the next chunk but also rejects as soon as the signal aborts, so a
 * stalled upstream is cut off even if its body never errors by itself.
 */
function readOrAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) {
    return Promise.reject(new Error("aborted"));
  }

  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error("aborted"));

    signal.addEventListener("abort", onAbort, { once: true });

    reader.read().then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

type PartialToolCall = {
  id: string | undefined;
  name: string;
  args: string;
};

/**
 * Reads one round to the end, calling onText for every text delta as it
 * arrives. Tool calls are only returned once the stream has finished, so an
 * incomplete call can never be executed.
 */
async function consumeRound(
  source: RoundSource,
  onText: (delta: string) => void,
  dependencies: ChatDependencies,
  context: RunContext,
): Promise<ParsedCompletion> {
  if (source.kind === "json") {
    if (source.completion.content) {
      onText(source.completion.content);
    }

    return source.completion;
  }

  const { response, handle } = source;

  if (!response.body) {
    handle.clear();

    throw new RoundError(
      502,
      "invalid_model_response",
      "The AI service returned an unreadable response.",
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let buffer = "";
  let content = "";
  let reasoning = "";
  const reasoningDetails: unknown[] = [];
  let finishReason: string | null = null;
  const calls = new Map<number, PartialToolCall>();

  const bad = (message: string) =>
    new RoundError(502, "invalid_model_response", message);

  const processLine = (line: string): void => {
    if (!line || line.startsWith(":")) {
      return;
    }

    if (!line.startsWith("data:")) {
      return;
    }

    const data = line.slice(5).trim();

    if (data === "[DONE]") {
      return;
    }

    let chunk: unknown;

    try {
      chunk = JSON.parse(data);
    } catch {
      throw bad("The AI service returned an unreadable response.");
    }

    if (!isRecord(chunk)) {
      return;
    }

    if (chunk.error !== undefined) {
      dependencies.logError?.(
        "OpenRouter reported an error mid-stream.",
        chunk.error,
      );

      throw new RoundError(
        502,
        "upstream_error",
        "The AI service returned an error. Please try again.",
      );
    }

    const choice = Array.isArray(chunk.choices)
      ? chunk.choices[0]
      : undefined;

    if (!isRecord(choice)) {
      return; // for example a usage-only chunk
    }

    const delta = isRecord(choice.delta)
      ? choice.delta
      : isRecord(choice.message)
        ? choice.message
        : {};

    if (
      typeof delta.content === "string" &&
      delta.content.length > 0
    ) {
      content += delta.content;
      onText(delta.content);
    }

    if (typeof delta.reasoning === "string") {
      reasoning += delta.reasoning;
    }

    if (Array.isArray(delta.reasoning_details)) {
      reasoningDetails.push(...delta.reasoning_details);
    }

    if (Array.isArray(delta.tool_calls)) {
      delta.tool_calls.forEach((raw: unknown, position: number) => {
        if (!isRecord(raw)) {
          throw bad("The model returned an invalid tool call.");
        }

        const index =
          typeof raw.index === "number" ? raw.index : position;

        const entry: PartialToolCall = calls.get(index) ?? {
          id: undefined,
          name: "",
          args: "",
        };

        if (typeof raw.id === "string" && raw.id) {
          entry.id = raw.id;
        }

        if (isRecord(raw.function)) {
          if (
            typeof raw.function.name === "string" &&
            raw.function.name &&
            !entry.name
          ) {
            entry.name = raw.function.name;
          }

          if (typeof raw.function.arguments === "string") {
            entry.args += raw.function.arguments;
          }
        }

        calls.set(index, entry);
      });
    }

    if (typeof choice.finish_reason === "string") {
      finishReason = choice.finish_reason;
    }
  };

  try {
    while (true) {
      let result: ReadableStreamReadResult<Uint8Array>;

      try {
        result = await readOrAbort(reader, handle.signal);
      } catch (error) {
        throw classifyFailure(
          error,
          handle,
          context,
          new RoundError(
            502,
            "upstream_error",
            "The AI service connection was interrupted. Please try again.",
          ),
        );
      }

      if (result.done) {
        break;
      }

      handle.touch();

      buffer += decoder.decode(result.value, {
        stream: true,
      });

      let newline: number;

      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer
          .slice(0, newline)
          .replace(/\r$/, "");

        buffer = buffer.slice(newline + 1);
        processLine(line);
      }
    }

    buffer += decoder.decode();

    if (buffer.trim()) {
      processLine(buffer.replace(/\r$/, ""));
    }
  } finally {
    handle.clear();
    await reader.cancel().catch(() => undefined);
  }

  assertFinishReason(finishReason);

  const toolCalls: OpenRouterToolCall[] = [];

  if (calls.size > 0) {
    // A tool call is only complete once the model has said it is finished.
    if (finishReason === null) {
      throw bad(
        "The AI response ended before the tool request was complete.",
      );
    }

    for (const index of [...calls.keys()].sort((a, b) => a - b)) {
      const call = calls.get(index) as PartialToolCall;

      if (!call.name) {
        throw bad("The model returned an invalid tool call.");
      }

      toolCalls.push({
        id: call.id ?? `call_${index}`,
        type: "function",
        function: {
          name: call.name,
          arguments: call.args,
        },
      });
    }
  }

  return {
    content,
    toolCalls,
    finishReason,
    reasoning: reasoning || undefined,
    reasoningDetails:
      reasoningDetails.length > 0 ? reasoningDetails : undefined,
  };
}

// ---------------------------------------------------------------------------
// Tool results
// ---------------------------------------------------------------------------

function serializeForModel(
  payload: unknown,
  toolName: string,
): { text: string; tooLarge: boolean } {
  const serialized = JSON.stringify(payload);

  if (serialized.length > MAX_TOOL_RESULT_CHARS) {
    return {
      tooLarge: true,
      text: JSON.stringify({
        ok: false,
        tool: toolName,
        error: {
          code: "result_too_large",
          message:
            "The result is too large to pass to the AI. Try a shorter date range.",
        },
      }),
    };
  }

  return { text: serialized, tooLarge: false };
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

const SSE_HEADERS = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-cache, no-transform",
  "X-Accel-Buffering": "no",
  "X-Content-Type-Options": "nosniff",
};

function eventsResponse(
  events: StreamEvent[],
): Response {
  return new Response(
    events.map(encodeSseEvent).join(""),
    {
      status: 200,
      headers: SSE_HEADERS,
    },
  );
}

type RunArguments = {
  emit: (event: StreamEvent) => void;
  first: RoundSource;
  messages: ModelMessage[];
  apiKey: string;
  model: string;
  dependencies: ChatDependencies;
  context: RunContext;
  dataset: DatasetConfig;
};

/** The tool-calling loop. Never throws: every failure becomes an `error` event. */
async function runConversation(
  args: RunArguments,
): Promise<void> {
  const {
    emit,
    messages,
    apiKey,
    model,
    dependencies,
    context,
    dataset,
  } = args;

  emit({
    type: "meta",
    dataset: {
      asOf: dataset.asOf,
      coverageStart: dataset.coverageStart,
      coverageEnd: dataset.coverageEnd,
    },
  });

  const loader = createRequestLoader();
  const window = {
    start: dataset.coverageStart,
    end: dataset.coverageEnd,
  };

  let totalToolCalls = 0;
  let emittedText = false;
  let source: RoundSource | null = args.first;

  try {
    for (
      let round = 0;
      round < MAX_ROUNDS;
      round += 1
    ) {
      if (context.signal.aborted && !context.deadlineHit()) {
        return;
      }

      if (source === null) {
        source = await openRound(
          messages,
          apiKey,
          model,
          dependencies,
          context,
        );
      }

      let needsSeparator = emittedText;

      const onText = (delta: string): void => {
        if (!delta) {
          return;
        }

        if (needsSeparator) {
          emit({ type: "text", delta: "\n\n" });
          needsSeparator = false;
        }

        emittedText = true;
        emit({ type: "text", delta });
      };

      const completion = await consumeRound(
        source,
        onText,
        dependencies,
        context,
      );

      source = null;

      const toolCalls = completion.toolCalls;

      if (toolCalls.length === 0) {
        if (!completion.content.trim()) {
          throw new RoundError(
            502,
            "invalid_model_response",
            "The AI service returned an empty answer.",
          );
        }

        emit({ type: "done" });
        return;
      }

      if (
        toolCalls.length > MAX_CALLS_PER_ROUND ||
        totalToolCalls + toolCalls.length > MAX_TOTAL_CALLS
      ) {
        throw new RoundError(
          502,
          "tool_limit_reached",
          "The assistant needed too many data operations to answer. Try a simpler question.",
        );
      }

      totalToolCalls += toolCalls.length;

      messages.push({
        role: "assistant",
        content: completion.content || null,
        tool_calls: toolCalls,

        ...(completion.reasoning
          ? { reasoning: completion.reasoning }
          : {}),

        ...(completion.reasoningDetails
          ? { reasoning_details: completion.reasoningDetails }
          : {}),
      });

      for (const [position, call] of toolCalls.entries()) {
        const toolName = call.function.name;

        let result: unknown;

        try {
          result = await executeTool(
            toolName,
            call.function.arguments,
            {
              loader,
              today: dataset.asOf,
              defaultRange: window,
              lenient: true,
              onInternalError: (error) =>
                dependencies.logError?.(
                  "A data operation failed.",
                  error,
                ),
            },
          );
        } catch {
          result = {
            ok: false,
            tool: toolName,
            error: {
              code: "tool_execution_failed",
              message:
                "The data operation could not be completed.",
            },
          };
        }

        const outcome = guardToolResult(
          result,
          toolName,
          window,
        );

        const serialized = serializeForModel(
          outcome.payload,
          toolName,
        );

        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name: toolName,
          content: serialized.text,
        });

        if (outcome.accepted && !serialized.tooLarge) {
          const chart = buildChartPayload(
            outcome.accepted,
            `r${round}-${position}`,
          );

          if (chart) {
            emit({ type: "data", chart });
          }
        }
      }
    }

    throw new RoundError(
      502,
      "tool_limit_reached",
      "The assistant reached its data-operation limit before completing the answer. Try a simpler question.",
    );
  } catch (error) {
    if (error instanceof ClientAbort) {
      return;
    }

    if (context.signal.aborted && !context.deadlineHit()) {
      return;
    }

    const failure =
      error instanceof RoundError
        ? error
        : context.deadlineHit()
          ? new RoundError(502, "upstream_timeout", TIMEOUT_MESSAGE)
          : new RoundError(
              502,
              "upstream_error",
              "The AI service could not complete this request. Please try again.",
            );

    if (!(error instanceof RoundError)) {
      dependencies.logError?.("Unexpected chat failure.", error);
    }

    emit({
      type: "error",
      code: failure.code,
      message: failure.publicMessage,
    });
  }
}

export async function handleChatRequest(
  request: Request,
  dependencies: ChatDependencies = {},
): Promise<Response> {
  let rawBody: string;

  try {
    rawBody =
      await readLimitedBody(request);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message ===
        "BODY_TOO_LARGE"
    ) {
      return jsonError(
        413,
        "invalid_request",
        "The request is too large.",
      );
    }

    return jsonError(
      400,
      "invalid_request",
      "The request body is missing or invalid.",
    );
  }

  let parsedBody: unknown;

  try {
    parsedBody = JSON.parse(rawBody);
  } catch {
    return jsonError(
      400,
      "invalid_request",
      "The request body must contain valid JSON.",
    );
  }

  const parsedRequest =
    parseChatRequest(parsedBody);

  if (!parsedRequest.ok) {
    return jsonError(
      400,
      "invalid_request",
      parsedRequest.message,
    );
  }

  const env =
    dependencies.env ?? process.env;

  const apiKey =
    env.OPENROUTER_API_KEY;

  const model =
    env.OPENROUTER_MODEL;

  if (
    !apiKey ||
    apiKey ===
      "your_openrouter_api_key_here" ||
    !model ||
    model === "provider/model-name:free"
  ) {
    return jsonError(
      503,
      "missing_configuration",
      "The AI assistant is not configured yet.",
    );
  }

  const dataset = getDatasetConfig(env);

  const messages: ModelMessage[] = [
    {
      role: "system",
      content: buildSystemPrompt(dataset),
    },

    ...parsedRequest.data.messages.map(
      (message) => ({
        role: message.role,
        content: message.content,
      }),
    ),
  ];

  const latestUserMessage =
    parsedRequest.data.messages[
      parsedRequest.data.messages.length - 1
    ].content;

  const unsupported =
    findUnsupportedMetric(
      latestUserMessage,
    );

  if (unsupported) {
    return eventsResponse([
      {
        type: "meta",
        dataset: {
          asOf: dataset.asOf,
          coverageStart: dataset.coverageStart,
          coverageEnd: dataset.coverageEnd,
        },
      },
      {
        type: "text",
        delta:
          `I can't calculate ${unsupported.label} from the available Shopify export. ` +
          `The current dataset supports sales, sales by channel, orders, average order value, ` +
          `top products by revenue, repeat customers, and recorded returns.`,
      },
      { type: "done" },
    ]);
  }

  const context = createRunContext(
    request,
    dependencies.deadlineMs ?? DEFAULT_DEADLINE_MS,
  );

  // The first upstream call happens before the response is created, so
  // configuration, connection and provider problems still get a real HTTP
  // status. Everything after this point is reported in-band.
  let first: RoundSource;

  try {
    first = await openRound(
      messages,
      apiKey,
      model,
      dependencies,
      context,
    );
  } catch (error) {
    context.dispose();

    if (error instanceof RoundError) {
      return jsonError(
        error.status,
        error.code,
        error.publicMessage,
      );
    }

    return new Response(null, { status: 499 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;

      const emit = (event: StreamEvent): void => {
        if (closed) {
          return;
        }

        try {
          controller.enqueue(
            encoder.encode(encodeSseEvent(event)),
          );
        } catch {
          closed = true;
        }
      };

      void runConversation({
        emit,
        first,
        messages,
        apiKey,
        model,
        dependencies,
        context,
        dataset,
      }).finally(() => {
        context.dispose();

        if (!closed) {
          closed = true;

          try {
            controller.close();
          } catch {
            // already closed by a client cancel
          }
        }
      });
    },

    cancel() {
      context.abort();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: SSE_HEADERS,
  });
}
