import type { BarRow, ChartPayload, KpiItem, PairedBarRow, SeriesPoint, ValueFormat } from "@/lib/chart-data";

type SeriesChartPayload = Extract<ChartPayload, { type: "line" | "bar" }>;
type HBarChartPayload = Extract<ChartPayload, { type: "hbar" }>;
type PairedBarChartPayload = Extract<ChartPayload, { type: "paired_bar" }>;
type KpiChartPayload = Extract<ChartPayload, { type: "kpi" }>;

// ---------------------------------------------------------------------------
// Formatting. The CSV has no currency column; amounts are shown in US dollars.
// ---------------------------------------------------------------------------

const currency2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const currency0 = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});
const integer = new Intl.NumberFormat("en-US");

const shortDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
});
const shortDateYear = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  day: "numeric",
  year: "numeric",
});
const shortMonth = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
});
const shortMonthYear = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "short",
  year: "numeric",
});
const longDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  month: "long",
  day: "numeric",
  year: "numeric",
});

const isMonthIso = (iso: string): boolean => /^\d{4}-\d{2}$/.test(iso);
const toDate = (iso: string): Date => new Date(`${isMonthIso(iso) ? `${iso}-01` : iso}T00:00:00Z`);

function formatSeriesTick(iso: string): string {
  return (isMonthIso(iso) ? shortMonth : shortDate).format(toDate(iso));
}

function formatSeriesDetailDate(iso: string): string {
  return (isMonthIso(iso) ? shortMonthYear : shortDateYear).format(toDate(iso));
}

export function formatValue(value: number, format: ValueFormat): string {
  return format === "currency" ? currency2.format(value) : integer.format(value);
}

export function formatLongDate(iso: string): string {
  return longDate.format(toDate(iso));
}

export function formatRange(range: { start: string; end: string }): string {
  if (range.start === range.end) return shortDateYear.format(toDate(range.start));
  const sameYear = range.start.slice(0, 4) === range.end.slice(0, 4);
  const start = (sameYear ? shortDate : shortDateYear).format(toDate(range.start));
  return `${start} – ${shortDateYear.format(toDate(range.end))}`;
}

function formatAxis(value: number, format: ValueFormat, whole: boolean): string {
  if (format === "count") return integer.format(value);
  return whole ? currency0.format(value) : currency2.format(value);
}

/** A readable axis: a "nice" step and ticks from 0 up to just past the maximum. */
function axisScale(max: number, format: ValueFormat): { top: number; ticks: number[]; whole: boolean } {
  const safeMax = max > 0 ? max : 1;
  const raw = safeMax / 4;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / magnitude;
  let step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * magnitude;
  if (format === "count") step = Math.max(1, Math.round(step));

  const count = Math.max(1, Math.ceil(safeMax / step - 1e-9));
  const ticks = Array.from({ length: count + 1 }, (_, i) => Math.round(i * step * 1e6) / 1e6);
  return { top: ticks[ticks.length - 1], ticks, whole: ticks.every(Number.isInteger) };
}

const BASIS_LABEL = { order_date: "by order date", return_date: "by return date" } as const;

// ---------------------------------------------------------------------------
// Line and column charts (inline SVG, no dependency)
// ---------------------------------------------------------------------------

const W = 640;
const H = 260;
const PAD = { left: 60, right: 16, top: 16, bottom: 36 };

