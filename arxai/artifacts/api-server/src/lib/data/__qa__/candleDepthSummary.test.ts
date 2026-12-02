// Roadmap C4 — stored candles are retained, and the depth report says how deep
// each stored series reaches and whether it is still growing.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  renderCandleDepthMarkdown,
  summarizeCandleDepth,
  summarizeSeriesDepth,
} from "../candleDepthSummary.js";

const NOW = Date.parse("2026-12-02T12:00:00Z");
const H = 3_600_000;
const D = 24 * H;
const iso = (ms: number) => new Date(ms).toISOString();

describe("summarizeSeriesDepth", () => {
  it("an empty series has no depth and is not called accumulating", () => {
    const s = summarizeSeriesDepth({ symbol: "R_75", timeframe: "M1", source: "deriv", count: 0, oldest: null, newest: null, lastWriteAt: null }, NOW);
    assert.equal(s.accumulation, "empty");
    assert.equal(s.depthDays, null);
    assert.equal(s.density, null);
    assert.equal(s.meetsTarget, false);
  });

  it("a dense two-day M1 series written an hour ago is accumulating, dense, and below its 1-year target", () => {
    const oldest = NOW - 2 * D;
    const newest = NOW - 60_000;
    const slots = Math.floor((newest - oldest) / 60_000) + 1;
    const s = summarizeSeriesDepth({ symbol: "R_75", timeframe: "M1", source: "deriv", count: slots, oldest: iso(oldest), newest: iso(newest), lastWriteAt: iso(NOW - H) }, NOW);
    assert.equal(s.accumulation, "accumulating");
    assert.equal(s.density, 1);
    assert.equal(s.depthDays, 2);
    assert.equal(s.targetDays, 365);
    assert.equal(s.meetsTarget, false);
    assert.equal(s.lastWriteAgeHours, 1);
  });

  it("half the bar slots filled reads as density 0.5 (gaps or closures, reported not judged)", () => {
    const oldest = NOW - 10 * D;
    const newest = NOW;
    const slots = Math.floor((newest - oldest) / H) + 1;
    const s = summarizeSeriesDepth({ symbol: "EURUSD", timeframe: "H1", source: "mt5_broker", count: Math.round(slots / 2), oldest: iso(oldest), newest: iso(newest), lastWriteAt: iso(NOW) }, NOW);
    assert.ok(s.density != null && Math.abs(s.density - 0.5) < 0.01, `density ${s.density}`);
  });

  it("a series last written 72h ago is idle but keeps its bars", () => {
    const s = summarizeSeriesDepth({ symbol: "GBPUSD", timeframe: "M5", source: "deriv", count: 5000, oldest: iso(NOW - 30 * D), newest: iso(NOW - 72 * H), lastWriteAt: iso(NOW - 72 * H) }, NOW);
    assert.equal(s.accumulation, "idle");
    assert.equal(s.bars, 5000);
    assert.equal(s.newestAgeHours, 72);
  });

  it("a daily series spanning more than ten years meets its target", () => {
    const s = summarizeSeriesDepth({ symbol: "XAUUSD", timeframe: "D1", source: "mt5_broker", count: 2700, oldest: iso(NOW - 3700 * D), newest: iso(NOW - D), lastWriteAt: iso(NOW - H) }, NOW);
    assert.equal(s.targetDays, 3650);
    assert.equal(s.meetsTarget, true);
  });

  it("an unknown timeframe still reports depth but no density", () => {
    const s = summarizeSeriesDepth({ symbol: "X", timeframe: "T7", source: "deriv", count: 10, oldest: iso(NOW - D), newest: iso(NOW), lastWriteAt: iso(NOW) }, NOW);
    assert.equal(s.depthDays, 1);
    assert.equal(s.density, null);
  });
});

describe("summarizeCandleDepth + markdown", () => {
  it("totals and the rendered table describe every stored series", () => {
    const rows = [
      { symbol: "R_75", timeframe: "M1", source: "deriv", count: 100, oldest: iso(NOW - 2 * H), newest: iso(NOW), lastWriteAt: iso(NOW) },
      { symbol: "R_75", timeframe: "D1", source: "deriv", count: 4000, oldest: iso(NOW - 4000 * D), newest: iso(NOW), lastWriteAt: iso(NOW - 100 * H) },
      { symbol: "EURUSD", timeframe: "H1", source: "mt5_broker", count: 0, oldest: null, newest: null, lastWriteAt: null },
    ];
    const s = summarizeCandleDepth(rows, NOW);
    assert.deepEqual(s.totals, { series: 3, markets: 2, bars: 4100, meetingTarget: 1, accumulating: 1, idle: 1 });
    assert.deepEqual(s.series.map((r) => `${r.symbol}/${r.timeframe}`), ["EURUSD/H1", "R_75/D1", "R_75/M1"]);
    const md = renderCandleDepthMarkdown(s);
    assert.match(md, /3 stored series over 2 markets, 4100 bars/);
    assert.match(md, /\| R_75 \| D1 \| deriv \| 4000 \|/);
    assert.match(md, /Depth is the span of STORED bars only/);
    assert.match(md, /Idle series keep their bars/);
  });
});

// ── Retention: nothing in the running server deletes stored candles ──────────
const SRC = fileURLToPath(new URL("../../../", import.meta.url)); // artifacts/api-server/src/
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "__qa__" || name === "node_modules") continue;
      walk(p, out);
    } else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

describe("stored candles are retained", () => {
  const files = walk(SRC).map((p) => ({ rel: relative(SRC, p), text: readFileSync(p, "utf8") }));

  it("the only server-side delete of market_candles / broker_candles is the test helper __deleteCachedSymbol", () => {
    const hits = files.flatMap(({ rel, text }) =>
      [...text.matchAll(/\.delete\(\s*(marketCandlesTable|brokerCandlesTable)\s*\)|\b(DELETE\s+FROM|TRUNCATE)\s+(TABLE\s+)?"?(market_candles|broker_candles)\b/gi)].map(() => rel),
    );
    assert.deepEqual(hits, ["lib/data/candleCache.ts"]);
    const helper = files.find((f) => f.rel === "lib/data/candleCache.ts")!.text;
    assert.match(helper, /export async function __deleteCachedSymbol[\s\S]{0,200}\.delete\(marketCandlesTable\)/);
  });

  it("no server code calls __deleteCachedSymbol", () => {
    const callers = files.filter(({ rel, text }) => rel !== "lib/data/candleCache.ts" && /__deleteCachedSymbol/.test(text)).map((f) => f.rel);
    assert.deepEqual(callers, []);
  });

  it("writes upsert by (symbol, timeframe, source, barTime), so re-fetching never shrinks a series", () => {
    const cache = files.find((f) => f.rel === "lib/data/candleCache.ts")!.text;
    assert.match(cache, /onConflictDoUpdate/);
  });
});
