// The scanner's spread rule is judged on the viewer's own MT5 quote, never a
// shared feed's or another trader's (accuracy audit 2026-11-25).
//
// Measured on 32,933 EA v1.35 MT5 demo ticks: V75 spread 8 on the Deriv
// public feed the scanner read, 15.78 on the MT5 venue. At a V75 mid of
// 46,400 that is penalty 17 (passes the limit of 30) against penalty 34
// (fails). V75_1S: 0.6 vs 1.22.
//
// Run: DATABASE_URL=postgres://nobody@127.0.0.1:1/none node --import tsx --test --test-force-exit src/lib/__qa__/scannerSpreadVenue.test.ts

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { analyzeMarketFromCandles, SPREAD_PENDING_VENUE_TEXT, type AnalysisCandle } from "../aiBrain.js";
import { opportunityScore, statusBadgeFor, type ScannerOpportunity } from "../marketScanner.js";
import { recordMt5Tick, __resetMt5ProviderStore } from "../data/providers/mt5Provider.js";
import { fixedFeedScope, runWithFeedScope } from "../data/feedScope.js";
import { applyViewerSpreadChecks, currentSpreadViewer, judgeSpreadForViewer } from "../scannerSpreadVenue.js";

const MID = 46_400;
const FEED_SPREAD = 8;
const MT5_SPREAD = 15.78;
const ME = { userId: 7, bridgeConnectionId: 70 };
const OTHER = { userId: 8, bridgeConnectionId: 80 };

/** 30 constructed bars drifting up ~1 % with even ranges (not market data). */
function upBars(): AnalysisCandle[] {
  return Array.from({ length: 30 }, (_, i) => {
    const c = MID * (1 - 0.01 + 0.01 * (i / 29));
    return { o: c - 2, h: c + 10, l: c - 10, c };
  });
}

/** The shared scan's row: Deriv feed quote, spread rule left unchecked. */
function scannedRow(spread = FEED_SPREAD): ScannerOpportunity {
  const a = analyzeMarketFromCandles("V75", "M5", upBars(), { mid: MID, spread, spreadIsExecutionVenue: false }, "LIVE_FEED", "deriv_public");
  const opp = opportunityScore(a, 7, { spreadPrice: spread });
  return {
    symbol: "V75", timeframe: "M5", bias: a.marketBias, recommendedAction: a.recommendedAction,
    score: a.confidenceScore, confidenceScore: a.confidenceScore, riskScore: a.riskScore,
    reasonForTrade: a.reasonForTrade, reasonToAvoid: a.reasonToAvoid,
    rulesPassed: a.rulesPassed, rulesFailed: a.rulesFailed, rulesUnchecked: a.rulesUnchecked ?? [],
    statusBadge: statusBadgeFor(a, opp), opportunity: opp,
    feedSpread: { spread, mid: MID, provider: "deriv_public" },
  } as unknown as ScannerOpportunity;
}

/** Two posts 2 s apart so the second tick's time is producer-observed. */
function streamTick(who: { userId: number; bridgeConnectionId: number }, spread: number, now = Date.now()) {
  const bridge = { bridgeConnectionId: who.bridgeConnectionId, userId: who.userId };
  recordMt5Tick("V75", { brokerSymbol: "Volatility 75 Index", bid: MID - 1, ask: MID - 1 + spread, brokerTimeMs: now - 2000, eaUtcMs: now - 2000 }, bridge);
  recordMt5Tick("V75", { brokerSymbol: "Volatility 75 Index", bid: MID - spread / 2, ask: MID + spread / 2, brokerTimeMs: now, eaUtcMs: now }, bridge);
}

beforeEach(() => __resetMt5ProviderStore());

test("the shared scan leaves the rule unchecked on the feed's spread (no pass on penalty 17)", () => {
  const row = scannedRow();
  assert.ok(row.rulesUnchecked?.includes("spread_acceptable"));
  assert.ok(!row.rulesPassed.includes("spread_acceptable"));
  assert.ok(!row.rulesFailed.includes("spread_acceptable"));
  assert.ok(row.reasonForTrade.includes(SPREAD_PENDING_VENUE_TEXT), row.reasonForTrade);
  assert.equal(row.recommendedAction, "BUY");
});

