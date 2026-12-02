// The scanner's spread rule is judged on the viewer's own MT5 quote, never a
// shared feed's or another trader's (accuracy audit 2026-11-25).
//
// Measured on 32,933 EA v1.35 MT5 demo ticks: V75 spread 8 on the Deriv
// public feed the scanner read, 15.78 on the MT5 venue. V75_1S: 0.6 vs 1.22.
//
// The rule judges the round-trip spread against the card's own stop distance
// (at most 10% of the risk). The constructed V75 bars below give a 150-point
// stop: the feed's 8 costs 5% (would pass), the venue's 15.78 costs 11% (fails).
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

/** 30 constructed bars drifting up ~1 % with even 100-point ranges (not market data): stop 150 away. */
function upBars(): AnalysisCandle[] {
  return Array.from({ length: 30 }, (_, i) => {
    const c = MID * (1 - 0.01 + 0.01 * (i / 29));
    return { o: c - 2, h: c + 50, l: c - 50, c };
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
    entry: MID, stopLoss: a.stopLoss, takeProfit: a.takeProfit,
  } as unknown as ScannerOpportunity;
}

/** Two posts 2 s apart so the second tick's time is producer-observed. */
function streamTick(who: { userId: number; bridgeConnectionId: number }, spread: number, now = Date.now()) {
  const bridge = { bridgeConnectionId: who.bridgeConnectionId, userId: who.userId };
  recordMt5Tick("V75", { brokerSymbol: "Volatility 75 Index", bid: MID - 1, ask: MID - 1 + spread, brokerTimeMs: now - 2000, eaUtcMs: now - 2000 }, bridge);
  recordMt5Tick("V75", { brokerSymbol: "Volatility 75 Index", bid: MID - spread / 2, ask: MID + spread / 2, brokerTimeMs: now, eaUtcMs: now }, bridge);
}

beforeEach(() => __resetMt5ProviderStore());

test("the shared scan leaves the rule unchecked on the feed's spread (no pass at 5% of the risk)", () => {
  const row = scannedRow();
  assert.equal(Math.abs(row.entry - row.stopLoss), 150, "fixture: a 150-point stop");
  assert.ok(row.rulesUnchecked?.includes("spread_acceptable"));
  assert.ok(!row.rulesPassed.includes("spread_acceptable"));
  assert.ok(!row.rulesFailed.includes("spread_acceptable"));
  assert.ok(row.reasonForTrade.includes(SPREAD_PENDING_VENUE_TEXT), row.reasonForTrade);
  assert.equal(row.recommendedAction, "BUY");
});

test("the viewer's own MT5 quote (15.78, 11% of a 150-point stop) fails the rule and downgrades BUY", () => {
  streamTick(ME, MT5_SPREAD);
  const shared = scannedRow();
  const [row] = applyViewerSpreadChecks([shared], ME);
  assert.equal(row.spreadCheck?.status, "FAILED");
  assert.equal(row.spreadCheck?.venue, "YOUR_MT5");
  assert.ok(Math.abs(row.spreadCheck!.costR! - 15.78 / 150) < 1e-9);
  assert.equal(row.spreadCheck?.stopDistance, 150);
  assert.equal(row.spreadCheck?.limit, 0.1);
  assert.ok(row.rulesFailed.includes("spread_acceptable"));
  assert.ok(!row.rulesUnchecked?.includes("spread_acceptable"));
  assert.equal(row.recommendedAction, "WAIT");
  assert.equal(row.statusBadge, "WAIT_FOR_CONFIRMATION");
  assert.match(row.reasonToAvoid, /spread on your MT5 quote costs 11% of this trade's risk, too much for this stop \(spread 15\.78 against a stop 150 away; limit 10%\)/);
  assert.match(row.reasonForTrade, /spread too wide on your MT5 quote/);
  // The shared snapshot row is untouched.
  assert.ok(shared.rulesUnchecked?.includes("spread_acceptable"));
  assert.equal(shared.recommendedAction, "BUY");
});

test("the viewer's own MT5 quote at the feed's spread (8, 5% of the risk) passes and says so", () => {
  streamTick(ME, FEED_SPREAD);
  const [row] = applyViewerSpreadChecks([scannedRow()], ME);
  assert.equal(row.spreadCheck?.status, "PASSED");
  assert.match(row.spreadCheck!.reason, /costs 5% of this trade's risk/);
  assert.ok(row.rulesPassed.includes("spread_acceptable"));
  assert.equal(row.recommendedAction, "BUY");
  assert.match(row.reasonForTrade, /spread acceptable on your MT5 quote/);
});

test("V75_1S measured spreads on a 10-point stop: feed 0.6 passes, MT5 1.22 fails", () => {
  const mid = 3_210;
  const judge = (spread: number) => {
    const row = { symbol: "V75_1S", feedSpread: undefined, entry: mid, stopLoss: mid - 10 } as unknown as ScannerOpportunity;
    __resetMt5ProviderStore();
    const bridge = { bridgeConnectionId: ME.bridgeConnectionId, userId: ME.userId };
    const now = Date.now();
    recordMt5Tick("V75_1S", { bid: mid - 1, ask: mid - 1 + spread, brokerTimeMs: now - 2000, eaUtcMs: now - 2000 }, bridge);
    recordMt5Tick("V75_1S", { bid: mid - spread / 2, ask: mid + spread / 2, brokerTimeMs: now, eaUtcMs: now }, bridge);
    // Judge after recording: the tick is stamped with its own Date.now(), which can be a
    // millisecond past `now` and would read as a future (stale) quote.
    return judgeSpreadForViewer(row, ME, Date.now());
  };
  assert.equal(judge(0.6).status, "PASSED");
  const mt5 = judge(1.22);
  assert.equal(mt5.status, "FAILED");
  assert.ok(Math.abs(mt5.costR! - 0.122) < 1e-9);
});

/** The viewer's own EURUSD quote, judged on a card with this stop distance. */
function judgeEurusd(stopDistance: number, spread = 0.0001) {
  const mid = 1.1;
  const bridge = { bridgeConnectionId: ME.bridgeConnectionId, userId: ME.userId };
  const now = Date.now();
  recordMt5Tick("EURUSD", { bid: mid - spread / 2, ask: mid + spread / 2, brokerTimeMs: now - 2000, eaUtcMs: now - 2000 }, bridge);
  recordMt5Tick("EURUSD", { bid: mid - spread / 2, ask: mid + spread / 2, brokerTimeMs: now, eaUtcMs: now }, bridge);
  const row = { symbol: "EURUSD", feedSpread: undefined, entry: mid, stopLoss: mid - stopDistance } as unknown as ScannerOpportunity;
  return judgeSpreadForViewer(row, ME, Date.now()); // after recording; see the V75_1S test
}

test("the same EURUSD spread (1 pip, 0.9 bp of price) fails a 3-pip stop and passes a 20-pip stop", () => {
  // Judged against price (the old rule, limit 3 bp) both passed.
  const tight = judgeEurusd(0.0003);
  assert.equal(tight.status, "FAILED");
  assert.match(tight.reason, /costs 33% of this trade's risk/);
  __resetMt5ProviderStore();
  const wide = judgeEurusd(0.002);
  assert.equal(wide.status, "PASSED");
  assert.match(wide.reason, /costs 5% of this trade's risk/);
});

test("a card with no stop distance is not judged: the rule stays unchecked", () => {
  const check = judgeEurusd(0);
  assert.equal(check.status, "UNCHECKED");
  assert.match(check.reason, /no stop distance/);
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
