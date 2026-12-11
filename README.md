# Store Metrics

A zero-cost analytics assistant for a Shopify **Store Order History** export (May to October 2025). A merchant asks a question in plain language and gets an answer plus a chart. Built with Next.js, React, TypeScript, OpenRouter and a CSV file. There is no database and there are no paid services.

- **Live Vercel Preview (public permanent link):** https://store-metrics-4nlon77n2-fkretsion7-8338s-projects.vercel.app
- **Live Acceptance Report (`AQ-01`–`AQ-20`, 20/20 verified live):** [docs/acceptance-live.md](./docs/acceptance-live.md)
- **Scheduled Live Monitoring:** [`.github/workflows/check-live.yml`](./.github/workflows/check-live.yml) runs `npm run check:live -- --out=docs/live-results.json` daily against the live Preview URL

![Winter jacket returns chart on live Vercel Preview](./docs/winter-jacket-returns.png)

## 1. What it does

- Chat interface with streaming answers, charts, stop, retry and clear.
- The language model never does the maths. It chooses from eight tools, and the tools calculate deterministically from the CSV.
- Every result is checked against the dataset's coverage before the model or the browser sees it, so a period the data knows nothing about is never reported as zero.

## 2. Supported metrics

Eight metrics are supported (with optional `channel` and `category` filters). Unsupported questions (ROAS, ad spend, CAC, CLV, profit/margin, inventory/stock levels, and attribution) are refused.

| Metric | Date column | Chart |
|---|---|---|
| `salesByDay` | `order_date` | Line chart |
| `salesByChannel` | `order_date` | Horizontal bars |
| `ordersByDay` | `order_date` | Column chart |
| `averageOrderValue` | `order_date` | KPI cards |
| `topProductsByRevenue` | `order_date` | Horizontal bars |
| `productSalesAndReturns` | `order_date` (sales) & `return_date` (refunds) | Paired side-by-side bars (reorder view) |
| `repeatCustomers` | `order_date` | Column or horizontal bars |
| `returnsByProduct` | `return_date` | Horizontal bars (product or return reason) |

Definitions and calculation details: [metrics.md](./metrics.md). Date presets and rules: [date-rules.md](./date-rules.md).

## 3. Architecture

```
Browser (components/chat-app.tsx, components/charts.tsx, lib/chat-client.ts)
   |  POST /api/chat  {messages}                    ^  text/event-stream
   v                                                |
app/api/chat/route.ts      origin check + rate limit (lib/request-guard.ts)
   v
lib/chat.ts                validation, unsupported-metric refusal, bounded tool loop,
   |                       streaming from OpenRouter
   |-- OpenRouter (free model)   text deltas and tool calls
   |-- lib/tools.ts              validates arguments, runs a metric
   |      '-- lib/metrics.ts     CSV parsing, date rules, all metric calculations
   |-- lib/coverage.ts           coverage guard on every tool result
   '-- lib/chart-data.ts         chart payloads built only from guarded results
```

`lib/metrics.ts` computes every metric deterministically in integer cents from `data/Store Order History, May to October 2025.csv` (supporting `customer_id`, `is_repeat_customer`, `product_category`, `sales_channel`, and `return_reason` alongside all core columns).

## 4. CSV format and coverage

- File: `data/Store Order History, May to October 2025.csv`, one row per order line item.
- Columns the code needs: order id, line item id, order date, product id, product title, quantity, line total, returned flag, return date, refund amount. Extra columns are ignored. A missing required column is an error.
- The newest order and return in the file are dated **2025-10-27**.
- Coverage window: `DATASET_COVERAGE_START` (default 2025-05-01) to `DATASET_AS_OF` (default 2025-10-27).

Coverage rules, applied by `lib/coverage.ts` using the date column that belongs to each metric (`return_date` for returns):

| Requested period | Result |
|---|---|
| Fully inside the window | Normal result. If it has no activity, zero or none is a real result and says so. |
| Partly inside | Clipped to the window, flagged as partial coverage. Daily series are not zero-filled past the end of the data. |
| Entirely outside | Structured `outside_data_coverage` error. No figures and no chart. |

## 5. Dataset reference date

The CSV is historical, so "last week" is measured from `DATASET_AS_OF` (default **2025-10-27**), not from the machine's clock. From that date, `lastWeek` is October 20 to 26. The interface shows a banner with the covered range and the reference date, and every chart shows its date range. If you know the export really covers through October 31, set `DATASET_AS_OF=2025-10-31`.

## 6. Environment variables

Copy [.env.example](./.env.example) to `.env.local`. Values below are placeholders only.

