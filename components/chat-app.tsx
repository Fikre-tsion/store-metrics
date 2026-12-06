"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import { ChartCard, formatLongDate } from "@/components/charts";
import {
  applyStreamEvent,
  buildRequestMessages,
  failMessage,
  isRetryable,
  newId,
  streamChat,
} from "@/lib/chat-client";
import type { UIMessage } from "@/lib/chat-client";
import type { DatasetInfo } from "@/lib/stream-protocol";

const SUGGESTIONS = [
  "What were my sales last week?",
  "Show my orders by day.",
  "What is my average order value?",
  "Which products generated the most revenue?",
  "Which products were returned?",
  "Compare sales between October 20 and October 26.",
];

const FOCUS_RING =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600 dark:focus-visible:outline-blue-400";

function MessageView({
  message,
  onRetry,
  canRetry,
}: {
  message: UIMessage;
  onRetry: (id: string) => void;
  canRetry: boolean;
}) {
  if (message.role === "user") {
    return (
      <li className="flex justify-end">
        <div className="max-w-[85%] whitespace-pre-wrap break-words rounded-md bg-zinc-900 px-3.5 py-2 text-sm text-white dark:bg-zinc-100 dark:text-zinc-900">
          <span className="sr-only">You: </span>
          {message.content}
        </div>
      </li>
    );
  }

  const waiting = message.status === "streaming" && message.content === "" && message.charts.length === 0;

  return (
    <li className="space-y-3">
      <div className="text-sm leading-6 text-zinc-900 dark:text-zinc-100">
        <span className="sr-only">Assistant: </span>
        {waiting ? (
          <span className="text-zinc-500 dark:text-zinc-400">Working on it…</span>
        ) : (
          message.content && <p className="whitespace-pre-wrap break-words">{message.content}</p>
        )}
        {message.status === "stopped" && (
          <p className="mt-1 text-xs italic text-zinc-500 dark:text-zinc-400">
            {message.content || message.charts.length > 0 ? "Response stopped." : "You stopped this response."}
          </p>
        )}
      </div>

      {message.charts.map((chart) => (
        <ChartCard key={chart.id} chart={chart} />
      ))}

      {message.status === "error" && message.error && (
        <div
          role="alert"
          className="rounded-md border border-red-300 bg-red-50 px-3 py-2 text-sm text-red-900 dark:border-red-800/60 dark:bg-red-950/40 dark:text-red-200"
        >
          <p>{message.error.message}</p>
          {canRetry && isRetryable(message.error.code) && (
            <button
              type="button"
              onClick={() => onRetry(message.id)}
              className={`mt-2 rounded-sm border border-red-400 px-2.5 py-1 text-xs font-medium hover:bg-red-100 dark:border-red-700 dark:hover:bg-red-900/40 ${FOCUS_RING}`}
            >
              Try again
            </button>
          )}
        </div>
      )}
    </li>
  );
}

