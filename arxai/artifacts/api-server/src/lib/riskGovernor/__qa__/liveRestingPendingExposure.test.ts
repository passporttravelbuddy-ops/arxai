// A LIVE pending order working at the broker is pending exposure for the
// Risk Governor past the 30-minute draft window (2026-12-02 partial review).
//
// Before: the LIVE in-flight loader counted a PLACE_LIVE_PENDING_ORDER only
// while its row was non-terminal AND (SENT_TO_MT5_* or under 30 minutes old).
// A broker-accepted pending order is LIVE_ACKNOWLEDGED (older rows
// LIVE_FILLED), so after 30 minutes a Buy Limit still resting at the broker
// dropped out of the open-trade limit and the duplicate / conflicting-order
// checks, although it can fill at any moment. DEMO counted PLACED_DEMO.
//
// Run: pnpm --filter @workspace/api-server run test:risk-governor-rules

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluatePreTradeRisk, resolveEffectiveLimits, type RiskContext, type TradeIntent } from "../preTrade.js";
import { restingLivePendingInFlight } from "../enforce.js";
import { selectWorkingPendingOrders } from "../../live/livePendingOrdersView.js";

const NOW = new Date("2026-12-02T12:00:00Z");
const FX = { contractSize: 100_000, quoteToAccountFx: 1, volumeStep: 0.01, minVolume: 0.01, maxVolume: 50, source: "FX_STANDARD_LOT" };
const HERE = dirname(fileURLToPath(import.meta.url));

function ctx(inFlight: RiskContext["inFlight"]): RiskContext {
  return {
    now: NOW,
    limits: resolveEffectiveLimits({ userSettings: {
      maxRiskPerTradePercent: 1, maxRiskPerTradeAmount: null, maxDailyLossPercent: 5, maxDailyLossAmount: null,
      maxOpenTrades: 1, maxPositionSize: null, blockAfterDailyLossHit: true, requireStopLoss: true,
    } }),
    account: { equity: 10_000, freeMargin: 9_000, leverage: 100, currency: "USD", source: "test" },
    instruments: { EURUSD: FX, GBPUSD: FX },
    quote: { bid: 1.1, ask: 1.1001, at: new Date(NOW.getTime() - 2_000), source: "test" },
    positions: [],
    inFlight,
    broker: { status: "CONNECTED", lastSeenAt: NOW, detail: "test" },
    daily: { realizedPnl: 0, floatingPnl: 0 },
  };
}

const intent = (over: Partial<TradeIntent> = {}): TradeIntent => ({
  userId: 1, venue: "LIVE", origin: "manual", action: "OPEN",
  symbol: "GBPUSD", side: "BUY", lots: 0.1, stopLoss: 1.0951, takeProfit: 1.11, ...over,
});

// A Buy Limit the broker accepted two hours ago: LIVE_ACKNOWLEDGED with its order ticket.
const placedAt = new Date(NOW.getTime() - 2 * 3600_000);
const row = (over: Record<string, unknown> = {}) => ({
  commandId: "cmd-limit-1", status: "LIVE_ACKNOWLEDGED", symbol: "EURUSD", side: "BUY", orderType: "BUY_LIMIT",
  requestedVolume: 0.2, stopLoss: 1.09, takeProfit: 1.12, brokerTicket: "880011", payload: { price: 1.095 },
  createdAt: placedAt, resultRecordedAt: placedAt, ...over,
});

test("a resting LIVE pending order counts as pending exposure, once", () => {
  const working = selectWorkingPendingOrders([row()], new Set(), NOW.getTime());
  const inFlight = restingLivePendingInFlight(working, new Set(), NOW);
  assert.deepEqual(inFlight.map((f) => [f.ref, f.symbol, f.side, f.lots, f.kind]),
    [["live_command:cmd-limit-1", "EURUSD", "BUY", 0.2, "pending"]]);
  assert.equal(inFlight[0]!.at.toISOString(), placedAt.toISOString());
  // Already counted from the command queue (inside the 30-minute window): not twice.
  assert.deepEqual(restingLivePendingInFlight(working, new Set(["live_command:cmd-limit-1"]), NOW), []);
});