| Variable | Required | Purpose |
|---|---|---|
| `OPENROUTER_API_KEY` | Yes | Free key from openrouter.ai. Server-side only. |
| `OPENROUTER_MODEL` | Yes | A free model id that supports tool calling. |
| `DATASET_AS_OF` | No | Reference date and last covered day. Default `2025-10-27`. |
| `DATASET_COVERAGE_START` | No | First covered day. Default `2025-05-01`. |
| `RATE_LIMIT_PER_MINUTE` | No | Requests per minute per client. Default `10`. |

Never commit `.env.local`. If a key was ever shared in a file or archive, rotate it in the OpenRouter dashboard.

## 7. Install and run

```bash
npm install
cp .env.example .env.local     # then edit .env.local
npm run dev                    # http://localhost:3000
```

On Windows PowerShell use `Copy-Item .env.example .env.local`. Production: `npm run build` then `npm start`.

## 8. Tests and quality checks

```bash
npm test                 # runs all seven suites below, in order
npm run check:live       # sends all 20 AQ cases to the deployed Vercel Preview /api/chat
npm run typecheck        # tsc --noEmit (see the note below on a fresh clone)
npm run lint             # ESLint
npm run build            # production build
```

**Fresh clone:** `LayoutProps` in `app/layout.tsx` is a type that Next.js generates. Run `npx next typegen` once, or start `npm run dev` or `npm run build` once, before `npm run typecheck`. Without it `tsc` reports `Cannot find name 'LayoutProps'`; that is expected and not a code error.

Each suite can also be run on its own:

| Command | Covers | Expected |
|---|---|---|
| `npm run test:metrics` | metric calculations, dates, CSV parsing | 42 passed |
| `npm run test:tools` | tool layer and real-CSV golden values | 130 passed |
| `npm run test:chat-route` | chat request handling, unsupported-metric reply, event-stream shape | 13 passed |
| `npm run test:coverage` | reference date, coverage guard, chart data, stream protocol | 27 passed |
| `npm run test:chat` | tool-calling loop, streaming, limits, timeouts, failures, route guard, config placeholders | 35 passed |
| `npm run test:frontend` | page and chart rendering, stream client, message state, browser-bundle safety, end to end | 28 passed |
| `npm run test:acceptance` | all 20 acceptance questions (AQ-01 to AQ-20) end to end | 20 passed |

That is 295 tests in total. No test calls OpenRouter or spends credits: the model is faked. The golden values for October 20 to 26, 2025 are sales $543.50, 4 orders, AOV $135.88, P-1001 returns $657 over 3 returned line items, and P-1002 returns $135.15 over 1.

**Daily Live Monitoring (`.github/workflows/check-live.yml`):** A scheduled GitHub Action runs once per day at `06:00 UTC` (or on `workflow_dispatch`), executes `npm run check:live -- --out=docs/live-results.json` (36 OpenRouter calls, inside the 50/day `:free` limit), uploads the JSON artifact, updates `docs/live-results.json` if changed, and fails the job if any case flips to `FAIL`. Store `OPENROUTER_API_KEY` as a repository secret and optionally override `LIVE_URL` via a repository variable.

**Not covered by automated tests:** clicking, typing, Enter to send, Stop, Try again, scrolling and the mobile layout (they need a real browser), and the behavior of your chosen free OpenRouter model. Check those by hand with `npm run dev`.

## 9. API contract

### Request

`POST /api/chat`, `Content-Type: application/json`

```json
{ "messages": [ { "role": "user", "content": "What were my sales last week?" } ] }
```

Between 1 and 20 messages, roles `user` or `assistant` only, each at most 4,000 characters, the last one from the user, body at most 100 KB.

### Errors before streaming

Normal HTTP status with `{ "error": { "code": "...", "message": "..." } }`.

| Status | Code |
|---|---|
| 400, 413 | `invalid_request` |
| 403 | `forbidden_origin` |
| 429 | `rate_limited` (with `Retry-After`) |
| 503 | `missing_configuration` |
| 502 | `upstream_error`, `upstream_timeout`, `invalid_model_response` |

### Success: Server-Sent Events

`Content-Type: text/event-stream`. Each event is `event: <type>`, then `data: <one line of JSON>`, then a blank line.

| Event | Payload | Notes |
|---|---|---|
| `meta` | `{asOf, coverageStart, coverageEnd}` | First event. |
| `text` | `{delta}` | Zero or more, in order. Append them. |
| `data` | chart payload (below) | Zero or more, sent when a tool finishes. |
| `error` | `{code, message}` | Terminal. Also `tool_limit_reached`. |
| `done` | `{}` | Terminal on success. |

