// Pattern copy says what ARX measured (roadmap 2026-12-02, A3).
//
// Detection is verified, but in the forward test on real bars no pattern
// reached its drawn target more often than a driftless price
// (docs/PATTERN_DETECTION_QUALITY.md section 5: 0 of 32 groups). The served
// reliability note said stats were "withheld until enough resolved samples
// accrue", and an actionable read asked "Would a disciplined trader take
// this? Only with a confirmed trigger...". Both now say a pattern describes
// shape and does not predict.
//
// Run: node --import tsx --test --test-force-exit src/lib/data/chart/__qa__/patternForwardTestCopy.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PATTERN_FORWARD_TEST_NOTE, buildPatternReasoningBlock, type PatternDetection } from "@workspace/domain/market";
import { buildPatternLibraryRead } from "../patternTruthService.js";
import type { Candle } from "../../types.js";

const bar = (open: number, high: number, low: number, close: number) => ({ open, high, low, close });
function bullFlag() {
  return [
    bar(0.999, 1.001, 0.998, 1.0), bar(1.009, 1.011, 1.008, 1.01), bar(1.019, 1.021, 1.018, 1.02), bar(1.029, 1.031, 1.028, 1.03),
    bar(1.03, 1.032, 1.028, 1.03), bar(1.03, 1.032, 1.028, 1.0295), bar(1.0295, 1.0315, 1.0285, 1.029), bar(1.029, 1.031, 1.028, 1.0288),
    bar(1.0288, 1.0308, 1.0278, 1.0285), bar(1.0285, 1.0305, 1.0275, 1.0283), bar(1.0283, 1.0303, 1.0273, 1.028), bar(1.028, 1.03, 1.027, 1.0285),
    bar(1.0285, 1.0305, 1.0275, 1.029),
  ];
}
const toCandles = (rows: ReturnType<typeof bar>[]): Candle[] =>
  rows.map((r, i) => ({ time: new Date(Date.UTC(2024, 0, 1) + i * 15 * 60_000).toISOString(), ...r }));

const PREDICTIVE = /more reliable|raises? reliability|likely|high[- ]probability|withheld until enough resolved|would a disciplined trader take this/i;

test("the note states the measured forward result and what the score means", () => {
  assert.match(PATTERN_FORWARD_TEST_NOTE, /none of the 32 pattern and timeframe groups/);
  assert.match(PATTERN_FORWARD_TEST_NOTE, /does not predict the next move/);
  assert.match(PATTERN_FORWARD_TEST_NOTE, /not a chance of reaching a target/);
  const doc = readFileSync(fileURLToPath(new URL("../../../../../../../docs/PATTERN_DETECTION_QUALITY.md", import.meta.url)), "utf8");
  assert.match(doc, /\*\*0 of 32 differ from p0\.\*\*/, "the note cites the report's current result");
});

test("every served detection carries the measured note; no served string claims prediction", () => {
  const read = buildPatternLibraryRead({
    symbol: "EURUSD", displaySymbol: "EUR/USD", timeframe: "M15", rawCandles: toCandles(bullFlag()),
    feedConfirmed: true, feedStale: false, sufficiencyAllowsSetup: true,
  });
  assert.ok(read);
  const served = JSON.stringify(read);
  assert.ok(served.includes(PATTERN_FORWARD_TEST_NOTE));
  assert.doesNotMatch(served, PREDICTIVE);
  assert.ok(!served.includes("contextFilters"), "the library's unmeasured context filters are not served");
});

test("an actionable read says it describes shape, not a forecast, and is not an edge", () => {
  const detection = {
    id: "bull_flag", name: "Bull Flag", family: "continuation", assetClass: "forex", direction: "buy", status: "confirmed",
    confidence: 70, quality: "B", locationQuality: "unknown", confirmationLevel: 1.03, invalidationLevel: 1.027,
    targets: [], targetRoom: "unknown", candlesUsed: 13, minCandles: 12, rationale: [], failureModes: [],
    reliabilityNote: PATTERN_FORWARD_TEST_NOTE, researchRefs: [], warnings: [], contextOnly: false, freshnessRespected: true,
  } as unknown as PatternDetection;
  const block = buildPatternReasoningBlock({
    symbol: "EURUSD", detection,
    read: { tradeRead: "buy", conditional: false, contextOnly: false, reasons: ["confirmed"] } as never,
  });
  assert.equal(block.decision, "Bull Flag reads as a bullish (long) idea on EURUSD. It describes shape; it does not predict the next move.");
  assert.match(block.traderTest, /context, not an edge: ARX found no pattern that reaches its target more often than chance/);
  assert.ok(block.riskNote.includes(PATTERN_FORWARD_TEST_NOTE));
  assert.doesNotMatch(JSON.stringify(block), PREDICTIVE);
});
