// Direction-edge verdict (roadmap 2026-12-02, A1).
//
// Every surface that shows a raw BUY or SELL now carries the scanner's #163
// rule as a verdict: a trade idea only with a measured, out-of-sample edge
// above the plan's break-even; otherwise a watch idea with a reason. The raw
// call itself is unchanged (it is what gets graded).
//
// Offline: dummy DATABASE_URL, keyless calendar, caller-supplied bars.
//
// Run: node --import tsx --test --test-force-exit src/lib/edge/__qa__/directionEdge.test.ts

import { test, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fitCalibration, fitKey, seededRandom } from "@workspace/domain/calibration";

const ENV_KEYS = ["DATABASE_URL", "TWELVEDATA_API_KEY", "POLYGON_API_KEY", "FINNHUB_API_KEY",
  "ALPHA_VANTAGE_API_KEY", "NEWSAPI_API_KEY", "DERIV_APP_ID", "DERIV_API_TOKEN",
  "ECONOMIC_CALENDAR_PROVIDER", "TRADING_ECONOMICS_KEY", "TRADING_ECONOMICS_SECRET", "FRED_API_KEY"] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
for (const k of ENV_KEYS) delete process.env[k];
process.env.DATABASE_URL = "postgres://qa:qa@127.0.0.1:1/qa_offline_never_connects";
process.env.ECONOMIC_CALENDAR_PROVIDER = "trading_economics";
const { __resetEconomicCalendarStateForTests, __setEconomicCalendarFetcherForTests } =
  await import("../../news/calendar/economicCalendarService.js");
