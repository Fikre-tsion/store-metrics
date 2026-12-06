/**
 * lib/stream-protocol.ts
 *
 * The /api/chat success response is a Server-Sent Events body
 * (Content-Type: text/event-stream). Each event is
 *
 *     event: <type>\n
 *     data: <one line of JSON>\n
 *     \n
 *
 * Event types:
 *   meta   {asOf, coverageStart, coverageEnd}   once, first
 *   text   {delta}                              zero or more, in order
 *   data   <ChartPayload>                       zero or more (see chart-data.ts)
 *   error  {code, message}                      terminal, instead of done
 *   done   {}                                   terminal on success
 *
 * Exactly one of `done` / `error` ends a healthy stream. A stream that closes
 * without either was cut off and must be treated as a failure by the client.
 * Errors found BEFORE streaming starts use normal HTTP status codes with a JSON
 * body {error:{code,message}} instead.
 *
 * Shared by the server and the browser: no Node-only imports.
 */

import type { ChartPayload } from "./chart-data";

export interface DatasetInfo {
  asOf: string;
  coverageStart: string;
  coverageEnd: string;
}

export type StreamEvent =
  | { type: "meta"; dataset: DatasetInfo }
  | { type: "text"; delta: string }
  | { type: "data"; chart: ChartPayload }
  | { type: "error"; code: string; message: string }
  | { type: "done" };

export function encodeSseEvent(event: StreamEvent): string {
  let payload: unknown;
  switch (event.type) {
    case "meta":
      payload = event.dataset;
      break;
    case "text":
      payload = { delta: event.delta };
      break;
    case "data":
      payload = event.chart;
      break;
    case "error":
      payload = { code: event.code, message: event.message };
      break;
    case "done":
      payload = {};
      break;
  }
  // JSON.stringify escapes newlines, so the data field is always a single line.
  return `event: ${event.type}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toEvent(type: string, payload: unknown): StreamEvent | null {
  if (!isRecord(payload)) return null;

  switch (type) {
    case "meta":
      return typeof payload.asOf === "string" &&
        typeof payload.coverageStart === "string" &&
        typeof payload.coverageEnd === "string"
        ? {
            type: "meta",
            dataset: {
              asOf: payload.asOf,
              coverageStart: payload.coverageStart,
              coverageEnd: payload.coverageEnd,
            },
          }
        : null;
    case "text":
      return typeof payload.delta === "string" ? { type: "text", delta: payload.delta } : null;
    case "data":
      return typeof payload.type === "string" && typeof payload.id === "string"
        ? { type: "data", chart: payload as unknown as ChartPayload }
        : null;
    case "error":
      return typeof payload.code === "string" && typeof payload.message === "string"
        ? { type: "error", code: payload.code, message: payload.message }
        : null;
    case "done":
      return { type: "done" };
    default:
      return null;
  }
}

/**
 * Incremental SSE parser. Feed it decoded text in any chunking; it calls
 * onEvent once per complete, valid event and silently skips anything else.
 */
export function createSseParser(onEvent: (event: StreamEvent) => void) {
  let buffer = "";

  const handleBlock = (block: string) => {
    let type = "";
    const dataLines: string[] = [];
    for (const rawLine of block.split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      if (line.startsWith(":")) continue;
      if (line.startsWith("event:")) type = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    if (!type || dataLines.length === 0) return;
    let payload: unknown;
    try {
      payload = JSON.parse(dataLines.join("\n"));
    } catch {
      return;
    }
    const event = toEvent(type, payload);
    if (event) onEvent(event);
  };

  return {
    push(chunk: string) {
      buffer += chunk.replace(/\r\n/g, "\n");
      let index: number;
      while ((index = buffer.indexOf("\n\n")) !== -1) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        if (block.trim()) handleBlock(block);
      }
    },
    /** Call when the byte stream ends; flushes a final unterminated block. */
    end() {
      if (buffer.trim()) handleBlock(buffer);
      buffer = "";
    },
  };
}
