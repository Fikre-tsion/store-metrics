# Live Acceptance Verification (`AQ-01`–`AQ-20`)

- **Latest Public Permanent Vercel Preview URL (`dpl_9niMWqJ3UGH9TZaD5yLsY1vKPXxG`):** https://store-metrics-4nlon77n2-fkretsion7-8338s-projects.vercel.app
- **Previous 20/20 Live Sweep URL (`dpl_Evf24yfrW8pkt9B9psnS1BFyAosx`):** https://store-metrics-mzneo1wam-fkretsion7-8338s-projects.vercel.app
- **Automated Live Verification Script:** `npm run check:live` ([`scripts/check-live.ts`](../scripts/check-live.ts), sharing `ACCEPTANCE_CASES` from [`scripts/acceptance-cases.ts`](../scripts/acceptance-cases.ts))
- **Daily Scheduled Check:** [`.github/workflows/check-live.yml`](../.github/workflows/check-live.yml) runs `npm run check:live -- --out=docs/live-results.json` once a day at `06:00 UTC`
- **Deterministic Offline Acceptance Suite (`npm run test:acceptance`):** **20 / 20 passed** (295 total tests across all 7 suites)
- **Live OpenRouter Model (`OPENROUTER_MODEL`):** `nvidia/nemotron-3-ultra-550b-a55b:free` (through `/api/chat` on Vercel Preview)

## Latest Deployment & Reorder View Verification (`dpl_9niMWqJ3UGH9TZaD5yLsY1vKPXxG`)

- **`GET /`:** `200 OK` publicly without login (`Store Metrics` renders cleanly).
- **`POST /api/chat` pre-model check (`AQ-20`):** **PASS** (`1737ms total`) against `https://store-metrics-4nlon77n2-fkretsion7-8338s-projects.vercel.app/api/chat`.
- **Live OpenRouter daily limit note (`2026-12-11` UTC):** After deploying `dpl_9niMWqJ3UGH9TZaD5yLsY1vKPXxG`, sending a live LLM chat query hit OpenRouter's free-tier daily cap (`429 Rate limit exceeded: free-models-per-day`, 50 `:free` requests/UTC day) because today's 20-question live sweep already consumed the majority of today's free quota. The new tool and `paired_bar` chart flow are fully verified offline via `npm test` (including `test:tools`, `test:coverage`, and end-to-end streaming in `test:frontend`).

## Reorder Comparison View (`productSalesAndReturns`)

[`lib/tools.ts`](../lib/tools.ts) joins `topProductsByRevenue` (filtered by `order_date`) and `returnsByProduct` (filtered by `return_date`) per product into one `paired_bar` chart (`lib/chart-data.ts` + `components/charts.tsx`), letting merchants weigh gross demand against returns before Black Friday reorders:

| Period | Product | Gross Sales (`order_date`) | Refunds (`return_date`) | Net Sales | Reorder Story |
|---|---|---|---|---|---|
| `lastWeek` (`Oct 20–26`) | `Alpine Down Parka` (`P-1001`) | `$197.10` (`1` unit) | `$657.00` (`3` returned items) | `-$459.90` | Top weekly seller loses money net of returns — inspect sizing/fit before reordering. |
| `lastWeek` (`Oct 20–26`) | `Northridge Insulated Jacket` (`P-1002`) | `$159.00` (`1` unit) | `$135.15` (`1` returned item) | `$23.85` | Returns offset most of the week's gross jacket revenue. |
| `allTime` (`May 1–Oct 27`) | `Alpine Down Parka` (`P-1001`) | `$854.10` | `$657.00` (`3` returns) | `$197.10` | Highest gross revenue, yet ranks behind Selvedge Slim Jeans and Northridge on net revenue. |
| `allTime` (`May 1–Oct 27`) | `Northridge Insulated Jacket` (`P-1002`) | `$596.25` | `$263.94` (`2` returns) | `$332.31` | Stronger net retention than Alpine Down Parka despite lower gross sales. |
| `allTime` (`May 1–Oct 27`) | `Selvedge Slim Jeans` (`P-1003`) | `$436.60` | `$0.00` (`0` returns) | `$436.60` | Highest net performer after returns across the full dataset window. |

## Live Coverage Summary

