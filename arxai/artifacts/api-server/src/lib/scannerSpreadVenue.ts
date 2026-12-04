// Scanner spread rule, judged on the viewer's own MT5 venue (accuracy audit
// 2026-11-25).
//
// The scan reads a shared feed: Deriv's public tick feed, or whichever MT5
// bridge pushed last. Its spread is not what this viewer pays. Measured on
// 32,933 EA v1.35 MT5 demo ticks against the feed the scanner used:
//
//   V75     feed 8        MT5 15.78   (about 2x)
//   V75_1S  feed 0.6      MT5 1.22    (about 2x)
//   EURUSD  feed 0.00009  MT5 0.0001
//
// The rule judges the spread against the card's own stop distance: the round
// trip may cost at most 10% of the trade's risk (aiBrain SPREAD_MAX_COST_R,
// the @workspace/risk cost gate). It used to judge spread against price
// (limit 3 bp), which passed EURUSD even where the spread eats a third of a
// short stop (cost floor, 2026-11-30).
//
// So the shared snapshot leaves "spread_acceptable" unchecked (aiBrain
// spreadIsExecutionVenue: false), and this per-request step judges it on the
// viewer's own quote: their bridge partition, written for their user id, a
// producer-observed tick, still streaming. Another user's quote is never read
// for the verdict. With no such quote the rule stays unchecked, with a reason.
// A shared non-MT5 feed's spread may keep the rule FAILED (it already fails on
// a spread narrower than the measured venues), but can never pass it.
//
// Rows are copied, never mutated: the snapshot is shared by every viewer.
// Downgrade-only: a failed verdict can only lower the action and badge.

import { resolveArxMarket } from "@workspace/domain/market";
import { SPREAD_MAX_COST_R, SPREAD_PENDING_VENUE_TEXT, costRText, spreadCostPasses, spreadCostR } from "./aiBrain.js";
import { readMt5Quote, type Mt5QuoteRead } from "./data/providers/mt5Provider.js";
import { MT5_FEED_FRESH_MS } from "./data/freshness.js";
import { currentFeedScope } from "./data/feedScope.js";
import type { ScannerOpportunity, ScannerSpreadCheck, StatusBadge } from "./marketScanner.js";

const RULE = "spread_acceptable";

export interface SpreadViewer {
  userId: number | null;
  bridgeConnectionId: number | null;
}

/** The bound reader of this request, or no viewer outside a feed scope. */
export async function currentSpreadViewer(): Promise<SpreadViewer> {
  const scope = currentFeedScope();
  if (!scope || scope.userId == null) return { userId: null, bridgeConnectionId: null };
  return { userId: scope.userId, bridgeConnectionId: await scope.bridgeConnectionId() };
}

function quoteKeys(symbol: string): string[] {
  const market = resolveArxMarket(symbol);
  return [...new Set([symbol, ...(market ? [market.canonicalSymbol, ...(market.mt5Aliases ?? [])] : [])])];
}

/** The viewer's own live MT5 quote for this market, or why there is none. */
export function viewerMt5Quote(symbol: string, viewer: SpreadViewer, now: number):
  { read: Mt5QuoteRead } | { missing: string } {
  if (viewer.userId == null) return { missing: "no signed-in trader, so there is no MT5 quote of yours to check" };
  if (viewer.bridgeConnectionId == null) return { missing: "you have no connected MT5 bridge" };
  let best: Mt5QuoteRead | null = null;
  let sawStale = false;
  for (const key of quoteKeys(symbol)) {
    const read = readMt5Quote(key, { bridgeConnectionId: viewer.bridgeConnectionId, now });
    // Their partition, written for them, from a bound producer tick.
    if (!read || read.userId !== viewer.userId || read.bridgeConnectionId !== viewer.bridgeConnectionId || !read.tick) continue;
    if (!read.tickTimeObserved || now - read.receivedAtMs > MT5_FEED_FRESH_MS || read.receivedAtMs > now) { sawStale = true; continue; }
    if (!best || read.receivedAtMs > best.receivedAtMs) best = read;
  }
  if (best) return { read: best };
  return { missing: sawStale
    ? "your MT5 quote for this market is not streaming live"
    : "your MT5 bridge is not streaming a quote for this market" };
}

function priceText(n: number): string {
  return n.toLocaleString("en-US", { maximumSignificantDigits: 6 });
}