__resetEconomicCalendarStateForTests();
__setEconomicCalendarFetcherForTests(async () => { throw new Error("offline fixture must not fetch a calendar"); });
after(() => {
  __resetEconomicCalendarStateForTests();
  __setEconomicCalendarFetcherForTests(null);
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const { directionEdgeVerdict } = await import("../directionEdge.js");
const { MEASURED_EDGE, BASE_RATE_ONLY, EDGE_BELOW_BREAKEVEN, UNMEASURED } = await import("../../__qa__/_measuredEdgeStamp.js");
const { analyzeMarketFromCandles } = await import("../../aiBrain.js");
const { maskSimulatorMarketAnalysis } = await import("../../honesty/feedTruthCopy.js");
const { analyzeMarket: brainAnalyze } = await import("../../../brain/marketBrain.js");
const cache = await import("../../calibration/cache.js");

afterEach(() => cache.clearCalibrationCache());

// 2R plan: entry 100, stop 99, target 102 → break-even 1/3 before costs.
const plan = { symbol: "EURUSD", timeframe: "M5", entry: 100, stopLoss: 99, takeProfit: 102 };

test("no BUY or SELL: no call, no reason", () => {
  const v = directionEdgeVerdict({ ...plan, side: "WAIT", calibration: MEASURED_EDGE });
  assert.equal(v.status, "no_call");
  assert.equal(v.actionable, false);
  assert.equal(v.reason, null);
});

test("simulated candles are never a trade idea, whatever the record says", () => {
  const v = directionEdgeVerdict({ ...plan, side: "BUY", calibration: MEASURED_EDGE, simulated: true });
  assert.equal(v.status, "simulated");
  assert.equal(v.actionable, false);
  assert.match(v.reason!, /simulated candles/);
  assert.match(v.reason!, /watch idea, not a trade/);
});

test("unmeasured: a watch idea that names the sample", () => {
  const v = directionEdgeVerdict({ ...plan, side: "SELL", calibration: UNMEASURED });
  assert.deepEqual([v.status, v.actionable, v.n, v.probability], ["unmeasured", false, 12, null]);
  assert.match(v.reason!, /no measured record that SELL setups on EURUSD M5 .* \(unmeasured \(N=12\)\)/);
  const none = directionEdgeVerdict({ ...plan, side: "SELL", calibration: null });
  assert.match(none.reason!, /unmeasured \(N=0\)/);
});

test("measured with no out-of-sample edge: names the engine and the base rate", () => {
  const v = directionEdgeVerdict({ ...plan, side: "BUY", calibration: BASE_RATE_ONLY, engine: "Market Brain" });
  assert.deepEqual([v.status, v.actionable, v.probability, v.n], ["no_edge", false, 0.41, 900]);
  assert.match(v.reason!, /^Market Brain calls like this won 41% of the time \(N=900\), the base rate/);
});

test("edge below the plan's break-even (and the spread raises the bar)", () => {
  const v = directionEdgeVerdict({ ...plan, side: "BUY", calibration: EDGE_BELOW_BREAKEVEN });
  assert.equal(v.status, "below_breakeven");
  assert.ok(Math.abs(v.breakEven! - 1 / 3) < 1e-9);
  assert.match(v.reason!, /not above the 33% this 2\.0R plan needs/);
  // 60% clears 33%, but not a 1R plan paying a spread of 25% of the risk: (1+0.25)/2 = 62.5%.
  const costly = directionEdgeVerdict({ ...plan, takeProfit: 101, side: "BUY", calibration: MEASURED_EDGE, costR: 0.25 });
  assert.equal(costly.status, "below_breakeven");
  assert.match(costly.reason!, /after a spread costing 25% of the risk/);
});

test("no valid stop or target: cannot be checked", () => {
  const v = directionEdgeVerdict({ ...plan, stopLoss: 100, side: "BUY", calibration: MEASURED_EDGE });
  assert.equal(v.status, "no_plan");
  assert.equal(v.actionable, false);
});

test("a measured edge above break-even is the only trade idea", () => {
  const v = directionEdgeVerdict({ ...plan, side: "BUY", calibration: MEASURED_EDGE });
  assert.deepEqual([v.status, v.actionable, v.reason, v.probability, v.n, v.source], ["measured_edge", true, null, 0.6, 400, "historical_replay"]);
});

// ── Sources ────────────────────────────────────────────────────────────────

function trend(n: number, up: boolean) {
  return Array.from({ length: n }, (_, i) => {
    const o = 100 + (up ? i : -i) * 0.2;
    const c = o + (up ? 0.15 : -0.15);
    return { o, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, c };
  });
}
function noise(n: number, seed: number) {
  const r = seededRandom(seed);
  return Array.from({ length: n }, (_, i) => ({ at: new Date(i * 1000), resolvedAt: new Date(i * 1000 + 1), score: Math.floor(r() * 50) + 45, outcome: (r() < 0.45 ? 1 : 0) as 0 | 1 }));
}

/** A directional live-feed analysis from the aiBrain engine (BUY or SELL). */
function directionalLive() {
  for (const up of [true, false]) {
    const candles = trend(30, up);
    const a = analyzeMarketFromCandles("EURUSD", "M5", candles, { mid: candles.at(-1)!.c, spread: 0.0001 }, "LIVE_FEED");
    if (a.recommendedAction === "BUY" || a.recommendedAction === "SELL") return a;
  }
  throw new Error("fixture produced no directional call");
}

test("aiBrain: a live-feed BUY/SELL with no scanner record is a watch idea; the raw call is unchanged", () => {
  const a = directionalLive();
  assert.ok(a.recommendedAction === "BUY" || a.recommendedAction === "SELL", "raw call kept for grading");
  assert.equal(a.directionEdge.status, "unmeasured");
  assert.match(a.directionEdge.reason!, new RegExp(`no measured record that ${a.recommendedAction} setups on EURUSD M5`));
});

test("aiBrain: the verdict reads the scanner's graded record for that market", () => {
  cache.replaceCalibrationCache([[fitKey(cache.SCANNER_CALIBRATION_KEY, "EURUSD", "M5"),
    { fit: fitCalibration(noise(400, 7)), version: 1, source: "historical_replay", fittedAt: "2026-12-02T00:00:00Z" }]]);
  const a = directionalLive();
  assert.equal(a.directionEdge.n, 400);
  assert.equal(a.directionEdge.source, "historical_replay");
  assert.equal(a.directionEdge.actionable, false, "noise has no edge");
});

test("aiBrain: a simulator analysis is never a trade idea; a REJECT is no call", () => {
  const candles = trend(30, true);
  const sim = analyzeMarketFromCandles("EURUSD", "M5", candles, { mid: candles.at(-1)!.c, spread: 0.0001 }, "SIMULATOR");
  if (sim.recommendedAction === "BUY" || sim.recommendedAction === "SELL") assert.equal(sim.directionEdge.status, "simulated");
  const none = analyzeMarketFromCandles("EURUSD", "M5", [], { mid: 0, spread: 0 }, "LIVE_FEED");
  assert.equal(none.directionEdge.status, "no_call");
});

test("the simulator mask withholds the verdict too (its reason names the side)", () => {
  const candles = trend(30, true);
  const sim = analyzeMarketFromCandles("EURUSD", "M5", candles, { mid: candles.at(-1)!.c, spread: 0.0001 }, "SIMULATOR");
  const masked = maskSimulatorMarketAnalysis(sim);
  assert.equal(masked.directionEdge.status, "no_call");
  assert.equal(masked.directionEdge.reason, null);
  assert.doesNotMatch(JSON.stringify(masked), /"(BUY|SELL)"/);
});

/** A zigzag trend (swing highs and lows), which the Brain reads as structure. */
function bars(n: number, up: boolean) {
  const t0 = Date.parse("2026-12-01T00:00:00.000Z");
  let prev = 1.1;
  return Array.from({ length: n }, (_, i) => {
    const close = 1.1 + (up ? 1 : -1) * i * 0.0003 + 0.001 * Math.sin(i / 2);
    const open = prev;
    prev = close;
    return { time: new Date(t0 + i * 60_000).toISOString(), open, high: Math.max(open, close) + 0.0001, low: Math.min(open, close) - 0.0001, close, volume: 100 };
  });
}
const OPEN = { minConfidence: 0, enableNewsFilter: false, enableSessionFilter: false };

async function directionalBrain() {
  for (const up of [true, false]) {
    const out = await brainAnalyze("EURUSD", bars(250, up), undefined, OPEN);
    if (out.available && (out.direction === "BUY" || out.direction === "SELL")) return out;
  }
  throw new Error("fixture produced no Market Brain call");
}

test("Market Brain: a BUY/SELL has no graded record, so it is a watch idea", async () => {
  const out = await directionalBrain();
  assert.equal(out.directionEdge.status, "unmeasured");
  assert.equal(out.directionEdge.actionable, false);
  assert.match(out.directionEdge.reason!, /no measured record that (BUY|SELL) setups on EURUSD M1/);
  assert.equal(out.riskApproved, true, "the Brain's own filters are unchanged");
});

test("Market Brain: reads its own key, never the scanner's record", async () => {
  cache.replaceCalibrationCache([[fitKey(cache.SCANNER_CALIBRATION_KEY, "EURUSD", "M1"),
    { fit: fitCalibration(noise(400, 9)), version: 1, source: "historical_replay", fittedAt: "" }]]);
  assert.equal((await directionalBrain()).directionEdge.status, "unmeasured");
  cache.replaceCalibrationCache([[fitKey(cache.MARKET_BRAIN_CALIBRATION_KEY, "EURUSD", "M1"),
    { fit: fitCalibration(noise(400, 9)), version: 1, source: "brain_outcomes", fittedAt: "" }]]);
  const read = (await directionalBrain()).directionEdge;
  assert.equal(read.n, 400);
  assert.equal(read.source, "brain_outcomes");
});

test("Market Brain: a blocked call is WAIT with no verdict reason", async () => {
  const out = await brainAnalyze("EURUSD", bars(250, true), undefined, { minConfidence: 100, enableNewsFilter: false, enableSessionFilter: false });
  assert.ok(out.available);
  if (!out.available) return;
  assert.equal(out.direction, "WAIT");
  assert.equal(out.directionEdge.status, "no_call");
  assert.equal(out.directionEdge.reason, null);
});
