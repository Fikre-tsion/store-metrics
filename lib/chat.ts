/**
 * lib/chat.ts
 *
 * Server-only orchestration for POST /api/chat.
 *
 * Responsibilities:
 * 1. Validate incoming chat requests.
 * 2. Refuse unsupported metrics before calling the model.
 * 3. Run a bounded OpenRouter tool-calling loop.
 * 4. Execute all calculations through lib/tools.ts.
 * 5. Protect model results with dataset-coverage information.
 * 6. Return the model's final answer in a chunked response.
 */

import {
  TOOL_NAMES,
  openRouterTools,
  createRequestLoader,
  executeTool,
  findUnsupportedMetric,
} from "./tools";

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
const DEFAULT_TIMEOUT_MS = 30_000;

const RESPONSE_CHUNK_CHARS = 48;

/**
 * IMPORTANT:
 * This is the verified reporting window of the supplied CSV.
 *
 * Do NOT infer dataset coverage from the first/last transaction date.
 * A day with zero orders is still a covered day.
 */
const ORDER_DATE_COVERAGE = {
  start: "2025-05-01",
  end: "2025-10-31",
} as const;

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
  env?: {
    OPENROUTER_API_KEY?: string;
    OPENROUTER_MODEL?: string;
  };
  fetch?: typeof fetch;
  timeoutMs?: number;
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

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const parsed = new Date(`${value}T00:00:00Z`);

  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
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

function getAddisAbabaDate(): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());

  const getPart = (type: string): string =>
    parts.find((part) => part.type === type)?.value ?? "";

  return [
    getPart("year"),
    getPart("month"),
    getPart("day"),
  ].join("-");
}

function buildSystemPrompt(today: string): string {
  return `
You are a Shopify store analytics assistant.

TODAY
${today} in the Africa/Addis_Ababa time zone.

DATA SOURCE
You answer questions using the supplied Shopify Store Order History CSV.

KNOWN ORDER-DATE COVERAGE
${ORDER_DATE_COVERAGE.start} through ${ORDER_DATE_COVERAGE.end}.

IMPORTANT RULES

1. Never invent store metrics.
2. Never perform your own metric calculations when a tool exists.
3. Use the available tools for numerical store questions.
4. If the requested order-date range is outside the known dataset coverage, do not provide numerical results.
5. If the requested order-date range only partially overlaps the dataset, clearly say that the result covers only the available portion.
6. Never present a partial-period result as the complete requested period.
7. Return metrics represent recorded return information present in the supplied CSV. Do not claim complete historical return-date coverage unless the data explicitly supports it.
8. Do not invent unsupported metrics such as ROAS, CAC, CLV/LTV, profit, profit margin, inventory levels, or marketing attribution.
9. If a tool fails, explain that the requested data could not be retrieved. Never fabricate a replacement.
10. Sales, orders, AOV, and top products use order_date.
11. Returns use return_date.
12. Do not mix order dates and return dates.
13. The CSV is line-item grain. One order can occupy multiple rows. Distinct order counts must come from the tool logic.
14. Keep answers concise and merchant-friendly.
15. When useful, mention the date range used for the result.

AVAILABLE TOOLS

${TOOL_NAMES.map((name) => `- ${name}`).join("\n")}
`.trim();
}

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

      copy.function = functionCopy;
    }

    delete copy.strict;

    return copy;
  });
}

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