test("the viewer's own MT5 quote (15.78, penalty 34) fails the rule and downgrades BUY", () => {
  streamTick(ME, MT5_SPREAD);
  const shared = scannedRow();
  const [row] = applyViewerSpreadChecks([shared], ME);
  assert.equal(row.spreadCheck?.status, "FAILED");
  assert.equal(row.spreadCheck?.venue, "YOUR_MT5");
  assert.equal(row.spreadCheck?.penalty, 34);
  assert.ok(row.rulesFailed.includes("spread_acceptable"));
  assert.ok(!row.rulesUnchecked?.includes("spread_acceptable"));
  assert.equal(row.recommendedAction, "WAIT");
  assert.equal(row.statusBadge, "WAIT_FOR_CONFIRMATION");
  assert.match(row.reasonToAvoid, /spread on your MT5 quote is too wide .*penalty 34, limit 30/);
  assert.match(row.reasonForTrade, /spread too wide on your MT5 quote/);
  // The shared snapshot row is untouched.
  assert.ok(shared.rulesUnchecked?.includes("spread_acceptable"));
  assert.equal(shared.recommendedAction, "BUY");
});

test("the viewer's own MT5 quote at the feed's spread (8, penalty 17) passes and says so", () => {
  streamTick(ME, FEED_SPREAD);
  const [row] = applyViewerSpreadChecks([scannedRow()], ME);
  assert.equal(row.spreadCheck?.status, "PASSED");
  assert.equal(row.spreadCheck?.penalty, 17);
  assert.ok(row.rulesPassed.includes("spread_acceptable"));
  assert.equal(row.recommendedAction, "BUY");
  assert.match(row.reasonForTrade, /spread acceptable on your MT5 quote/);
});

test("V75_1S measured spreads: feed 0.6 passes, MT5 1.22 fails", () => {
  const mid = 3_210;
  const judge = (spread: number) => {
    const row = { symbol: "V75_1S", feedSpread: undefined } as unknown as ScannerOpportunity;
    __resetMt5ProviderStore();
    const bridge = { bridgeConnectionId: ME.bridgeConnectionId, userId: ME.userId };
    const now = Date.now();
    recordMt5Tick("V75_1S", { bid: mid - 1, ask: mid - 1 + spread, brokerTimeMs: now - 2000, eaUtcMs: now - 2000 }, bridge);
    recordMt5Tick("V75_1S", { bid: mid - spread / 2, ask: mid + spread / 2, brokerTimeMs: now, eaUtcMs: now }, bridge);
    return judgeSpreadForViewer(row, ME, now);
  };
  assert.equal(judge(0.6).status, "PASSED");
  const mt5 = judge(1.22);
  assert.equal(mt5.status, "FAILED");
  assert.equal(mt5.penalty, 38);
});

test("another trader's MT5 quote is never used: the rule stays unchecked", () => {
  streamTick(OTHER, MT5_SPREAD);
  const [row] = applyViewerSpreadChecks([scannedRow()], ME);
  assert.equal(row.spreadCheck?.status, "UNCHECKED");
  assert.ok(row.rulesUnchecked?.includes("spread_acceptable"));
  assert.equal(row.recommendedAction, "BUY");
  assert.match(row.spreadCheck!.reason, /not checked: your MT5 bridge is not streaming a quote/);
});

test("a quote in the viewer's bridge partition written for another user is not theirs", () => {
  streamTick({ userId: OTHER.userId, bridgeConnectionId: ME.bridgeConnectionId }, MT5_SPREAD);
  assert.equal(judgeSpreadForViewer(scannedRow(), ME).status, "UNCHECKED");
});

test("no bridge, no viewer, or a quote that stopped streaming: unchecked with the reason", () => {
  streamTick(ME, MT5_SPREAD);
  assert.match(judgeSpreadForViewer(scannedRow(), { userId: 7, bridgeConnectionId: null }).reason, /no connected MT5 bridge/);
  assert.match(judgeSpreadForViewer(scannedRow(), { userId: null, bridgeConnectionId: null }).reason, /no signed-in trader/);
  assert.match(judgeSpreadForViewer(scannedRow(), ME, Date.now() + 61_000).reason, /not streaming live/);
});

test("a wide non-MT5 feed spread keeps the rule failed without a venue quote; a narrow one never passes it", () => {
  const wide = applyViewerSpreadChecks([scannedRow(16)], ME)[0];
  assert.equal(wide.spreadCheck?.status, "FAILED");
  assert.equal(wide.spreadCheck?.venue, "DATA_FEED");
  assert.equal(wide.recommendedAction, "WAIT");
  const narrow = applyViewerSpreadChecks([scannedRow(FEED_SPREAD)], ME)[0];
  assert.equal(narrow.spreadCheck?.status, "UNCHECKED");
});

test("the request's bound reader is the viewer", async () => {
  const viewer = await runWithFeedScope(fixedFeedScope(ME.bridgeConnectionId, ME.userId), () => currentSpreadViewer());
  assert.deepEqual(viewer, ME);
  assert.deepEqual(await currentSpreadViewer(), { userId: null, bridgeConnectionId: null });
});