export function ChatApp({ dataset: initialDataset }: { dataset: DatasetInfo }) {
  const [messages, setMessages] = useState<UIMessage[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [dataset, setDataset] = useState<DatasetInfo>(initialDataset);

  const messagesRef = useRef<UIMessage[]>([]);
  const busyRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const commit = useCallback((next: UIMessage[]) => {
    messagesRef.current = next;
    setMessages(next);
  }, []);

  const patch = useCallback(
    (id: string, update: (message: UIMessage) => UIMessage) => {
      commit(messagesRef.current.map((m) => (m.id === id ? update(m) : m)));
    },
    [commit],
  );

  const run = useCallback(
    async (text: string, base: UIMessage[]) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      stickRef.current = true;

      const user: UIMessage = { id: newId(), role: "user", content: text, charts: [], status: "done" };
      const assistant: UIMessage = {
        id: newId(),
        role: "assistant",
        content: "",
        charts: [],
        status: "streaming",
      };
      commit([...base, user, assistant]);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        await streamChat({
          messages: buildRequestMessages([...base, user]),
          signal: controller.signal,
          onEvent: (event) => {
            if (event.type === "meta") setDataset(event.dataset);
            patch(assistant.id, (m) => applyStreamEvent(m, event));
          },
        });
        patch(assistant.id, (m) => (m.status === "streaming" ? { ...m, status: "done" } : m));
      } catch (error) {
        patch(assistant.id, (m) => failMessage(m, error));
      } finally {
        busyRef.current = false;
        abortRef.current = null;
        setBusy(false);
      }
    },
    [commit, patch],
  );

  const send = useCallback(
    (raw: string) => {
      const text = raw.trim();
      if (!text || busyRef.current) return;
      setInput("");
      void run(text, messagesRef.current);
    },
    [run],
  );

  const retry = useCallback(
    (assistantId: string) => {
      if (busyRef.current) return;
      const list = messagesRef.current;
      const index = list.findIndex((m) => m.id === assistantId);
      if (index < 1 || list[index - 1].role !== "user") return;
      void run(list[index - 1].content, list.slice(0, index - 1));
    },
    [run],
  );

  const stop = useCallback(() => abortRef.current?.abort(), []);

  const clear = useCallback(() => {
    abortRef.current?.abort();
    commit([]);
    setInput("");
    inputRef.current?.focus();
  }, [commit]);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (el) stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  };

  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    send(input);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      send(input);
    }
  };

  const lastAssistantId = [...messages].reverse().find((m) => m.role === "assistant")?.id;

  return (
    <div className="mx-auto flex h-dvh w-full max-w-3xl flex-col">
      <header className="flex items-center justify-between gap-4 border-b border-zinc-200 px-4 py-3 dark:border-zinc-800">
        <div>
          <h1 className="text-base font-semibold tracking-tight text-zinc-900 dark:text-zinc-50">
            Store Metrics
          </h1>
          <p className="text-xs text-zinc-500 dark:text-zinc-400">Ask questions about your Shopify orders</p>
        </div>
        <button
          type="button"
          onClick={clear}
          disabled={messages.length === 0 && !busy}
          className={`rounded-sm border border-zinc-300 px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:cursor-not-allowed disabled:opacity-40 dark:border-zinc-700 dark:text-zinc-300 dark:hover:bg-zinc-800 ${FOCUS_RING}`}
        >
          Clear conversation
        </button>
      </header>

      <p className="border-b border-zinc-200 bg-zinc-50 px-4 py-2 text-xs text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400">
        Data covers {formatLongDate(dataset.coverageStart)} to {formatLongDate(dataset.coverageEnd)}. Relative
        dates such as &ldquo;last week&rdquo; are measured from {formatLongDate(dataset.asOf)}, not from today.
      </p>

      <div
        ref={scrollRef}
        onScroll={onScroll}
        className="flex-1 overflow-y-auto px-4 py-6"
        tabIndex={-1}
      >
        {messages.length === 0 ? (
          <div className="mx-auto max-w-xl pt-6">
            <h2 className="text-lg font-semibold text-zinc-900 dark:text-zinc-50">What would you like to know?</h2>
            <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
              I can report on sales, orders, average order value, top products by revenue, and returns.
            </p>
            <ul className="mt-5 grid gap-2 sm:grid-cols-2">
              {SUGGESTIONS.map((question) => (
                <li key={question}>
                  <button
                    type="button"
                    onClick={() => send(question)}
                    disabled={busy}
                    className={`w-full rounded-md border border-zinc-200 px-3 py-2.5 text-left text-sm text-zinc-800 hover:border-zinc-400 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-800 dark:text-zinc-200 dark:hover:border-zinc-600 dark:hover:bg-zinc-900 ${FOCUS_RING}`}
                  >
                    {question}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <div
            role="log"
            aria-live="polite"
            aria-relevant="additions text"
            aria-label="Conversation"
            aria-busy={busy}
          >
            <ol className="space-y-6">
              {messages.map((message) => (
                <MessageView
                  key={message.id}
                  message={message}
                  onRetry={retry}
                  canRetry={!busy && message.id === lastAssistantId}
                />
              ))}
            </ol>
          </div>
        )}
      </div>

      <form onSubmit={onSubmit} className="border-t border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-950">
        <label htmlFor="question" className="sr-only">
          Ask a question about your store
        </label>
        <div className="flex items-end gap-2">
          <textarea
            id="question"
            ref={inputRef}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={onKeyDown}
            rows={2}
            maxLength={1000}
            placeholder="Ask about sales, orders, products or returns…"
            className={`min-h-[3.25rem] flex-1 resize-none rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm text-zinc-900 placeholder:text-zinc-400 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 ${FOCUS_RING}`}
          />
          {busy ? (
            <button
              type="button"
              onClick={stop}
              className={`h-10 rounded-md border border-zinc-300 px-4 text-sm font-medium text-zinc-800 hover:bg-zinc-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800 ${FOCUS_RING}`}
            >
              Stop
            </button>
          ) : (
            <button
              type="submit"
              disabled={input.trim().length === 0}
              className={`h-10 rounded-md bg-blue-600 px-4 text-sm font-medium text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40 dark:bg-blue-500 dark:hover:bg-blue-400 ${FOCUS_RING}`}
            >
              Send
            </button>
          )}
        </div>
        <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">
          Enter to send, Shift+Enter for a new line.
        </p>
        <p className="sr-only" aria-live="polite">
          {busy ? "The assistant is responding." : ""}
        </p>
      </form>
    </div>
  );
}