async function callOpenRouter(
  messages: ModelMessage[],
  apiKey: string,
  model: string,
  dependencies: ChatDependencies,
):
  Promise<
    | {
        ok: true;
        completion: ParsedCompletion;
      }
    | {
        ok: false;
        status: number;
        code:
          | "upstream_error"
          | "upstream_timeout"
          | "invalid_model_response";
        message: string;
      }
  > {
  const fetcher = dependencies.fetch ?? fetch;
  const timeoutMs =
    dependencies.timeoutMs ?? DEFAULT_TIMEOUT_MS;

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
      }),

      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "TimeoutError" ||
        error.name === "AbortError");

    dependencies.logError?.(
      timedOut
        ? "OpenRouter request timed out."
        : "OpenRouter request failed.",
      error,
    );

    return {
      ok: false,
      status: 502,
      code: timedOut
        ? "upstream_timeout"
        : "upstream_error",
      message: timedOut
        ? "The AI service took too long to respond. Please try again."
        : "The AI service could not be reached. Please try again.",
    };
  }

  if (!response.ok) {
    dependencies.logError?.(
      `OpenRouter returned HTTP ${response.status}.`,
    );

    return {
      ok: false,
      status: 502,
      code: "upstream_error",
      message:
        "The AI service returned an error. Please try again.",
    };
  }

  let payload: unknown;

  try {
    payload = await response.json();
  } catch {
    return {
      ok: false,
      status: 502,
      code: "invalid_model_response",
      message:
        "The AI service returned an unreadable response.",
    };
  }

  const parsed = parseCompletion(payload);

  if (!parsed.ok) {
    return {
      ok: false,
      status: 502,
      code: "invalid_model_response",
      message: parsed.message,
    };
  }

  if (parsed.completion.finishReason === "length") {
    return {
      ok: false,
      status: 502,
      code: "invalid_model_response",
      message:
        "The AI response was cut off. Please ask a shorter question.",
    };
  }

  if (
    parsed.completion.finishReason ===
    "content_filter"
  ) {
    return {
      ok: false,
      status: 502,
      code: "invalid_model_response",
      message:
        "The AI service could not complete this response.",
    };
  }

  return {
    ok: true,
    completion: parsed.completion,
  };
}

function getOrderCoverageWarning(
  range: unknown,
): string | null {
  if (!isRecord(range)) {
    return null;
  }

  const start = range.start;
  const end = range.end;

  if (!isIsoDate(start) || !isIsoDate(end)) {
    return null;
  }

  const outside =
    end < ORDER_DATE_COVERAGE.start ||
    start > ORDER_DATE_COVERAGE.end;

  if (outside) {
    return (
      `The requested order-date range ${start} to ${end} ` +
      `is outside the available dataset coverage ` +
      `(${ORDER_DATE_COVERAGE.start} to ` +
      `${ORDER_DATE_COVERAGE.end}). No numerical result ` +
      `should be reported for that period.`
    );
  }

  const partial =
    start < ORDER_DATE_COVERAGE.start ||
    end > ORDER_DATE_COVERAGE.end;

  if (!partial) {
    return null;
  }

  const effectiveStart =
    start < ORDER_DATE_COVERAGE.start
      ? ORDER_DATE_COVERAGE.start
      : start;

  const effectiveEnd =
    end > ORDER_DATE_COVERAGE.end
      ? ORDER_DATE_COVERAGE.end
      : end;

  return (
    `PARTIAL COVERAGE: The requested range is ${start} ` +
    `to ${end}, but the available order-date coverage is ` +
    `${ORDER_DATE_COVERAGE.start} to ` +
    `${ORDER_DATE_COVERAGE.end}. The result represents ` +
    `only ${effectiveStart} to ${effectiveEnd}.`
  );
}

function safeToolResult(
  result: unknown,
  toolName: string,
): string {
  if (!isRecord(result)) {
    return JSON.stringify({
      ok: false,
      tool: toolName,
      error: {
        code: "invalid_tool_result",
        message:
          "The tool returned an invalid result.",
      },
    });
  }

  let safeResult: unknown = result;

  if (result.ok === true) {
    const meta = isRecord(result.meta)
      ? result.meta
      : {};

    if (meta.dateBasis === "order_date") {
      const warning = getOrderCoverageWarning(
        result.range,
      );

      if (warning) {
        if (
          warning.startsWith(
            "The requested order-date range",
          )
        ) {
          safeResult = {
            ok: false,
            tool: toolName,
            error: {
              code: "outside_data_coverage",
              message: warning,
            },
          };
        } else {
          safeResult = {
            ...result,
            coverage_warning: warning,
          };
        }
      }
    }

    if (meta.dateBasis === "return_date") {
      safeResult = {
        ...result,
        coverage_warning:
          "Return figures represent recorded return information present in the supplied CSV. Complete return-date coverage has not been independently verified.",
      };
    }
  }

  const serialized = JSON.stringify(
    safeResult,
  );

  if (
    serialized.length >
    MAX_TOOL_RESULT_CHARS
  ) {
    return JSON.stringify({
      ok: false,
      tool: toolName,
      error: {
        code: "result_too_large",
        message:
          "The result is too large to pass to the AI. Try a shorter date range.",
      },
    });
  }

  return serialized;
}

