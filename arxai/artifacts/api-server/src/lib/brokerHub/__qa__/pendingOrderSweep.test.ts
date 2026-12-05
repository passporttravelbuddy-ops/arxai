// A pending order cancelled in the terminal stops counting (2026-12-05).
//
// Before: the EA's complete pending-order list (POST /api/mt5/pending-snapshot)
// was acknowledged and thrown away, so an order deleted in MT5 stayed "working"
// in ARX — listed, and counted as pending exposure by the Risk Governor — until
// an ARX cancel retired it. Now the placing bridge's sweeps take it out, but
// only on the evidence the demo position absence check also requires.
//
// Run: node --import tsx --test src/lib/brokerHub/__qa__/pendingOrderSweep.test.ts

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  PENDING_ABSENCE_POLICY,
  __resetPendingOrderSweeps,
  canonicalOrderTicket,
  pendingOrderGoneAtBroker,
  pendingSweepFromBody,
  recordPendingOrderSweep,
  terminalSweepIsReliable,
} from "../pendingOrderSweep.js";
import { selectWorkingPendingOrders } from "../../live/livePendingOrdersView.js";
import { restingLivePendingInFlight } from "../../riskGovernor/enforce.js";

const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
const S = 5_000; // EA cycle
const BRIDGE = 41;
const HERE = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(join(HERE, rel), "utf8");

beforeEach(() => __resetPendingOrderSweeps());

/** n reliable sweeps every 5 s from `from`, listing `tickets`. Returns the last sweep time. */
function sweeps(n: number, tickets: string[], from: number, reliable = true): number {
  let at = from;
  for (let i = 0; i < n; i++) { at = from + i * S; recordPendingOrderSweep(BRIDGE, tickets, { reliable, atMs: at }); }
  return at;
}

test("an order listed, then left out by enough reliable sweeps for long enough, is gone", () => {
  sweeps(2, ["880011", "880012"], T0);
  const firstAbsent = T0 + 2 * S;
  const last = sweeps(PENDING_ABSENCE_POLICY.requiredReliableAbsences, ["880012"], firstAbsent);
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", last), false, "three absences, but not yet two minutes");
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", firstAbsent + PENDING_ABSENCE_POLICY.minimumAbsentAgeMs), true);
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880012", firstAbsent + 10 * 60_000), false, "still listed");
});

test("a gone order stays gone, however long the sweeps keep leaving it out", () => {
  sweeps(1, ["880011"], T0);
  sweeps(3, [], T0 + S);
  recordPendingOrderSweep(BRIDGE, [], { reliable: true, atMs: T0 + 8 * 24 * 3600_000 });
  recordPendingOrderSweep(BRIDGE, [], { reliable: false, atMs: T0 + 9 * 24 * 3600_000 });
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", T0 + 9 * 24 * 3600_000), true);
});

test("two absences are not enough, however old", () => {
  sweeps(1, ["880011"], T0);
  sweeps(PENDING_ABSENCE_POLICY.requiredReliableAbsences - 1, [], T0 + S);
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", T0 + 60 * 60_000), false);
});

test("an order this process never saw listed is never judged gone", () => {
  sweeps(40, [], T0); // e.g. after a restart, or a ticket spelled differently by the EA
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", T0 + 60 * 60_000), false);
});

test("sweeps from a disconnected terminal never count an absence", () => {
  sweeps(1, ["880011"], T0);
  sweeps(40, [], T0 + S, /* reliable */ false);
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", T0 + 60 * 60_000), false);
});

test("a ticket listed again counts again, and its absences start over", () => {
  sweeps(1, ["880011"], T0);
  sweeps(3, [], T0 + S);
  sweeps(1, ["880011"], T0 + 4 * S);
  sweeps(2, [], T0 + 5 * S);
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", T0 + 60 * 60_000), false);
});

test("another bridge's sweeps say nothing about this bridge's orders; no bridge means no judgment", () => {
  sweeps(1, ["880011"], T0);
  recordPendingOrderSweep(99, [], { reliable: true, atMs: T0 + S });
  assert.equal(pendingOrderGoneAtBroker(99, "880011", T0 + 60 * 60_000), false);
  assert.equal(pendingOrderGoneAtBroker(null, "880011", T0 + 60 * 60_000), false);
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", T0 + 60 * 60_000), false);
});

test("an out-of-order (older) sweep is ignored", () => {
  sweeps(1, ["880011"], T0 + 10 * S);
  for (let i = 0; i < 5; i++) recordPendingOrderSweep(BRIDGE, [], { reliable: true, atMs: T0 + i });
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, "880011", T0 + 60 * 60_000), false);
});

test("ticket spellings: numbers and strings agree; junk is not a ticket", () => {
  assert.equal(canonicalOrderTicket(880011), "880011");
  assert.equal(canonicalOrderTicket(" 0880011 "), "880011");
  for (const bad of [null, undefined, "", "0", "abc", "88.1", -5, 1.5, {}]) assert.equal(canonicalOrderTicket(bad), null, String(bad));
  recordPendingOrderSweep(BRIDGE, ["880011"], { reliable: true, atMs: T0 });
  sweeps(3, [], T0 + S);
  assert.equal(pendingOrderGoneAtBroker(BRIDGE, 880011, T0 + S + PENDING_ABSENCE_POLICY.minimumAbsentAgeMs), true);
});

