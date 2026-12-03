// A governed DEMO order from fill to close, through the routes the shipped EAs
// call (POST /mt5/demo-command-result and POST /mt5/sync-positions), on a real
// database. Regression: no shipped EA calls /mt5/sync-positions-per-user, the
// only route that tracked a trader's own demo positions, so a filled demo
// order never became an open position: the Risk Governor counted none and the
// Position Guardian had nothing to check. Nothing here reaches a broker.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import express from "express";
import { asc, eq, inArray } from "drizzle-orm";
import {
  db, livePositionsTable, mt5ConnectionTable, mt5DemoCommandsTable, mt5StateTable, positionEventsTable,
  sharedMasterAccountsTable, userRiskEventsTable, usersTable,
} from "@workspace/db";
import demoBridgeRouter from "../mt5DemoBridge.js";
import mt5Router from "../mt5.js";
import { hashBridgeToken } from "../meMt5Connections.js";
import { countOpenPositions } from "../../lib/positions/openPositions.js";
import { applyOwnPositionSnapshot } from "../../lib/mt5/executionReconciler.js";
import { DEMO_ABSENCE_POLICY, ingestOwnDemoSnapshot, resetDemoAbsenceForTests } from "../../lib/mt5/ownDemoSnapshot.js";
import { loadGuardianFacts, reconcilePosition } from "../../lib/positionGuardian/reconcile.js";

const EMAIL = "qa+demo-tracking@arx.test";
const TICKET = 880001;
const token = randomBytes(16).toString("hex");
let userId = 0;
let bridgeId = 0;
let server: Server;
let base = "";

async function clean(): Promise<void> {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, EMAIL))).map((u) => u.id);
  if (!ids.length) return;
  const conns = (await db.select({ id: mt5ConnectionTable.id }).from(mt5ConnectionTable).where(inArray(mt5ConnectionTable.userId, ids))).map((c) => c.id);
  if (conns.length) await db.delete(sharedMasterAccountsTable).where(inArray(sharedMasterAccountsTable.connectionId, conns));
  for (const t of [userRiskEventsTable, livePositionsTable, mt5DemoCommandsTable, mt5StateTable, mt5ConnectionTable]) {
    await db.delete(t).where(inArray(t.userId, ids));
  }
  await db.delete(usersTable).where(inArray(usersTable.id, ids));
}

async function post(path: string, body: unknown) {
  const r = await fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json", "X-MT5-Bridge-Token": token }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}
/** Exactly the body EA v1.35 sends: a missing stop or target is 0. */
const eaPosition = (over: Record<string, unknown> = {}) =>
  ({ ticket: TICKET, symbol: "EURUSD", side: "BUY", lot: 0.1, entry: 1.1, sl: 1.09, tp: 1.12, profit: -3.5, ...over });
const sync = async (positions: unknown[]) => {
  const r = await post("/mt5/sync-positions", { positions, timestamp: new Date().toISOString() });
  assert.equal(r.status, 200, JSON.stringify(r.body));
};
const rows = () => db.select().from(livePositionsTable).where(eq(livePositionsTable.userId, userId)).orderBy(asc(livePositionsTable.id));
const conn = async () => (await db.select().from(mt5ConnectionTable).where(eq(mt5ConnectionTable.id, bridgeId)))[0]!;
const openCount = () => countOpenPositions({ userId, venue: "DEMO", basis: "UNCLOSED" });

async function seedEntry(over: Record<string, unknown> = {}) {
  await db.insert(mt5DemoCommandsTable).values({
    commandId: `qa_${randomBytes(5).toString("hex")}`, userId, bridgeConnectionId: bridgeId, accountLogin: "5001",
    commandType: "PLACE_MARKET_ORDER", payload: { symbol: "EURUSD", side: "BUY", lotSize: 0.1, stopLoss: 1.09, takeProfit: 1.12 },
    status: "FILLED_DEMO", safetyGateSnapshot: {}, brokerTicket: String(TICKET), fillPrice: 1.1, fillVolume: 0.1,
    filledAt: new Date(Date.now() - 10 * 60_000), ...over,
  } as typeof mt5DemoCommandsTable.$inferInsert);
}

before(async () => {
  await clean();
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: "QA", role: "USER", isSystemUser: true }).returning({ id: usersTable.id });
  userId = u!.id;
  const [c] = await db.insert(mt5ConnectionTable).values({
    userId, connectionName: "QA demo", status: "connected", mode: "DEMO", accountType: "demo", lastHeartbeat: new Date(),
    accountNumber: "5001", brokerName: "QA Broker", apiKeyHash: hashBridgeToken(token), capabilities: { eaInputs: { terminalConnected: true } },
  }).returning({ id: mt5ConnectionTable.id });
  bridgeId = c!.id;
  const app = express();
  app.use(express.json());
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  app.use((req, _res, next) => { (req as unknown as { log: unknown }).log = log; next(); });
  app.use(demoBridgeRouter);
  app.use(mt5Router);
  server = createServer(app).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  resetDemoAbsenceForTests();
  for (const t of [userRiskEventsTable, livePositionsTable, mt5DemoCommandsTable]) await db.delete(t).where(eq(t.userId, userId));
  await db.delete(sharedMasterAccountsTable).where(eq(sharedMasterAccountsTable.connectionId, bridgeId));
  await db.update(mt5ConnectionTable).set({
    accountType: "demo", lastHeartbeat: new Date(), accountNumber: "5001", capabilities: { eaInputs: { terminalConnected: true } },
  }).where(eq(mt5ConnectionTable.id, bridgeId));
});
after(async () => { server?.close(); await clean(); });

