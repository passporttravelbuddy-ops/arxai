// Stored-candle depth summary (roadmap C4).
//
// Pure: turns one aggregate row per stored series (symbol × timeframe × source,
// as read from `market_candles`) into an honest depth read — how far back the
// stored bars reach, how dense they are, how that compares with the depth
// target, and whether the series is still being written to.
//
// What it does NOT claim:
//   - Depth is the span between the oldest and newest STORED bar. Bars a
//     provider could still serve but nobody fetched are not counted.
//   - Density below 1 can mean gaps OR a closed market (FX and indices close at
//     weekends, so ~0.7 is normal for them). It is reported, not judged.
//   - "idle" means no write in the window. The stored bars are kept (nothing
//     deletes them automatically); they just stop growing. Writes happen only
//     when a chart is built, history is scrolled, or the MT5 EA pushes bars.

import { depthTargetDaysFor } from "./providerRoutingMap.js";
import { normalizeChartTimeframe, timeframeMs } from "./chart/timeframes.js";

export interface StoredSeriesRow {
  symbol: string;
  timeframe: string;
  source: string;
  count: number;
  oldest: string | null;
  newest: string | null;
  lastWriteAt: string | null;
}

export type SeriesAccumulation = "accumulating" | "idle" | "empty";

export interface SeriesDepth {
  symbol: string;
  timeframe: string;
  source: string;
  bars: number;
  oldest: string | null;
  newest: string | null;
  /** Days between the oldest and newest stored bar; null when empty. */
  depthDays: number | null;
  targetDays: number;
  meetsTarget: boolean;
  /** Stored bars / bar slots in the span (0-1); null when the timeframe is unknown or the series is empty. */
  density: number | null;
  /** Hours since the newest stored bar opened; null when empty. */
  newestAgeHours: number | null;
  /** Hours since the last write to this series; null when unknown. */
  lastWriteAgeHours: number | null;
  accumulation: SeriesAccumulation;
}

export interface CandleDepthSummary {
  generatedAt: string;
  idleAfterHours: number;
  series: SeriesDepth[];
  totals: {
    series: number;
    markets: number;
    bars: number;
    meetingTarget: number;
    accumulating: number;
    idle: number;
  };
}

export const DEFAULT_IDLE_AFTER_HOURS = 48;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

function parseMs(iso: string | null): number | null {
  if (iso == null) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;

export function summarizeSeriesDepth(
  row: StoredSeriesRow,
  nowMs: number,
  idleAfterHours = DEFAULT_IDLE_AFTER_HOURS,
): SeriesDepth {
  const oldestMs = parseMs(row.oldest);
  const newestMs = parseMs(row.newest);
  const lastWriteMs = parseMs(row.lastWriteAt);
  const targetDays = depthTargetDaysFor(row.timeframe);
  const empty = row.count <= 0 || oldestMs == null || newestMs == null || newestMs < oldestMs;
  const tf = normalizeChartTimeframe(row.timeframe);
  const barMs = tf ? timeframeMs(tf) : null;

  const depthDays = empty ? null : round((newestMs! - oldestMs!) / DAY_MS, 1);
  const slots = !empty && barMs ? Math.floor((newestMs! - oldestMs!) / barMs) + 1 : null;
  const density = slots != null && slots > 0 ? round(Math.min(1, row.count / slots), 3) : null;
  const lastWriteAgeHours = lastWriteMs == null ? null : round(Math.max(0, nowMs - lastWriteMs) / HOUR_MS, 1);
  const accumulation: SeriesAccumulation = empty
    ? "empty"
    : lastWriteAgeHours != null && lastWriteAgeHours <= idleAfterHours
      ? "accumulating"
      : "idle";

  return {
    symbol: row.symbol,
    timeframe: row.timeframe,
    source: row.source,
    bars: Math.max(0, row.count),
    oldest: empty ? null : new Date(oldestMs!).toISOString(),
    newest: empty ? null : new Date(newestMs!).toISOString(),
    depthDays,
    targetDays,
    meetsTarget: depthDays != null && depthDays >= targetDays,
    density,
    newestAgeHours: empty ? null : round(Math.max(0, nowMs - newestMs!) / HOUR_MS, 1),
    lastWriteAgeHours,
    accumulation,
  };
}

export function summarizeCandleDepth(
  rows: readonly StoredSeriesRow[],
  nowMs: number,
  idleAfterHours = DEFAULT_IDLE_AFTER_HOURS,
): CandleDepthSummary {
  const series = rows
    .map((r) => summarizeSeriesDepth(r, nowMs, idleAfterHours))
    .sort((a, b) =>
      a.symbol.localeCompare(b.symbol) || a.timeframe.localeCompare(b.timeframe) || a.source.localeCompare(b.source),
    );
  return {
    generatedAt: new Date(nowMs).toISOString(),
    idleAfterHours,
    series,
    totals: {
      series: series.length,
      markets: new Set(series.map((s) => s.symbol)).size,
      bars: series.reduce((n, s) => n + s.bars, 0),
      meetingTarget: series.filter((s) => s.meetsTarget).length,
      accumulating: series.filter((s) => s.accumulation === "accumulating").length,
      idle: series.filter((s) => s.accumulation === "idle").length,
    },
  };
}

const fmt = (v: number | null, suffix = "") => (v == null ? "n/a" : `${v}${suffix}`);

export function renderCandleDepthMarkdown(s: CandleDepthSummary): string {
  const t = s.totals;
  const lines = [
    `## Stored candle depth`,
    ``,
    `Generated ${s.generatedAt}. ${t.series} stored series over ${t.markets} markets, ${t.bars} bars. ` +
      `${t.meetingTarget} series meet their depth target; ${t.accumulating} were written in the last ${s.idleAfterHours}h; ${t.idle} are idle.`,
    ``,
    `Depth is the span of STORED bars only. Density below 1 means gaps or market closures (about 0.7 is normal for markets that close at weekends). ` +
      `Idle series keep their bars; they stop growing because bars are written only when a chart is built, history is scrolled, or the MT5 EA pushes.`,
    ``,
    `| Symbol | TF | Source | Bars | Oldest | Newest | Depth (d) | Target (d) | Density | Last write (h ago) | State |`,
    `|---|---|---|---|---|---|---|---|---|---|---|`,
  ];
  for (const r of s.series) {
    lines.push(
      `| ${r.symbol} | ${r.timeframe} | ${r.source} | ${r.bars} | ${r.oldest ?? "n/a"} | ${r.newest ?? "n/a"} | ` +
        `${fmt(r.depthDays)} | ${r.targetDays}${r.meetsTarget ? " ✓" : ""} | ${fmt(r.density)} | ${fmt(r.lastWriteAgeHours)} | ${r.accumulation} |`,
    );
  }
  return lines.join("\n") + "\n";
}