test("an EA body is recorded only when complete: count matches and every ticket reads", () => {
  assert.deepEqual(pendingSweepFromBody({ pending: [{ ticket: 1 }, { ticket: "2" }], count: 2 }), { complete: true, tickets: ["1", "2"], received: 2 });
  assert.deepEqual(pendingSweepFromBody({ pending: [], count: 0 }), { complete: true, tickets: [], received: 0 }, "flat book is a complete sweep");
  assert.equal(pendingSweepFromBody({ pending: [{ ticket: 1 }], count: 2 }).complete, false, "an entry was dropped");
  assert.equal(pendingSweepFromBody({ pending: [{ ticket: 1 }] }).complete, false, "no count");
  assert.equal(pendingSweepFromBody({ pending: [{ ticket: 0 }], count: 1 }).complete, false, "unreadable ticket");
  assert.equal(pendingSweepFromBody({ count: 0 }).complete, false, "no list");
  assert.equal(pendingSweepFromBody(null).complete, false);
});

test("a sweep is reliable only from a connected terminal on a known account with a fresh heartbeat", () => {
  const now = T0;
  const ok = { capabilities: { eaInputs: { terminalConnected: true } }, accountNumber: "5012345", lastHeartbeat: new Date(now - 3_000) };
  assert.equal(terminalSweepIsReliable(ok, now), true);
  assert.equal(terminalSweepIsReliable({ ...ok, capabilities: { eaInputs: { terminalConnected: false } } }, now), false);
  assert.equal(terminalSweepIsReliable({ ...ok, capabilities: null }, now), false);
  assert.equal(terminalSweepIsReliable({ ...ok, accountNumber: " " }, now), false);
  assert.equal(terminalSweepIsReliable({ ...ok, lastHeartbeat: new Date(now - 10 * 60_000) }, now), false);
  assert.equal(terminalSweepIsReliable({ ...ok, lastHeartbeat: null }, now), false);
});

test("the live pending list and the Risk Governor drop an order gone at the broker, and only that one", () => {
  const placedAt = new Date(T0 - 2 * 3600_000);
  const row = (commandId: string, ticket: string, bridgeConnectionId: number | null = BRIDGE) => ({
    commandId, status: "LIVE_ACKNOWLEDGED", symbol: "EURUSD", side: "BUY", orderType: "BUY_LIMIT",
    requestedVolume: 0.2, stopLoss: 1.09, takeProfit: 1.12, brokerTicket: ticket, payload: { price: 1.095 },
    createdAt: placedAt, resultRecordedAt: placedAt, bridgeConnectionId,
  });
  const rows = [row("gone", "880011"), row("kept", "880012"), row("nobridge", "880013", null)];
  sweeps(1, ["880011", "880012", "880013"], T0);
  const firstAbsent = T0 + S;
  sweeps(3, ["880012"], firstAbsent);
  const now = firstAbsent + PENDING_ABSENCE_POLICY.minimumAbsentAgeMs;
  const gone = (id: number | null | undefined, t: string) => pendingOrderGoneAtBroker(id, t, now);
  const working = selectWorkingPendingOrders(rows, new Set(), now, { goneAtBroker: gone });
  assert.deepEqual(working.map((w) => w.commandId), ["kept", "nobridge"]);
  assert.deepEqual(restingLivePendingInFlight(working, new Set(), new Date(now)).map((f) => f.ref),
    ["live_command:kept", "live_command:nobridge"]);
  // Without the sweep evidence (the old behaviour), all three count.
  assert.equal(selectWorkingPendingOrders(rows, new Set(), now).length, 3);
});

test("wiring: the risk count, both lists and both EA routes use the sweep evidence", () => {
  assert.match(src("../../riskGovernor/enforce.ts"), /c\.status === "PLACED_DEMO" && \(demoPendingExpired\(p, now\.getTime\(\)\)\s*\|\| pendingOrderGoneAtBroker\(c\.bridgeConnectionId, c\.brokerTicket, now\.getTime\(\)\)\)\) continue;/);
  assert.match(src("../../mt5/demoCommandQueue.ts"), /!pendingOrderGoneAtBroker\(r\.bridgeConnectionId, r\.brokerTicket, now\)/);
  assert.match(src("../../live/livePendingOrders.ts"), /goneAtBroker: \(bridgeConnectionId, ticket\) => pendingOrderGoneAtBroker\(bridgeConnectionId, ticket, nowMs\)/);
  const live = src("../../../routes/mt5Live.ts");
  const liveRoute = live.slice(live.indexOf('router.post("/mt5/pending-snapshot"'));
  assert.match(liveRoute, /requireLiveBridge\(req, res\)[\s\S]*recordPendingOrderSweep\(conn\.id, sweep\.tickets, \{ reliable: terminalSweepIsReliable\(conn\) \}\)/);
  const demo = src("../../../routes/mt5DemoBridge.ts");
  const demoRoute = demo.slice(demo.indexOf('router.post("/mt5/demo-pending-snapshot"'));
  assert.match(demoRoute, /if \(!isExplicitDemo\(conn\)\)[\s\S]*BRIDGE_NOT_DEMO_ACCOUNT[\s\S]*recordPendingOrderSweep\(conn\.id, sweep\.tickets, \{ reliable: terminalSweepIsReliable\(conn\) \}\)/);
});