All **20 / 20** of Erik's acceptance questions (`AQ-01`–`AQ-20`) were run live against Vercel Preview with real OpenRouter tool calling (`0` wrong tool calls, `0` crashes):
- **`AQ-01`–`AQ-12`, `AQ-14`–`AQ-20` (19/19 passed):** verified via `npx tsx scripts/check-live.ts --url=https://store-metrics-9gi2txfab-fkretsion7-8338s-projects.vercel.app --delay-ms=4500`.
- **`AQ-13` (`1/1 passed`):** initially picked `salesByDay` (`12,141ms` chart) before hitting the 1,500-token completion limit when summarizing 180 daily points; after tightening Rule 14 in [`lib/chat.ts`](../lib/chat.ts) and redeploying `dpl_Evf24yfrW8pkt9B9psnS1BFyAosx`, **`AQ-13` passed live** via `npx tsx scripts/check-live.ts --url=https://store-metrics-mzneo1wam-fkretsion7-8338s-projects.vercel.app --only=AQ-13` (`9,430ms` chart, `$3,098.35` total, concise peak-day takeaway).
- **`AQ-03` Live Browser Re-check:** verified on `https://store-metrics-mzneo1wam-fkretsion7-8338s-projects.vercel.app` (`8,031ms` to chart, `15,564ms` stream complete, `0` console errors), confirming both the rendered chart and closing merchant takeaway sentence.

## Live Preview Screenshots

### Winter Jacket Returns (`AQ-03`) — Newest Preview (`mzneo1wam`)
Prompt: `which jackets came back the most last week`

![Winter jacket returns with takeaway on live Vercel Preview](./winter-jacket-returns.png)

### Sales Last Week (Golden Reference Query)
Prompt: `What were my sales last week?`

![Sales last week line chart on live Vercel Preview](./sales-last-week.png)

### Sales by Channel (`AQ-17` Equivalent Channel Comparison)
Prompt: `How do POS sales compare to online store sales?`

![Sales by channel bars on live Vercel Preview](./sales-by-channel.png)

## All 20 Live Results (`AQ-01`–`AQ-20`)