/** Judge the rule for one row and this viewer. */
export function judgeSpreadForViewer(row: ScannerOpportunity, viewer: SpreadViewer, now = Date.now()): ScannerSpreadCheck {
  const limitText = costRText(SPREAD_MAX_COST_R);
  const base = { limit: SPREAD_MAX_COST_R, spread: null, mid: null, costR: null, stopDistance: null, observedAt: null } as const;
  const stopDistance = Math.abs(row.entry - row.stopLoss);
  if (!(Number.isFinite(stopDistance) && stopDistance > 0)) {
    return { ...base, status: "UNCHECKED", venue: null, reason: "not checked: this card has no stop distance to judge the spread against" };
  }
  const own = viewerMt5Quote(row.symbol, viewer, now);
  if ("read" in own) {
    const { bid, ask } = own.read.quote;
    if (bid != null && ask != null && Number.isFinite(bid) && Number.isFinite(ask) && bid > 0 && ask > bid) {
      const spread = ask - bid;
      const mid = (bid + ask) / 2;
      const costR = spreadCostR(spread, row.entry, row.stopLoss)!;
      const passed = spreadCostPasses(costR);
      const measured = `spread ${priceText(spread)} against a stop ${priceText(stopDistance)} away`;
      return {
        ...base, status: passed ? "PASSED" : "FAILED", venue: "YOUR_MT5", spread, mid, costR, stopDistance,
        observedAt: own.read.quote.timestamp,
        reason: passed
          ? `the spread on your MT5 quote costs ${costRText(costR)} of this trade's risk (${measured}; limit ${limitText})`
          : `the spread on your MT5 quote costs ${costRText(costR)} of this trade's risk, too much for this stop (${measured}; limit ${limitText})`,
      };
    }
    return { ...base, status: "UNCHECKED", venue: null, reason: "your MT5 quote shows no bid/ask spread" };
  }
  // A shared non-MT5 feed may only keep the rule failed: never pass, and never
  // read a bridge's quote (it may be another trader's).
  const feed = row.feedSpread;
  if (feed && !(feed.provider ?? "").startsWith("mt5") && Number.isFinite(feed.spread) && feed.spread > 0 &&
      Number.isFinite(feed.mid) && feed.mid > 0) {
    const costR = spreadCostR(feed.spread, row.entry, row.stopLoss)!;
    if (!spreadCostPasses(costR)) {
      return {
        ...base, status: "FAILED", venue: "DATA_FEED", spread: feed.spread, mid: feed.mid, costR, stopDistance,
        reason: `the market-data feed's own spread already costs ${costRText(costR)} of this trade's risk (limit ${limitText}); ${own.missing}, so your MT5 spread was not checked`,
      };
    }
  }
  return { ...base, status: "UNCHECKED", venue: null, reason: `not checked: ${own.missing}` };
}

type Action = ScannerOpportunity["recommendedAction"];
const RANK: Record<string, number> = { REJECT: 0, WAIT: 1, BUY: 2, SELL: 2 };

/** aiBrain's action rule for a failure count, never above the row's action. */
function actionAfterFailure(row: ScannerOpportunity, failed: number): Action {
  const directional = row.bias === "bullish" || row.bias === "bearish";
  let next: Action = "WAIT";
  if (row.bias === "choppy" || failed >= 3) next = "REJECT";
  else if (failed === 0 && directional) next = row.bias === "bullish" ? "BUY" : "SELL";
  return (RANK[next] ?? 0) < (RANK[row.recommendedAction] ?? 0) ? next : row.recommendedAction;
}

function badgeAfterFailure(row: ScannerOpportunity, action: Action): StatusBadge {
  if (action === "REJECT" || row.opportunity?.label === "REJECT") {
    return row.bias === "choppy" ? "CHOPPY_MARKET" : "SPREAD_TOO_HIGH";
  }
  if (row.confidenceScore < 50) return "LOW_CONFIDENCE";
  if (action === "WAIT") return "WAIT_FOR_CONFIRMATION";
  return row.statusBadge;
}

function withReasonForTrade(text: string, check: ScannerSpreadCheck): string {
  const verdict = check.status === "PASSED" ? "spread acceptable on your MT5 quote"
    : check.status === "FAILED" ? (check.venue === "YOUR_MT5" ? "spread too wide on your MT5 quote" : "spread too wide on the data feed")
    : `spread ${check.reason}`;
  return text.includes(SPREAD_PENDING_VENUE_TEXT) ? text.replace(SPREAD_PENDING_VENUE_TEXT, verdict)
    : text.includes("spread not observed") && check.status !== "UNCHECKED" ? text.replace("spread not observed", verdict)
    : text;
}

function withAvoidReason(text: string, reason: string): string {
  if (!text) return `Not passing: ${reason}.`;
  return /\.$/.test(text) ? `${text.slice(0, -1)}; ${reason}.` : `${text}; ${reason}`;
}

/** Apply this viewer's spread verdict to rows whose scan left the rule unchecked. */
export function applyViewerSpreadChecks(rows: ScannerOpportunity[], viewer: SpreadViewer, now = Date.now()): ScannerOpportunity[] {
  return rows.map((row) => {
    if (!(row.rulesUnchecked ?? []).includes(RULE)) return row;
    const check = judgeSpreadForViewer(row, viewer, now);
    const next: ScannerOpportunity = { ...row, spreadCheck: check, reasonForTrade: withReasonForTrade(row.reasonForTrade, check) };
    if (check.status === "UNCHECKED") return next;
    next.rulesUnchecked = (row.rulesUnchecked ?? []).filter((r) => r !== RULE);
    if (check.status === "PASSED") {
      next.rulesPassed = [...row.rulesPassed, RULE];
      return next;
    }
    next.rulesFailed = [...row.rulesFailed, RULE];
    next.recommendedAction = actionAfterFailure(row, next.rulesFailed.length);
    next.statusBadge = badgeAfterFailure(row, next.recommendedAction);
    next.reasonToAvoid = withAvoidReason(row.reasonToAvoid, check.reason);
    return next;
  });
}