function splitIntoChunks(
  value: string,
): string[] {
  const characters = Array.from(value);
  const chunks: string[] = [];

  for (
    let index = 0;
    index < characters.length;
    index += RESPONSE_CHUNK_CHARS
  ) {
    chunks.push(
      characters
        .slice(
          index,
          index + RESPONSE_CHUNK_CHARS,
        )
        .join(""),
    );
  }

  return chunks;
}

function textResponse(text: string): Response {
  const encoder = new TextEncoder();
  const chunks = splitIntoChunks(text);

  const stream =
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(
            encoder.encode(chunk),
          );
        }

        controller.close();
      },
    });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type":
        "text/plain; charset=utf-8",
      "Cache-Control":
        "no-cache, no-transform",
      "X-Content-Type-Options":
        "nosniff",
    },
  });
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
    !model
  ) {
    return jsonError(
      503,
      "missing_configuration",
      "The AI assistant is not configured yet.",
    );
  }

  const today =
    getAddisAbabaDate();

  const messages: ModelMessage[] = [
    {
      role: "system",
      content:
        buildSystemPrompt(today),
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
    return textResponse(
      `I can't calculate ${unsupported} from the available Shopify export. ` +
        `The current dataset supports sales, orders, average order value, ` +
        `top products by revenue, and recorded returns.`,
    );
  }

  /**
   * Request-scoped loader.
   *
   * Every tool call in this request shares the same
   * cached CSV load.
   */
  const loader =
    createRequestLoader();

  let totalToolCalls = 0;

  for (
    let round = 0;
    round < MAX_ROUNDS;
    round += 1
  ) {
    const upstream =
      await callOpenRouter(
        messages,
        apiKey,
        model,
        dependencies,
      );

    if (!upstream.ok) {
      return jsonError(
        upstream.status,
        upstream.code,
        upstream.message,
      );
    }

    const completion =
      upstream.completion;

    const toolCalls =
      completion.toolCalls;

    if (toolCalls.length === 0) {
      const answer =
        completion.content.trim();

      if (!answer) {
        return jsonError(
          502,
          "invalid_model_response",
          "The AI service returned an empty answer.",
        );
      }

      return textResponse(answer);
    }

    if (
      toolCalls.length >
        MAX_CALLS_PER_ROUND ||
      totalToolCalls +
          toolCalls.length >
        MAX_TOTAL_CALLS
    ) {
      return jsonError(
        502,
        "tool_limit_reached",
        "The assistant needed too many data operations to answer. Try a simpler question.",
      );
    }

    totalToolCalls +=
      toolCalls.length;

    messages.push({
      role: "assistant",
      content:
        completion.content ||
        null,
      tool_calls: toolCalls,

      ...(completion.reasoning
        ? {
            reasoning:
              completion.reasoning,
          }
        : {}),

      ...(completion.reasoningDetails
        ? {
            reasoning_details:
              completion.reasoningDetails,
          }
        : {}),
    });

    for (const call of toolCalls) {
      const toolName =
        call.function.name;

      let result: unknown;

      try {
        result =
          await executeTool(
            toolName,
            call.function.arguments,
            {
              loader,
              today,
            },
          );
      } catch {
        result = {
          ok: false,
          tool: toolName,
          error: {
            code:
              "tool_execution_failed",
            message:
              "The data operation could not be completed.",
          },
        };
      }

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        name: toolName,
        content:
          safeToolResult(
            result,
            toolName,
          ),
      });
    }
  }

  return jsonError(
    502,
    "tool_limit_reached",
    "The assistant reached its data-operation limit before completing the answer. Try a simpler question.",
  );
}