function SeriesChart({ chart }: { chart: SeriesChartPayload }) {
  const points: SeriesPoint[] = chart.points;
  const n = points.length;
  const innerW = W - PAD.left - PAD.right;
  const innerH = H - PAD.top - PAD.bottom;
  const max = Math.max(0, ...points.map((p) => p.y));
  const { top, ticks, whole } = axisScale(max, chart.valueFormat);
  const y = (value: number) => PAD.top + innerH - (value / top) * innerH;
  const labelStep = Math.max(1, Math.ceil(n / 7));
  const total = points.reduce((sum, p) => sum + p.y, 0);

  const band = innerW / Math.max(n, 1);
  const barWidth = Math.max(1, band * 0.7);
  const xBar = (i: number) => PAD.left + i * band + (band - barWidth) / 2;
  const xLine = (i: number) => (n === 1 ? PAD.left + innerW / 2 : PAD.left + (i * innerW) / (n - 1));
  const xCenter = (i: number) => (chart.type === "bar" ? xBar(i) + barWidth / 2 : xLine(i));

  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${xLine(i).toFixed(1)},${y(p.y).toFixed(1)}`).join(" ");
  const isMonthly = points.length > 0 && isMonthIso(points[0].x);
  const valueName = chart.valueFormat === "currency" ? "Sales" : "Orders";
  const label =
    `${chart.title}, ${formatRange(chart.range)}. ` +
    `${chart.type === "line" ? "Line" : "Column"} chart of ${n} ${isMonthly ? (n === 1 ? "month" : "months") : (n === 1 ? "day" : "days")}. ` +
    `Total ${formatValue(total, chart.valueFormat)}.`;

  return (
    <div>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} className="h-auto w-full">
        {ticks.map((tick) => (
          <g key={tick}>
            <line
              x1={PAD.left}
              x2={W - PAD.right}
              y1={y(tick)}
              y2={y(tick)}
              className="stroke-zinc-200 dark:stroke-zinc-800"
              strokeWidth={1}
            />
            <text
              x={PAD.left - 8}
              y={y(tick)}
              textAnchor="end"
              dominantBaseline="middle"
              className="fill-zinc-500 text-[11px] dark:fill-zinc-400"
            >
              {formatAxis(tick, chart.valueFormat, whole)}
            </text>
          </g>
        ))}

        {points.map(
          (p, i) =>
            i % labelStep === 0 && (
              <text
                key={p.x}
                x={xCenter(i)}
                y={H - 12}
                textAnchor="middle"
                className="fill-zinc-500 text-[11px] dark:fill-zinc-400"
              >
                {formatSeriesTick(p.x)}
              </text>
            ),
        )}

        {chart.type === "line" ? (
          <>
            <path
              d={path}
              fill="none"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
              className="stroke-blue-600 dark:stroke-blue-400"
            />
            {points.map((p, i) => (
              <circle
                key={p.x}
                cx={xLine(i)}
                cy={y(p.y)}
                r={n <= 31 ? 3.5 : 1.5}
                className="fill-blue-600 dark:fill-blue-400"
              >
                <title>{`${formatSeriesDetailDate(p.x)}: ${formatValue(p.y, chart.valueFormat)}`}</title>
              </circle>
            ))}
          </>
        ) : (
          points.map((p, i) => (
            <rect
              key={p.x}
              x={xBar(i)}
              y={y(p.y)}
              width={barWidth}
              height={Math.max(0, PAD.top + innerH - y(p.y))}
              rx={1}
              className="fill-blue-600 dark:fill-blue-400"
            >
              <title>{`${formatSeriesDetailDate(p.x)}: ${formatValue(p.y, chart.valueFormat)}`}</title>
            </rect>
          ))
        )}
      </svg>

      <table className="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">{isMonthly ? "Month" : "Date"}</th>
            <th scope="col">{valueName}</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.x}>
              <td>{formatSeriesDetailDate(p.x)}</td>
              <td>{formatValue(p.y, chart.valueFormat)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Horizontal bars (HTML, so long product names wrap and stay readable)
// ---------------------------------------------------------------------------

function HBarChart({ chart }: { chart: HBarChartPayload }) {
  const rows: BarRow[] = chart.rows;
  const max = Math.max(0, ...rows.map((r) => r.value));

  return (
    <ol className="space-y-4" aria-label={chart.title}>
      {rows.map((row, i) => (
        <li key={`${row.label}-${i}`}>
          <div className="flex items-baseline justify-between gap-3 text-sm">
            <span className="min-w-0 break-words font-medium text-zinc-900 dark:text-zinc-100">{row.label}</span>
            <span className="shrink-0 tabular-nums text-zinc-900 dark:text-zinc-100">
              {formatValue(row.value, chart.valueFormat)}
            </span>
          </div>
          <div className="mt-1.5 h-2 rounded-sm bg-zinc-100 dark:bg-zinc-800" aria-hidden="true">
            <div
              className="h-2 rounded-sm bg-blue-600 dark:bg-blue-400"
              style={{ width: `${max > 0 ? Math.max(2, (row.value / max) * 100) : 0}%` }}
            />
          </div>
          <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{row.detail}</p>
        </li>
      ))}
    </ol>
  );
}

/** Side-by-side paired horizontal bars so sales and refunds share one dollar scale per product. */
function PairedBarChart({ chart }: { chart: PairedBarChartPayload }) {
  const rows: PairedBarRow[] = chart.rows;
  const max = Math.max(0, ...rows.flatMap((r) => [r.primaryValue, r.secondaryValue]));
  const barWidth = (value: number) => (max > 0 && value > 0 ? Math.max(2, (value / max) * 100) : 0);

  return (
    <div>
      <div className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-zinc-600 dark:text-zinc-300">
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5 rounded-sm bg-blue-600 dark:bg-blue-400" aria-hidden="true" />
          {chart.primaryLabel}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="inline-block h-2.5 w-2.5 rounded-sm bg-rose-500 dark:bg-rose-400" aria-hidden="true" />
          {chart.secondaryLabel}
        </span>
      </div>

      <ol className="space-y-4" aria-label={chart.title}>
        {rows.map((row, i) => (
          <li key={`${row.label}-${i}`}>
            <div className="text-sm font-medium text-zinc-900 dark:text-zinc-100">{row.label}</div>
            <div className="mt-1.5 space-y-1.5">
              <div className="grid grid-cols-[3.5rem_1fr_auto] items-center gap-2 text-xs">
                <span className="text-zinc-500 dark:text-zinc-400">Sales</span>
                <div className="h-2 rounded-sm bg-zinc-100 dark:bg-zinc-800" aria-hidden="true">
                  <div
                    className="h-2 rounded-sm bg-blue-600 dark:bg-blue-400"
                    style={{ width: `${barWidth(row.primaryValue)}%` }}
                  />
                </div>
                <span className="tabular-nums font-medium text-zinc-900 dark:text-zinc-100">
                  {formatValue(row.primaryValue, chart.valueFormat)}
                </span>
              </div>
              <div className="grid grid-cols-[3.5rem_1fr_auto] items-center gap-2 text-xs">
                <span className="text-zinc-500 dark:text-zinc-400">Returns</span>
                <div className="h-2 rounded-sm bg-zinc-100 dark:bg-zinc-800" aria-hidden="true">
                  <div
                    className="h-2 rounded-sm bg-rose-500 dark:bg-rose-400"
                    style={{ width: `${barWidth(row.secondaryValue)}%` }}
                  />
                </div>
                <span className="tabular-nums font-medium text-zinc-900 dark:text-zinc-100">
                  {formatValue(row.secondaryValue, chart.valueFormat)}
                </span>
              </div>
            </div>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">{row.detail}</p>
          </li>
        ))}
      </ol>
    </div>
  );
}

// ---------------------------------------------------------------------------
// KPI
// ---------------------------------------------------------------------------

function KpiGrid({ chart }: { chart: KpiChartPayload }) {
  const items: KpiItem[] = chart.items;
  return (
    <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
      {items.map((item, index) => (
        <div key={item.label}>
          <dt className="text-xs font-medium text-zinc-500 dark:text-zinc-400">{item.label}</dt>
          <dd
            className={
              index === 0
                ? "mt-1 text-3xl font-semibold tabular-nums text-zinc-900 dark:text-zinc-50"
                : "mt-1 text-xl font-medium tabular-nums text-zinc-900 dark:text-zinc-100"
            }
          >
            {item.value === null ? "—" : formatValue(item.value, item.format)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

// ---------------------------------------------------------------------------
// Card
// ---------------------------------------------------------------------------

export function ChartCard({ chart }: { chart: ChartPayload }) {
  const partial = chart.coverage === "partial";

  return (
    <section
      aria-label={chart.title}
      className="rounded-md border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900"
    >
      <header className="mb-3">
        <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">{chart.title}</h3>
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          {formatRange(chart.range)} ·{" "}
          {chart.type === "paired_bar"
            ? "sales by order date · returns by return date"
            : BASIS_LABEL[chart.dateBasis]}
        </p>
      </header>

      {partial && (
        <p
          role="note"
          className="mb-3 rounded-sm border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700/60 dark:bg-amber-950/40 dark:text-amber-200"
        >
          Partial data: you asked for {formatRange(chart.requestedRange)}, but the dataset only covers up to{" "}
          {formatLongDate(chart.range.end)}. This shows {formatRange(chart.range)} only.
        </p>
      )}

      {chart.empty ? (
        <p className="rounded-sm border border-dashed border-zinc-300 px-3 py-6 text-center text-sm text-zinc-600 dark:border-zinc-700 dark:text-zinc-400">
          {chart.emptyMessage}
        </p>
      ) : chart.type === "line" || chart.type === "bar" ? (
        <SeriesChart chart={chart} />
      ) : chart.type === "hbar" ? (
        <HBarChart chart={chart} />
      ) : chart.type === "paired_bar" ? (
        <PairedBarChart chart={chart} />
      ) : (
        <KpiGrid chart={chart} />
      )}
    </section>
  );
}
