// Trade Decision Orchestrator: the direction-edge verdict (roadmap 2026-12-02, A2).
//
// The orchestrator returned BUY/SELL with shouldTrade, a position size and
// "composite confidence 70/100", and never asked whether the strategy's calls
// have ever won. It now carries the chosen strategy's verdict (the scanner's
// #163 rule) and says it in entryReason. Display only: action, shouldTrade,
// confidence and risk score are unchanged, because the paper autopilot reads
// them and paper trades are how a strategy's record gets measured.
//
// The real orchestrator runs over a fake database. The strategy scan is
// stubbed to a fixed BUY with a chosen calibration stamp; risk settings are
// stubbed to a low confidence floor. No network (caller-supplied bars).
//
// Run: node --import tsx --experimental-test-module-mocks --test --test-force-exit \
//        src/routes/__qa__/tradeDecisionDirectionEdge.test.ts

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { CalibrationStamp } from "../../lib/calibration/cache.js";
import { createFakeDb } from "./_fakeRouteDb.js";

// The orchestrator refuses entries while the session is "Closed" (22:00-24:00
// UTC), so the clock is fixed inside an open session; the bars stay in its past.
mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-04T10:00:00Z") });

const realDb = await import("@workspace/db");
mock.module("@workspace/db", { namedExports: { ...realDb, db: createFakeDb({}).db } });

const { MEASURED_EDGE, BASE_RATE_ONLY, UNMEASURED } = await import("../../lib/__qa__/_measuredEdgeStamp.js");
let stamp: CalibrationStamp = UNMEASURED;
const strategyUrl = new URL("../../lib/strategyEngine.ts", import.meta.url).href;
const realStrategy = await import(strategyUrl);
mock.module(strategyUrl, {
  namedExports: {
    ...realStrategy,
    runStrategyScan: (symbol: string) => ({
      symbol, direction: "BUY", score: 90, rawScore: 90, strategy: "Trend Continuation",
      entryPrice: 1.1, stopLoss: 1.099, takeProfit: 1.102, reason: "fixture", riskWarning: "",
      calibration: stamp, calibratedProbability: stamp.probability,
    }),
  },
});
const riskUrl = new URL("../../lib/risk/userRiskSettings.ts", import.meta.url).href;
const realRisk = await import(riskUrl);
mock.module(riskUrl, {
  namedExports: { ...realRisk, getOrCreateUserRiskSettings: async () => ({ minConfidenceScore: 10, riskPerTradePct: 1, maxLotSize: 1 }) },
});

const { orchestrate } = await import("../tradeDecision.js");

const bars = Array.from({ length: 260 }, (_, i) => ({
  time: new Date(Date.parse("2026-12-01T00:00:00Z") + i * 60_000).toISOString(),
  open: 1.1, high: 1.1005, low: 1.0995, close: 1.1, volume: 0,
}));
const evaluate = () => orchestrate({ symbol: "EURUSD", candles: bars, proposedAction: "AUTO", injectMarketIssue: "NONE" } as never, 7);

test("an unmeasured strategy BUY says it is a watch idea; the decision itself is unchanged", async () => {
  stamp = UNMEASURED;
  const d = await evaluate();
  assert.equal(d.action, "BUY");
  assert.equal(d.shouldTrade, true, "paper autopilot behaviour is unchanged");
  assert.equal(d.directionEdge?.status, "unmeasured");
  assert.match(d.entryReason, /^Trend Continuation fired BUY/);
  assert.match(d.entryReason, /no measured record that BUY setups on EURUSD caller-supplied bars .* \(unmeasured \(N=12\)\)\. Treat it as a watch idea, not a trade\.$/);
});

test("a measured record without an out-of-sample edge names the strategy and the base rate", async () => {
  stamp = BASE_RATE_ONLY;
  const d = await evaluate();
  assert.equal(d.directionEdge?.status, "no_edge");
  assert.match(d.entryReason, /Trend Continuation strategy calls like this won 41% of the time \(N=900\)/);
});

test("a measured edge above this plan's break-even adds nothing to the reason", async () => {
  stamp = MEASURED_EDGE;
  const d = await evaluate();
  assert.equal(d.directionEdge?.status, "measured_edge");
  assert.equal(d.directionEdge?.actionable, true);
  assert.doesNotMatch(d.entryReason, /watch idea/);
});

test("the verdict never changes confidence or the risk score", async () => {
  stamp = UNMEASURED;
  const a = await evaluate();
  stamp = MEASURED_EDGE;
  const b = await evaluate();
  assert.equal(a.confidence, b.confidence);
  assert.equal(a.riskScore, b.riskScore);
  assert.equal(a.positionSize, b.positionSize);
});