test("the open-trade limit (rule 13) sees the resting order; without it the same intent passed", () => {
  const working = selectWorkingPendingOrders([row()], new Set(), NOW.getTime());
  const blocked = evaluatePreTradeRisk(intent(), ctx(restingLivePendingInFlight(working, new Set(), NOW)));
  assert.equal(blocked.decision, "BLOCK");
  assert.deepEqual(blocked.blockedBy, ["trading_discipline"]);
  const rule = blocked.rules.find((r) => r.rule === "trading_discipline")!;
  assert.equal(rule.measured?.["openTrades"], 1);
  assert.match(blocked.primaryReason ?? "", /1 trades are already open \(your limit is 1\)/);
  assert.equal(evaluatePreTradeRisk(intent(), ctx([])).decision, "ALLOW", "the old loader's view of the same book");
  // Closing stays open.
  assert.equal(evaluatePreTradeRisk(intent({ action: "CLOSE" }), ctx(restingLivePendingInFlight(working, new Set(), NOW))).decision, "ALLOW");
});

test("the resting order never blocks its own modify or cancel; an opposite new order conflicts", () => {
  const inFlight = restingLivePendingInFlight(selectWorkingPendingOrders([row()], new Set(), NOW.getTime()), new Set(), NOW);
  const own = { symbol: "EURUSD", lots: 0.2, intentRef: "live_command:control-1" } as const;
  const modify = evaluatePreTradeRisk(intent({ ...own, action: "MODIFY", entryPrice: 1.096, stopLoss: 1.092, takeProfit: 1.12, position: { entryPrice: 1.095, stopLoss: 1.09 } }), ctx(inFlight));
  assert.equal(modify.decision, "ALLOW", modify.primaryReason ?? "");
  assert.equal(evaluatePreTradeRisk(intent({ ...own, action: "CLOSE" }), ctx(inFlight)).decision, "ALLOW");
  const opposite = evaluatePreTradeRisk(intent({ symbol: "EURUSD", side: "SELL", stopLoss: 1.105, takeProfit: 1.09 }), ctx(inFlight));
  assert.ok(opposite.blockedBy.includes("duplicate_or_conflicting"));
});

test("filled, expired, cancelled and unticketed orders are not counted", () => {
  const nowMs = NOW.getTime();
  assert.equal(selectWorkingPendingOrders([row()], new Set(["880011"]), nowMs).length, 0, "filled: counted as a position instead");
  assert.equal(selectWorkingPendingOrders([row({ payload: { price: 1.095, expirationEpoch: nowMs / 1000 - 60 } })], new Set(), nowMs).length, 0, "expired at the broker");
  assert.equal(selectWorkingPendingOrders([row({ status: "LIVE_CANCELLED" })], new Set(), nowMs).length, 0, "cancelled");
  assert.equal(selectWorkingPendingOrders([row({ brokerTicket: null })], new Set(), nowMs).length, 0, "never accepted");
  assert.deepEqual(restingLivePendingInFlight([{ commandId: "z", symbol: "EURUSD", side: "BUY", volume: 0, placedAt: null }], new Set(), NOW), []);
});

test("the LIVE facts loader adds the working pending orders", () => {
  const src = readFileSync(join(HERE, "..", "enforce.ts"), "utf8");
  const live = src.slice(src.indexOf('if (intent.venue === "LIVE") {\n    const cmds'), src.indexOf("} else {\n    const cmds = await db.select().from(mt5DemoCommandsTable)"));
  assert.ok(live.length > 0, "LIVE in-flight block found");
  assert.match(live, /restingLivePendingInFlight\(\s*await listMyLivePendingOrders\(userId, now\.getTime\(\)\)/);
});