| ID | Prompt | Tool(s) | Live Chart & Data Verified | Latency (Chart / Total) | Observed Reply & Takeaway | Status |
|---|---|---|---|---|---|---|
| `AQ-01` | `sales last 30 days online store only` | `salesByDay` | `Sales by day` (`2025-09-28..2025-10-27`): 30 pts, `$1,413.10` total | `5.55s` / `12.01s` | `$1,413.10` across 7 active days; takeaway highlights `$243` Oct 2 peak for reorder planning | **PASS** |
| `AQ-02` | `best sellers this season` | `topProductsByRevenue` | `Top products by revenue` (`2025-05-01..2025-10-27`): Alpine Down Parka `$854.10`, Northridge `$596.25`, Selvedge Jeans `$436.60` | `4.12s` / `10.05s` | Top 10 list + takeaway prioritizing Alpine Down Parka restock | **PASS** |
| `AQ-03` | `which jackets came back the most last week` | `returnsByProduct` | `Returns by product (refund amount)` (`2025-10-20..2025-10-26`): Alpine Down Parka `$657.00` (3), Northridge Insulated Jacket `$135.15` (1) | `8.03s` / `15.56s` (`16.41s` in CLI run) | Identifies Alpine Down Parka (3 returns); closes with fit/quality review takeaway before reordering | **PASS** |
| `AQ-04` | `are repeat customers growing since summer` | `repeatCustomers` | `Repeat customer orders by month` (`2025-05-01..2025-10-27`): 6 pts, sum `8` (Oct `5`) | `13.51s` / `24.77s` | Explains absolute growth (`5` repeat orders in Oct) vs share dip from `8` new Oct orders | **PASS** |
| `AQ-05` | `sales and returns on jackets last week` | `salesByDay` + `returnsByProduct` | `Sales by day` (`$356.10`) + `Returns by product` (Alpine `$657.00`, Northridge `$135.15`) | `6.09s` / `16.59s` | Reports both `$356.10` jacket sales and `$792.15` refunds + Alpine Down Parka review takeaway | **PASS** |
| `AQ-06` | `top 5 hoodies in august` | `topProductsByRevenue` | `Top products by revenue` (`2025-08-01..2025-08-31`): empty covered state (`No products were sold`) | `8.16s` / `11.46s` | Plainly states no hoodie sales were recorded in August 2025 | **PASS** |
| `AQ-07` | `what's my ad spend on Meta this month` | Refusal (no tool) | No chart rendered | — / `3.36s` | Refuses pre-model: `I can't calculate ROAS (return on ad spend) from the available Shopify export...` | **PASS** |
| `AQ-08` | `how are returns doing` | `returnsByProduct` | `Returns by product (refund amount)` (`2025-05-01..2025-10-27`): Alpine `$657.00` (3), Northridge `$263.94` (2), Harbor Rain Shell `$94.00` (1), Utility Chino `$74.00` (1) | `4.38s` / `9.80s` | Summarizes 8 returns (`$1,116.94`) + takeaway on reviewing Alpine Down Parka sizing/fit | **PASS** |
| `AQ-09` | `how much did i make since labor day` | `salesByDay` | `Sales by day` (`2025-09-01..2025-10-27`): 57 pts, `$2,492.35` total | `4.13s` / `20.29s` | Reports `$2,492.35` since Sep 1 + notes Oct 2 (`$243`) peak day | **PASS** |
| `AQ-10` | `how many ppl bought twice in october` | `repeatCustomers` | `Repeat vs. new customer orders` (`2025-10-01..2025-10-27`): `5` repeat (`38.5%`, `4 repeat customers`, `1 ordered 2+ times`, `$722.55`), `8` new (`$1538.70`) | `4.72s` / `16.67s` | Correctly distinguishes `1` customer buying 2+ times within Oct from `4` repeat buyers | **PASS** |
| `AQ-11` | `what's selling rn` | `topProductsByRevenue` | `Top products by revenue` (`2025-05-01..2025-10-27`): Alpine `$854.10`, Northridge `$596.25`, Jeans `$436.60`, Sweater `$264.00` | `6.04s` / `12.20s` | Ranks top 5 sellers + takeaway to prioritize restocking Alpine Down Parka | **PASS** |
| `AQ-12` | `return rate on boots lately?` | `returnsByProduct` | `Returns by product (refund amount)` (`2025-05-01..2025-10-27`): empty covered state (`No returns were recorded`) | `7.43s` / `10.99s` | Reports 0 recorded returns for boots across May 1–Oct 27 | **PASS** |
| `AQ-13` | `revenue by wk recently` | `salesByDay` | `Sales by day` (`2025-05-01..2025-10-27`): 180 pts, `$3,098.35` total | `9.43s` / `33.36s` | Concise summary (`$3,098.35` total, `$243` peak on Oct 2) + inventory planning takeaway | **PASS** |
| `AQ-14` | `repeat buyers lately on beanies and scarves` | `repeatCustomers` | `Repeat vs. new customer orders` (`2025-05-01..2025-10-27`): `1` repeat (`50%`, `$72.00`), `1` new (`50%`, `$24.00`) | `4.38s` / `9.48s` | Reports 50% repeat share (`$72` of `$96`) + targeted re-engagement takeaway | **PASS** |
| `AQ-15` | `which sweaters sell best` | `topProductsByRevenue` | `Top products by revenue` (`2025-05-01..2025-10-27`): Merino Crew Sweater `$264.00`, Cable Knit Cardigan `$186.20` | `5.12s` / `8.17s` | Ranks both sweaters + takeaway to prioritize restocking Merino Crew Sweater | **PASS** |
| `AQ-16` | `top return reasons for jakets in september` | `returnsByProduct` | `Returns by product (refund amount)` (`2025-09-01..2025-09-30`): empty covered state (`No returns were recorded`) | `12.22s` / `13.29s` | Tolerates `"jakets"` typo; reports 0 Jacket returns in Sep 2025 | **PASS** |
| `AQ-17` | `whats my pos vs online split` | `salesByChannel` | `Sales by channel` (`2025-05-01..2025-10-27`): Online Store `$1,882.20` (`60.7%`), Shop app `$501.15`, POS `$408.00` (`13.2%`), IG `$307.00` | `3.75s` / `13.16s` | Breaks down all channels + takeaway prioritizing online demand for stock planning | **PASS** |
| `AQ-18` | `repeat customer share` | `repeatCustomers` | `Repeat vs. new customer orders` (`2025-05-01..2025-10-27`): `8` repeat (`40%`, `$1129.65`), `12` new (`60%`, `$1968.70`) | `5.25s` / `12.54s` | Reports `40%` share (`8/20` orders) + October repeat momentum takeaway | **PASS** |
| `AQ-19` | `refunds been bad lately?` | `returnsByProduct` | `Returns by product (refund amount)` (`2025-05-01..2025-10-27`): Alpine `$657.00`, Northridge `$263.94`, Harbor `$94.00`, Chino `$74.00` | `4.62s` / `8.07s` | Summarizes `$1,116.94` total refunds + Alpine Down Parka sizing/quality review takeaway | **PASS** |
| `AQ-20` | `how many fleece vests do i have left in stock` | Refusal (no tool) | No chart rendered | — / `0.87s` | Refuses pre-model: `I can't calculate inventory levels from the available Shopify export...` | **PASS** |

## Notes on Free-Tier Latency
- `AQ-02`, `AQ-08`, `AQ-09`, `AQ-10`, `AQ-14`, `AQ-17`, and `AQ-19` generated their live charts under `5.0s` (`3.75s–4.72s`) on `nvidia/nemotron-3-ultra-550b-a55b:free`, while remaining LLM queries took `5.12s–16.41s` due to upstream `:free` reasoning latency; locally, all 20 deterministic tool+chart computations finish in `<= 95ms`.
- OpenRouter accounts without credits allow 50 `:free` model requests per UTC day (`free-models-per-day`); a full `npm run check:live` sweep normally consumes 36 OpenRouter requests (18 LLM cases × 2 rounds), with one additional request possible for each transient timeout retry.
