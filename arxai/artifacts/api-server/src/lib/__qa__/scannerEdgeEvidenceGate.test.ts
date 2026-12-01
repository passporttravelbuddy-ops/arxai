// EDGE-EVIDENCE CAP (computeFinalRead step 9).
//
// Research 2026-11-11..12-01 found no direction call with a measured edge
// after cost (docs/ati-evidence: research program, cost floor, daily trend).
// Every other cap asks whether a read is TRUE; this one asks whether setups
// like it have WON. A clean, live, chart-confirmed BUY/SELL row stays
// TRADE_WATCH only when the scanner's graded outcome record shows a measured
// probability, an out-of-sample edge, and a win rate above the plan's
// break-even after the spread. Otherwise it is a watch idea, and says why.
//
// Run: node --import tsx --test --test-force-exit src/lib/__qa__/scannerEdgeEvidenceGate.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { computeFinalRead, edgeEvidenceShortfall, type ScannerOpportunity } from "../marketScanner.js";
import { BASE_RATE_ONLY, EDGE_BELOW_BREAKEVEN, MEASURED_EDGE, UNMEASURED } from "./_measuredEdgeStamp.js";

/** A row every OTHER cap lets through: live, chart-confirmed, no news, 2R plan. */
function cleanRow(over: Partial<ScannerOpportunity> = {}): ScannerOpportunity {
  return {
    symbol: "EURUSD", timeframe: "M5", bias: "bullish", recommendedAction: "BUY", setupType: "Continuation",
    score: 88, confidenceScore: 88, riskScore: 20, entrySniperScore: 80, riskRewardRatio: 2,
    reasonForTrade: "Support hold", reasonToAvoid: "", rulesPassed: [], rulesFailed: [],
    statusBadge: "HOT_SETUP", dataSource: "LIVE_FEED", chartConfirmed: true, selectable: true, tradeable: true,
    newsContext: { riskLevel: "none", alignsWithScanner: null },
    entry: 1.1, stopLoss: 1.099, takeProfit: 1.102,
    calibration: MEASURED_EDGE,
    ...over,
  } as unknown as ScannerOpportunity;
}

test("a measured, profitable edge keeps the clean row actionable", () => {
  const read = computeFinalRead(cleanRow());
  assert.equal(read.label, "TRADE_WATCH");
  assert.match(read.headline, /^Review the BUY setup on EURUSD M5/);
  assert.equal(edgeEvidenceShortfall(cleanRow()), null);
});

test("no calibration at all: withheld, says there is no measured record", () => {
  const read = computeFinalRead(cleanRow({ calibration: undefined }));
  assert.equal(read.label, "WAIT_FOR_CONFIRMATION");
  assert.match(read.headline, /ARX has no measured record that BUY setups on EURUSD M5 like this one win \(unmeasured \(N=0\)\)/);
  assert.match(read.headline, /watch idea, not a trade/);
});

test("unmeasured calibration: withheld, quotes its N", () => {
  const read = computeFinalRead(cleanRow({ calibration: UNMEASURED }));
  assert.equal(read.label, "WAIT_FOR_CONFIRMATION");
  assert.match(read.headline, /unmeasured \(N=12\)/);
});

test("measured base rate without an edge: withheld, says the score did not pick better ones", () => {
  const read = computeFinalRead(cleanRow({ calibration: BASE_RATE_ONLY }));
  assert.equal(read.label, "WAIT_FOR_CONFIRMATION");
  assert.match(read.headline, /won 41% of the time \(N=900\), the base rate/);
  assert.match(read.headline, /did not pick better ones out of sample/);
  assert.doesNotMatch(read.headline, /edge/i, "a base rate is never called an edge");
});

test("an edge whose win rate is below break-even: withheld with the numbers", () => {
  const read = computeFinalRead(cleanRow({ calibration: EDGE_BELOW_BREAKEVEN }));
  assert.equal(read.label, "WAIT_FOR_CONFIRMATION");
  assert.match(read.headline, /measured win rate 30% \(N=400\) is not above the 33% this 2\.0R plan needs to break even/);
});

test("the spread's cost raises the break-even: 60% clears 2R alone, not at 1R with a costly spread", () => {
  // 1R plan: break-even 50%; a spread costing 25% of the risk lifts it to 62.5%.
  const row = cleanRow({ takeProfit: 1.101, spreadCheck: { costR: 0.25 } as ScannerOpportunity["spreadCheck"] });
  const why = edgeEvidenceShortfall(row) ?? "";
  assert.match(why, /60% \(N=400\) is not above the 63% this 1\.0R plan needs to break even after a spread costing 25% of the risk/);
  assert.equal(computeFinalRead(row).label, "WAIT_FOR_CONFIRMATION");
  assert.equal(edgeEvidenceShortfall(cleanRow({ takeProfit: 1.101 })), null, "without the spread cost 60% clears 50%");
});

test("downgrade-only: it never raises a read another cap withheld, and never touches non-directional rows", () => {
  const stale = computeFinalRead(cleanRow({ dataSource: "STALE_FEED", calibration: MEASURED_EDGE }));
  assert.notEqual(stale.label, "TRADE_WATCH");
  const rejected = computeFinalRead(cleanRow({ statusBadge: "REJECTED_BY_RISK", calibration: UNMEASURED }));
  assert.equal(rejected.label, "NO_TRADE", "a rejection stays a rejection");
  assert.equal(edgeEvidenceShortfall(cleanRow({ recommendedAction: "WAIT" })), null);
});

test("a plan with no stop/target distance cannot be checked and is withheld", () => {
  const why = edgeEvidenceShortfall(cleanRow({ stopLoss: 1.1 })) ?? "";
  assert.match(why, /cannot be checked against this plan: it has no valid stop and target distance/);
});
