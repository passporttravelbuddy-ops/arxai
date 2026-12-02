// Selected market: a shown BUY or SELL bias carries the direction-edge verdict
// (roadmap 2026-12-02, A1), and its reason is the first caution. Harness from
// selectedMarketLiveTruth.test.ts: database stubbed to throw, chart and
// calendar injected, no network.
//
// Run: node --import tsx --experimental-test-module-mocks --test --test-force-exit \
//        src/lib/scannerSelected/__qa__/selectedMarketDirectionEdge.test.ts

import { beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";

process.env.DATABASE_URL = "postgres://qa:qa@127.0.0.1:1/offline_never_connects";
process.env["ECONOMIC_CALENDAR_PROVIDER"] = "trading_economics";
process.env["TRADING_ECONOMICS_KEY"] = "te-key-selected-market-test";
const database = await import("@workspace/db");
mock.method(database.pool, "query", () => { throw new Error("Unexpected database access"); });
mock.method(database.pool, "connect", () => { throw new Error("Unexpected database access"); });

const fakeDb = {
  select: () => { throw new Error("Unexpected database access"); },
};
mock.module("@workspace/db", { namedExports: { ...database, db: fakeDb } });

const { getSelectedMarketSnapshot, clearSelectedMarketCache } = await import("../selectedMarket.js");
const cache = await import("../../calibration/cache.js");
type Deps = Parameters<typeof getSelectedMarketSnapshot>[1];

const M15 = 15 * 60_000;

function chart(trailingIntervals: number | null, nowMs: number) {
  const lastClosedClose = Math.floor(nowMs / M15) * M15;
  const n = 200;
  const candles = Array.from({ length: n }, (_, i) => {
    const closeMs = lastClosedClose - (n - 1 - i) * M15;
    const close = 1.10 + (0.05 * i) / (n - 1);
    return {
      open: close, high: close + 0.00025, low: close - 0.00025, close,
      openTime: new Date(closeMs - M15).toISOString(), closeTime: new Date(closeMs).toISOString(),
      volume: 0, tickVolume: null, isComplete: true, isFinal: true, isForming: false,
    };
  });
  return {
    candles,
    feedStatus: {
      symbol: "EURUSD", displaySymbol: "EUR/USD", assetClass: "forex", source: "mt5_broker",
      // Mirrors chartDataService: a gap of 2 is "delayed" and not live.
      isLive: trailingIntervals == null || trailingIntervals <= 1,
      lastTickTime: null, lastCandleTime: candles[n - 1]!.closeTime, latencyMs: 10,
      missingCandleCount: 0, duplicateCount: 0, outOfOrderCount: 0, invalidOhlcCount: 0,
      trailingIntervals, stale: false,
      quality: trailingIntervals != null && trailingIntervals >= 2 ? "delayed" : "clean",
      warning: null, aiUsable: trailingIntervals == null || trailingIntervals <= 1,
      feedReadinessState: null, message: "", completenessReason: null,
    },
  };
}

const noEvents: NonNullable<Deps>["loadEventsFn"] = async () => ({ events: [], scorerInput: [], calendarAvailable: true, calendar: { checked: true, note: null } });

beforeEach(() => {
  clearSelectedMarketCache();
  cache.clearCalibrationCache();
});

test("a live BUY bias with no graded record says it is a watch idea, first", async (t) => {
  const now = Date.UTC(2026, 11, 2, 14, 14, 50);
  t.mock.method(Date, "now", () => now);
  const deps: Deps = { getChartCandlesFn: (async () => chart(1, now)) as never, loadEventsFn: noEvents };
  const out = await getSelectedMarketSnapshot({ symbolRaw: "EURUSD", viewerUserId: 7 }, deps);
  assert.ok(out.ok);
  if (!out.ok) return;
  assert.equal(out.dataState, "LIVE_CONFIRMED");
  assert.equal(out.highlights.bias, "BUY", "the raw bias is unchanged");
  assert.equal(out.directionEdge.status, "unmeasured");
  assert.match(out.directionEdge.reason!, /no measured record that BUY setups on EURUSD M15 .* watch idea, not a trade/);
  assert.equal(out.explanation.cautions[0], out.directionEdge.reason);
});

test("a withheld read shows no bias and no verdict", async (t) => {
  const now = Date.UTC(2026, 11, 2, 14, 14, 50);
  t.mock.method(Date, "now", () => now);
  const deps: Deps = { getChartCandlesFn: (async () => chart(3, now)) as never, loadEventsFn: noEvents };
  const out = await getSelectedMarketSnapshot({ symbolRaw: "EURUSD", viewerUserId: 7 }, deps);
  assert.ok(out.ok);
  if (!out.ok) return;
  assert.notEqual(out.dataState, "LIVE_CONFIRMED");
  assert.equal(out.highlights.bias, "WAIT");
  assert.equal(out.directionEdge.status, "no_call");
  assert.equal(out.explanation.cautions.some((c) => /watch idea/.test(c)), false);
});
