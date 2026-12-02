// Roadmap B4: realised P&L of a broker-side close comes from the broker's deal
// receipts, and the owner's verifier says plainly what was and was not recorded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { summarizeBrokerCloseDeals, type DealReceipt } from "../brokerCloseRealisedPnl.js";
import { slCloseChecks, parseVerifyArgs, type ClosedPositionFacts } from "../../../scripts/verifyBrokerSlClose.js";

const deal = (over: Partial<DealReceipt> = {}): DealReceipt => ({
  dealTicket: "9001", positionTicket: "555", symbol: "EURUSD", side: "SELL", volume: 0.02, price: 1.0790,
  profit: -6.2, commission: -0.14, swap: 0, closedAtEpochMs: 1_764_670_000_000, ...over,
});

test("no receipt is unknown, never zero", () => {
  const r = summarizeBrokerCloseDeals([]);
  assert.equal(r.status, "unknown");
  assert.ok(!("net" in r));
});

test("net = profit + commission + swap over distinct deals; a replayed identical receipt counts once", () => {
  const entry = deal({ dealTicket: "9000", side: "BUY", price: 1.08, profit: 0, commission: -0.14, closedAtEpochMs: 1_764_660_000_000 });
  const r = summarizeBrokerCloseDeals([entry, deal(), deal()]);
  assert.equal(r.status, "measured");
  if (r.status !== "measured") return;
  assert.equal(r.deals, 2);
  assert.equal(r.grossProfit, -6.2);
  assert.equal(r.commission, -0.28);
  assert.equal(r.net, -6.48);
  assert.equal(r.lastDealPrice, 1.079, "the exit is the latest deal");
  assert.deepEqual(r.missingCosts, []);
});

test("the same deal reported with different figures is contradictory, not averaged", () => {
  const r = summarizeBrokerCloseDeals([deal(), deal({ profit: -9.9 })]);
  assert.equal(r.status, "contradictory");
});

test("a deal with no commission or swap still measures, and says which costs were not reported", () => {
  const r = summarizeBrokerCloseDeals([deal({ commission: null, swap: undefined })]);
  assert.equal(r.status, "measured");
  if (r.status !== "measured") return;
  assert.equal(r.net, -6.2);
  assert.deepEqual(r.missingCosts, ["9001: commission", "9001: swap"]);
});

const closed: ClosedPositionFacts = {
  symbol: "EURUSD", side: "BUY", stopLoss: 1.0792, closedAt: "2026-12-02T10:00:00.000Z",
  reconcileState: "RECONCILED_BROKER_ABSENT", reconcileReason: "absent from 3 reliable snapshots",
};

test("verifier: a reconciled broker-side close with measured P&L passes and reports the exit against the stop", () => {
  const checks = slCloseChecks(closed, summarizeBrokerCloseDeals([deal()]));
  assert.ok(checks.every((c) => c.ok), JSON.stringify(checks));
  assert.match(checks.find((c) => c.id === "exit_vs_stop")!.detail, /difference -0\.0002/);
});

test("verifier fails: still open, closed by an ARX command, or no broker P&L", () => {
  const fail = (pos: ClosedPositionFacts | null, deals: DealReceipt[]) => slCloseChecks(pos, summarizeBrokerCloseDeals(deals)).filter((c) => !c.ok).map((c) => c.id);
  assert.deepEqual(fail({ ...closed, closedAt: null, reconcileState: null }, [deal()]), ["reconciled_broker_close"]);
  assert.deepEqual(fail({ ...closed, reconcileState: null }, [deal()]), ["reconciled_broker_close"]);
  assert.deepEqual(fail(closed, []), ["realised_pnl_from_broker"]);
  assert.deepEqual(fail(null, [deal()]), ["position_found"]);
});

test("verifier arguments: an explicit user and a numeric ticket", () => {
  assert.equal(typeof parseVerifyArgs(["--ticket", "555"]), "string");
  assert.equal(typeof parseVerifyArgs(["--user-id", "7", "--ticket", "55x"]), "string");
  assert.deepEqual(parseVerifyArgs(["--user-id", "7", "--ticket", "555", "--json", "o.json"]), { userId: 7, ticket: "555", json: "o.json" });
});