test("a filled demo order becomes a counted open position from the EA's own snapshot", async () => {
  await seedEntry({ commandId: "qa_dm_sent", status: "SENT_TO_MT5_DEMO", brokerTicket: null, fillPrice: null, fillVolume: null,
    filledAt: null, sentAt: new Date() });
  const r = await post("/mt5/demo-command-result", { commandId: "qa_dm_sent", status: "FILLED_DEMO",
    brokerOrderId: String(TICKET), brokerTicket: String(TICKET), filledPrice: 1.1, filledVolume: 0.1 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  await sync([eaPosition()]);
  const [p] = await rows();
  assert.deepEqual([p!.status, p!.direction, p!.lotSize, p!.stopLoss, p!.unrealizedProfitLoss], ["OPEN", "BUY", 0.1, 1.09, -3.5]);
  assert.equal(await openCount(), 1);
});

test("the EA's 0 for a missing stop is no stop, never a tighter one", async () => {
  await seedEntry({ payload: { symbol: "EURUSD", side: "SELL", lotSize: 0.1, stopLoss: 1.12, takeProfit: 1.05 } });
  await sync([eaPosition({ side: "SELL", sl: 0, tp: 0 })]);
  const [p] = await rows();
  assert.deepEqual([p!.stopLoss, p!.takeProfit], [null, null]);
  const run = await reconcilePosition("DEMO", userId, String(TICKET), { trigger: "snapshot", submit: async () => ({ ok: true, commandId: "x", reason: null }) });
  assert.deepEqual(run!.assessment.findings, ["STOP_MISSING"]);
  assert.equal(run!.assessment.restoreStopTo, 1.12);
});

test("a stop the snapshot only rounds is not a widened stop", async () => {
  await seedEntry({ payload: { symbol: "Volatility 75 Index", side: "BUY", lotSize: 0.1, stopLoss: 312345.678, takeProfit: 320000 } });
  await sync([eaPosition({ symbol: "Volatility 75 Index", entry: 315000, sl: 312345.678, tp: 320000 })]);
  const facts = await loadGuardianFacts("DEMO", userId, String(TICKET));
  assert.equal(facts!.broker.stopLoss, 312345.678);
});

test("a live account, a foreign account or an unknown ticket is never tracked as demo", async () => {
  await seedEntry();
  await db.update(mt5ConnectionTable).set({ accountType: "live" }).where(eq(mt5ConnectionTable.id, bridgeId));
  await sync([eaPosition()]);
  assert.equal((await rows()).length, 0);
  await db.update(mt5ConnectionTable).set({ accountType: "demo", accountNumber: "9999" }).where(eq(mt5ConnectionTable.id, bridgeId));
  await sync([eaPosition()]); // the terminal switched to another account
  assert.equal((await rows()).length, 0);
  await db.update(mt5ConnectionTable).set({ accountNumber: "5001" }).where(eq(mt5ConnectionTable.id, bridgeId));
  await sync([eaPosition({ ticket: 990001 }), eaPosition({ side: "SELL" })]);
  assert.equal((await rows()).length, 0, "another ticket, or the same ticket on the other side, is not this order");
});

test("another trader's order on a shared master is never recorded as the owner's", async () => {
  await db.insert(sharedMasterAccountsTable).values({ connectionId: bridgeId, accountType: "demo", status: "active" });
  await seedEntry({ userId: userId + 1_000_000, routedViaMaster: true });
  await sync([eaPosition()]);
  assert.equal((await rows()).length, 0);
  await db.delete(mt5DemoCommandsTable).where(eq(mt5DemoCommandsTable.userId, userId + 1_000_000));
});

test("a triggered pending order is recorded as a fill; a partial close shrinks the row", async () => {
  await seedEntry({ commandType: "PLACE_PENDING_ORDER", status: "PLACED_DEMO", fillPrice: null, fillVolume: null, filledAt: null });
  await sync([eaPosition()]);
  const [c] = await db.select().from(mt5DemoCommandsTable).where(eq(mt5DemoCommandsTable.userId, userId));
  assert.deepEqual([c!.status, c!.fillPrice], ["FILLED_DEMO", 1.1]);
  await sync([eaPosition({ lot: 0.04 })]);
  assert.equal((await rows())[0]!.lotSize, 0.04);
});

const ago = (ms: number) => new Date(Date.now() + ms);
async function absent(from: number, n: number, stepMs: number) {
  const c = await conn();
  for (let i = 0; i < n; i++) {
    const now = ago(from + i * stepMs);
    await ingestOwnDemoSnapshot({ ...c, lastHeartbeat: now }, [], now);
  }
}

test("a position the broker stops listing is closed only on repeated evidence, with no invented P/L", async () => {
  await seedEntry();
  await sync([eaPosition()]);
  await absent(0, DEMO_ABSENCE_POLICY.requiredReliableAbsences + 5, 1000); // many, but too quick
  assert.equal((await rows())[0]!.status, "OPEN");
  await absent(DEMO_ABSENCE_POLICY.minimumAbsentAgeMs + 1000, 1, 0);
  const [p] = await rows();
  assert.deepEqual([p!.status, p!.realizedProfitLoss, p!.unrealizedProfitLoss], ["CLOSED", null, null]);
  assert.ok(p!.closedAt);
  assert.equal(await openCount(), 0);
});

test("one absence, a disconnected terminal, a stale heartbeat or another account proves nothing", async () => {
  await seedEntry();
  await sync([eaPosition()]);
  const late = DEMO_ABSENCE_POLICY.minimumAbsentAgeMs * 3;
  const c = await conn();
  for (const over of [
    { capabilities: { eaInputs: { terminalConnected: false } } }, { capabilities: {} },
    { lastHeartbeat: ago(-10 * 60_000) }, { accountNumber: "9999" }, { accountNumber: null },
  ]) {
    for (const ms of [0, 1000, 2000, 3000, late]) {
      const now = ago(ms);
      await ingestOwnDemoSnapshot({ ...c, lastHeartbeat: now, ...over }, [], now);
    }
    assert.equal((await rows())[0]!.status, "OPEN", JSON.stringify(over));
  }
  await absent(late, 1, 0);
  assert.equal((await rows())[0]!.status, "OPEN");
});

test("a sighting resets the evidence, and a closed row that reappears is open again", async () => {
  await seedEntry();
  await sync([eaPosition()]);
  await absent(0, 2, 1000);
  await ingestOwnDemoSnapshot(await conn(), [eaPosition() as never], new Date());
  await absent(DEMO_ABSENCE_POLICY.minimumAbsentAgeMs + 1000, 1, 0);
  assert.equal((await rows())[0]!.status, "OPEN");
  resetDemoAbsenceForTests();
  await absent(0, 3, 1000);
  await absent(DEMO_ABSENCE_POLICY.minimumAbsentAgeMs + 1000, 1, 0);
  assert.equal((await rows())[0]!.status, "CLOSED");
  await sync([eaPosition()]);
  const [p] = await rows();
  assert.deepEqual([p!.status, p!.closedAt], ["OPEN", null]);
  const events = await db.select().from(positionEventsTable).where(eq(positionEventsTable.livePositionId, p!.id)).orderBy(asc(positionEventsTable.id));
  assert.deepEqual(events.map((e) => e.eventType), ["BROKER_ABSENT", "REAPPEARED"]);
});

test("a filled ARX close ends the row on the first snapshot that no longer lists it, and a late one never reopens it", async () => {
  await seedEntry();
  await sync([eaPosition()]);
  await seedEntry({ commandType: "CLOSE_POSITION", payload: { ticket: String(TICKET), symbol: "EURUSD", lotSize: 0.1 },
    fillVolume: 0.1, filledAt: new Date(Date.now() - 1000) });
  await sync([]);
  assert.equal((await rows())[0]!.status, "CLOSED");
  await sync([eaPosition()]);
  assert.equal((await rows())[0]!.status, "CLOSED");
});

test("a row ARX did not open through a governed demo order is never closed by absence", async () => {
  await db.insert(livePositionsTable).values({ userId, brokerPositionId: "123", symbol: "EURUSD", direction: "BUY", lotSize: 0.1,
    entryPrice: 1.1, status: "OPEN", lastSyncedAt: new Date() });
  await absent(0, 3, 1000);
  await absent(DEMO_ABSENCE_POLICY.minimumAbsentAgeMs + 1000, 1, 0);
  assert.equal((await rows())[0]!.status, "OPEN");
});

test("unscoped callers keep the old behaviour", async () => {
  await seedEntry();
  assert.equal(await applyOwnPositionSnapshot(userId, [eaPosition() as never]), 1);
});