A stream that ends with neither `done` nor `error` was cut off. The client treats that as a failure. Types: `lib/stream-protocol.ts`.

Chart payload (`lib/chart-data.ts`): `id`, `tool`, `title`, `range`, `requestedRange`, `dateBasis`, `coverage` (`full` or `partial`), `empty`, `emptyMessage`, `valueFormat`, plus one of `type: "line" | "bar"` with `points: [{x, y}]`, `type: "hbar"` with `rows: [{label, value, detail}]`, `type: "paired_bar"` with `primaryLabel`, `secondaryLabel`, and `rows: [{label, primaryValue, secondaryValue, detail}]`, or `type: "kpi"` with `items: [{label, value, format}]`. Payloads come only from successful, coverage-checked tool results.

Limits per request: 5 model rounds, 6 tool calls per round, 12 in total, 40 KB per tool result, a 30 second connection and idle timeout, and a 55 second overall ceiling.

## 10. Known limitations

- **Free models vary.** Some free models handle tool calling or streaming poorly. If answers are wrong or fail often, try another free model. If a provider does not stream, the answer arrives in one piece and the app still works.
- **Tool schemas are sent without `strict`.** The schemas in `lib/tools.ts` are strict-style for server tests, while `stripStrict` in `lib/chat.ts` removes `strict` and clears `required` before sending to OpenRouter so free models are not forced to invent placeholder filter values; `lenient` validation also normalizes sentinel strings (e.g. `"null"`, `"all channels"`) and all arguments are validated on the server.
- **Rate limiting is best-effort.** Counters are in server memory per instance, so on serverless hosting they are not shared and reset when an instance is recycled. The client address comes from `X-Forwarded-For` or `X-Real-IP`, which are only trustworthy behind a proxy that sets them. The origin check stops other websites, not scripts. There is no authentication. Do not treat this as protection against a determined attacker.
- **Coverage ends on the reference date.** Days after it are reported as "no information", not zero.
- **Return coverage is not verified.** Returns reflect what is recorded in the CSV.
- **Currency is assumed.** The CSV has no currency column. The interface formats amounts as US dollars, so confirm the store's currency.
- **No accounts, no stored conversations.** History lives in the browser tab only.

## 11. Deployment on a $0 path

1. Push the repository to GitHub without `.env.local`.
2. Import it into a free Vercel Hobby project (or any free Node host).
3. Set `OPENROUTER_API_KEY` and `OPENROUTER_MODEL` as environment variables (add the optional ones if you need them), then deploy.
4. `next.config.ts` includes `outputFileTracingIncludes: { "/api/chat": ["./data/**/*"] }` so the CSV is bundled into the `/api/chat` serverless function on Vercel.
5. Hobby functions have a short maximum duration. The 55 second ceiling is set for a 60 second limit, so check your plan's limit.

## 12. Capturing the final screenshot

1. Run `npm run dev` and open http://localhost:3000 in a window about 1280 pixels wide.
2. Ask "What were my sales last week?" and wait for the answer and chart. Keep the coverage banner visible.
3. Capture the window (Windows: Win+Shift+S, macOS: Cmd+Shift+4) and save it as `docs/screenshot.png`.
4. Check that no API key, browser extension or personal data is in the image.

## 13. Data quality and handling

`loadOrderLines()` returns `{ lines, issues, rawRowCount, skippedRowCount }`. Problem rows (missing or invalid values, bad dates or numbers, duplicate line-item ids, parsing problems) are repaired or skipped by documented rules, and each one is reported in `issues`. A missing required column is an error. The full list of decisions is in [metrics.md](./metrics.md).

## 14. Assumptions and business decisions

1. **One row is one line item.** Order counts use distinct `order_id` so multi-line orders are counted once.
2. **Returns use `return_date`.** A product returned in the period counts even if it was ordered earlier.
3. **Sales use `order_date`.**
4. **Revenue uses `line_total`,** which is already net of discounts.
5. **Tax and shipping are excluded.** The CSV has no such columns.
6. **Currency is not in the data.** See the limitation above.
7. **Sales are gross of refunds.** Returns are reported separately.
8. **Unfulfilled orders count as sales.**
9. **Returned quantity is not available.** A returned row counts as a return of that whole line.

## 15. AI assistance

Claude (Claude.ai) was used to help write and review the metrics implementation, the tests and the documentation, and later the chat streaming, the coverage guard, the interface and this README. Calculations are never left to the language model: it only picks a tool, and the tools compute from the CSV.
