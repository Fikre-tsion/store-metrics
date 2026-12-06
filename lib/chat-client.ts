/**
 * lib/chat-client.ts
 *
 * Browser-side helpers for talking to POST /api/chat. No React, no Node-only
 * imports, so the logic is testable on its own.
 *
 * The wire format is documented in lib/stream-protocol.ts and README.md.
 */

import { createSseParser } from "./stream-protocol";
import type { StreamEvent } from "./stream-protocol";
import type { ChartPayload } from "./chart-data";

/** Limits enforced by the server (lib/chat.ts). */
export const MAX_REQUEST_MESSAGES = 20;
export const MAX_MESSAGE_CHARS = 4_000;

export type MessageStatus = "streaming" | "done" | "error" | "stopped";

export interface UIMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  charts: ChartPayload[];
  status: MessageStatus;
  error?: { code: string; message: string };
}

export interface RequestMessage {
  role: "user" | "assistant";
  content: string;
}

let counter = 0;

export function newId(): string {
  counter += 1;
  return `m${Date.now().toString(36)}${counter}`;
}

/**
 * Builds the request body from the visible conversation. Failed or empty
 * assistant replies are left out, long messages are cut to the server limit,
 * and only the most recent messages are sent.
 */
export function buildRequestMessages(history: UIMessage[]): RequestMessage[] {
  const usable: RequestMessage[] = [];

  for (const message of history) {
    if (message.role === "assistant") {
      const complete = message.status === "done" || message.status === "stopped";
      if (!complete || message.content.trim().length === 0) continue;
    }
    if (message.content.trim().length === 0) continue;

    usable.push({
      role: message.role,
      content: message.content.slice(0, MAX_MESSAGE_CHARS),
    });
  }

  return usable.slice(-MAX_REQUEST_MESSAGES);
}

export class ChatClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

const FALLBACK_MESSAGES: Record<string, string> = {
  network: "Couldn't reach the server. Check your connection and try again.",
  stream_incomplete: "The response was interrupted before it finished. Please try again.",
  bad_response: "The server sent an unexpected response. Please try again.",
  rate_limited: "Too many requests. Please wait a moment and try again.",
  forbidden_origin: "This request was blocked for security reasons.",
  missing_configuration: "The AI assistant is not configured yet.",
};

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: unknown }).name === "AbortError"
  );
}

export function describeError(error: unknown): { code: string; message: string } {
  if (error instanceof ChatClientError) {
    return { code: error.code, message: error.message };
  }
  return { code: "unknown", message: "Something went wrong. Please try again." };
}

/** Errors where sending the same question again will not help. */
export function isRetryable(code: string): boolean {
  return code !== "missing_configuration" && code !== "forbidden_origin";
}

async function readError(response: Response): Promise<ChatClientError> {
  let code = `http_${response.status}`;
  let message = "The request failed. Please try again.";

  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const err = (body as { error: unknown }).error;
      if (typeof err === "object" && err !== null) {
        const e = err as { code?: unknown; message?: unknown };
        if (typeof e.code === "string") code = e.code;
        if (typeof e.message === "string") message = e.message;
      }
    }
  } catch {
    // keep the generic message
  }

  return new ChatClientError(code, FALLBACK_MESSAGES[code] ?? message, response.status);
}

/**
 * Sends the conversation and calls onEvent for every event as it arrives.
 * Resolves after a terminal event (`done` or `error`). Rejects with
 * ChatClientError for HTTP errors, dropped connections and streams that end
 * without a terminal event, and with an AbortError when the caller aborts.
 */
export async function streamChat(options: {
  messages: RequestMessage[];
  signal?: AbortSignal;
  onEvent: (event: StreamEvent) => void;
  fetchImpl?: typeof fetch;
  url?: string;
}): Promise<void> {
  const doFetch = options.fetchImpl ?? fetch;

  let response: Response;
  try {
    response = await doFetch(options.url ?? "/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: options.messages }),
      signal: options.signal,
    });
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new ChatClientError("network", FALLBACK_MESSAGES.network);
  }

  if (!response.ok) throw await readError(response);

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.includes("text/event-stream") || !response.body) {
    throw new ChatClientError("bad_response", FALLBACK_MESSAGES.bad_response);
  }

  let terminal = false;
  const parser = createSseParser((event) => {
    if (event.type === "done" || event.type === "error") terminal = true;
    options.onEvent(event);
  });

  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
    parser.end();
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (!terminal) {
      throw new ChatClientError("stream_incomplete", FALLBACK_MESSAGES.stream_incomplete);
    }
    return;
  }

  if (!terminal) {
    throw new ChatClientError("stream_incomplete", FALLBACK_MESSAGES.stream_incomplete);
  }
}

/** Pure state transition for one assistant message. */
export function applyStreamEvent(message: UIMessage, event: StreamEvent): UIMessage {
  switch (event.type) {
    case "text":
      return { ...message, content: message.content + event.delta };
    case "data":
      return { ...message, charts: [...message.charts, event.chart] };
    case "error":
      return {
        ...message,
        status: "error",
        error: { code: event.code, message: event.message },
      };
    case "done":
      return message.status === "streaming" ? { ...message, status: "done" } : message;
    default:
      return message;
  }
}

/** Marks a message as failed or stopped after streamChat rejected. */
export function failMessage(message: UIMessage, error: unknown): UIMessage {
  if (isAbortError(error)) {
    return { ...message, status: "stopped" };
  }
  return { ...message, status: "error", error: describeError(error) };
}
