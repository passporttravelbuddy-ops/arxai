// Smaller order-path limits, on a real database and the real EA-facing routes.
// Nothing here reaches a broker: no EA runs.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import express from "express";
import { eq, inArray } from "drizzle-orm";
import {
  arxLiveArmingTable, arxLiveCommandsTable, arxLivePositionsTable, db, livePositionsTable, mt5ConnectionTable,
  mt5DemoCommandsTable, userRiskEventsTable, usersTable,
} from "@workspace/db";
import demoBridgeRouter from "../mt5DemoBridge.js";
import mt5LiveRouter from "../mt5Live.js";
import { hashBridgeToken } from "../meMt5Connections.js";
import { findPlacedPendingOrders } from "../../lib/mt5/demoCommandQueue.js";
import { findRecentDuplicate } from "../../lib/mt5/demoDispatchDuplicate.js";
import { demoFilledAt } from "../../lib/mt5/demoBridgeContract.js";
import { closeReferenceVolume } from "../../lib/live/liveCommandPipeline.js";
import { runBrokerAbsenceReconcile } from "../../lib/live/brokerAbsenceReconcileRunner.js";
import { brokerAbsenceAutoReconcilePolicy } from "../../lib/live/brokerAbsencePolicy.js";
import { isSnapshotReliable } from "../../lib/live/positionFreshness.js";
import { settledClosed } from "../../lib/positions/ticketAccount.js";
import { openPaperOrder } from "../../lib/tradeEngine/paperVenue.js";
import { getMockPrice } from "../../lib/tradeEngine/paperMark.js";
import { paperAccountsTable, paperOrdersTable, paperExecutionsTable, safetyCoreTable } from "@workspace/db";

const EMAIL = "qa+order-path-limits@arx.test";
const tokens = { demo: randomBytes(16).toString("hex"), live: randomBytes(16).toString("hex") };
const bridge = { demo: 0, demo2: 0, live: 0, live2: 0 };
let userId = 0;
let server: Server;
let base = "";

async function clean(): Promise<void> {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, EMAIL))).map((u) => u.id);
  if (!ids.length) return;
  const orders = (await db.select({ id: paperOrdersTable.id }).from(paperOrdersTable).where(inArray(paperOrdersTable.userId, ids))).map((o) => o.id);
  if (orders.length) await db.delete(paperExecutionsTable).where(inArray(paperExecutionsTable.orderId, orders));
  for (const t of [paperOrdersTable, paperAccountsTable, userRiskEventsTable, arxLivePositionsTable, arxLiveCommandsTable,
    arxLiveArmingTable, livePositionsTable, mt5DemoCommandsTable, mt5ConnectionTable]) {
    await db.delete(t).where(inArray(t.userId, ids));
  }
  await db.delete(usersTable).where(inArray(usersTable.id, ids));
}
async function post(path: string, token: string, body: unknown) {
  const r = await fetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json", "X-MT5-Bridge-Token": token }, body: JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}

before(async () => {
  await clean();
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: "QA", role: "USER", isSystemUser: true }).returning({ id: usersTable.id });
  userId = u!.id;
  for (const [k, accountNumber, accountType, mode, token] of [
    ["demo", "5001", "demo", "DEMO", tokens.demo], ["demo2", "5002", "demo", "DEMO", randomBytes(16).toString("hex")],
    ["live", "100", "live", "LIVE", tokens.live], ["live2", "200", "live", "LIVE", randomBytes(16).toString("hex")],
  ] as const) {
    const [c] = await db.insert(mt5ConnectionTable).values({ userId, connectionName: k, status: "connected", mode, accountType,
      lastHeartbeat: new Date(), accountNumber, brokerName: "QA Broker", apiKeyHash: hashBridgeToken(token) }).returning({ id: mt5ConnectionTable.id });
    bridge[k] = c!.id;
  }
  const app = express();
  app.use(express.json());
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  app.use((req, _res, next) => { (req as unknown as { log: unknown }).log = log; next(); });
  app.use(demoBridgeRouter);
  app.use(mt5LiveRouter);
  server = createServer(app).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  for (const t of [arxLivePositionsTable, arxLiveCommandsTable, livePositionsTable, mt5DemoCommandsTable]) await db.delete(t).where(eq(t.userId, userId));
});
after(async () => { server?.close(); await clean(); });

const demo = async (commandId: string, over: Record<string, unknown> = {}) => {
  await db.insert(mt5DemoCommandsTable).values({ commandId, userId, bridgeConnectionId: bridge.demo, accountLogin: "5001",
    commandType: "PLACE_MARKET_ORDER", payload: { symbol: "EURUSD", side: "BUY", lotSize: 0.1 }, status: "SENT_TO_MT5_DEMO",
    safetyGateSnapshot: {}, sentAt: new Date(), ...over } as typeof mt5DemoCommandsTable.$inferInsert);
};
const demoRow = async (commandId: string) => (await db.select().from(mt5DemoCommandsTable).where(eq(mt5DemoCommandsTable.commandId, commandId)))[0]!;
const T = "660001";
const placed = (commandId: string, over: Record<string, unknown> = {}) => demo(commandId, { commandType: "PLACE_PENDING_ORDER", status: "PLACED_DEMO", brokerTicket: T, ...over });
const cancel = (commandId: string, over: Record<string, unknown> = {}) => demo(commandId, { commandType: "CANCEL_PENDING_ORDER", payload: { orderTicket: T, ticket: T }, ...over });

test("a demo fill with an unreadable or impossible time is recorded at the server's time", async () => {
  for (const [id, filledAt] of [["ol_a", "not a time"], ["ol_b", "2999-01-01T00:00:00Z"], ["ol_c", "1999-01-01T00:00:00Z"]] as const) {
    await demo(id);
    const r = await post("/mt5/demo-command-result", tokens.demo, { commandId: id, status: "FILLED_DEMO", brokerTicket: `77${id}`, filledPrice: 1.1, filledVolume: 0.1, filledAt });
    assert.equal(r.status, 200, `${filledAt}: ${JSON.stringify(r.body)}`);
    const row = await demoRow(id);
    assert.equal(row.status, "FILLED_DEMO");
    assert.ok(Math.abs(row.filledAt!.getTime() - Date.now()) < 30_000, String(row.filledAt));
    assert.equal((row.brokerRawResult as Record<string, unknown>)["reportedFilledAt"], filledAt);
  }
  const sent = new Date("2026-12-03T10:00:00Z"), now = new Date("2026-12-03T10:00:09Z");
  assert.equal(demoFilledAt("2026-12-03T10:00:05Z", sent, now).toISOString(), "2026-12-03T10:00:05.000Z");
  assert.equal(demoFilledAt("2026-12-03T09:59:57Z", sent, now).toISOString(), "2026-12-03T09:59:57.000Z");
});

test("a confirmed cancel retires only the order on its own account", async () => {
  await placed("ol_mine"); await placed("ol_other", { bridgeConnectionId: bridge.demo2, accountLogin: "5002" });
  await cancel("ol_cancel");
  assert.equal((await post("/mt5/demo-command-result", tokens.demo, { commandId: "ol_cancel", status: "CANCELLED_DEMO" })).status, 200);
  assert.deepEqual([(await demoRow("ol_mine")).status, (await demoRow("ol_other")).status], ["CANCELLED_DEMO", "PLACED_DEMO"]);
});

test("a cancel of an order that is gone from the terminal retires it; other refusals, accounts and filled orders do not", async () => {
  const report = (id: string, reason: string) => post("/mt5/demo-command-result", tokens.demo, { commandId: id, status: "REJECTED", reason });
  await placed("ol_gone"); await cancel("ol_c1");
  await report("ol_c1", "REJECTED_TERMINAL_TRADING_NOT_ALLOWED");
  assert.equal((await demoRow("ol_gone")).status, "PLACED_DEMO");
  await cancel("ol_c2"); await report("ol_c2", "REJECTED_ORDER_NOT_FOUND");
  const gone = await demoRow("ol_gone");
  assert.deepEqual([gone.status, gone.reason], ["CANCELLED_DEMO", "NOT_AT_BROKER:ol_c2"]);

  await placed("ol_sw"); await cancel("ol_c3");
  await db.update(mt5ConnectionTable).set({ accountNumber: "9999" }).where(eq(mt5ConnectionTable.id, bridge.demo));
  await report("ol_c3", "REJECTED_ORDER_NOT_FOUND"); // the terminal is on another account now
  await db.update(mt5ConnectionTable).set({ accountNumber: "5001" }).where(eq(mt5ConnectionTable.id, bridge.demo));
  assert.equal((await demoRow("ol_sw")).status, "PLACED_DEMO");
  await db.insert(livePositionsTable).values({ userId, brokerPositionId: T, symbol: "EURUSD", direction: "BUY", lotSize: 0.1, entryPrice: 1.1, status: "OPEN" });
  await cancel("ol_c4"); await report("ol_c4", "REJECTED_ORDER_NOT_FOUND");
  assert.equal((await demoRow("ol_sw")).status, "PLACED_DEMO");
});

test("the same demo order ticket on two accounts is two orders, and the entry names one", async () => {
  await placed("ol_1"); await placed("ol_2", { bridgeConnectionId: bridge.demo2, accountLogin: "5002" });
  assert.equal((await findPlacedPendingOrders(userId, T)).length, 2);
  assert.deepEqual((await findPlacedPendingOrders(userId, T, "ol_2")).map((r) => r.commandId), ["ol_2"]);
});

test("the demo duplicate window reads the time the server wrote", async () => {
  await demo("ol_dup", { status: "USER_CONFIRMATION_REQUIRED", sentAt: null, createdAt: new Date() });
  const r = await findRecentDuplicate({ userId, commandType: "PLACE_MARKET_ORDER", payload: { symbol: "EURUSD", side: "BUY", lotSize: 0.1 }, excludeCommandId: "x" });
  assert.equal(r.isDuplicate, true);
});

const live = async (commandId: string, over: Record<string, unknown>) => (await db.insert(arxLiveCommandsTable).values({
  commandId, userId, bridgeConnectionId: bridge.live, accountLogin: "100", brokerServer: "QA Broker", commandType: "PLACE_LIVE_MARKET_ORDER",
  status: "SENT_TO_MT5_LIVE", symbol: "EURUSD", side: "BUY", orderType: "MARKET_BUY", requestedVolume: 0.1, payload: {}, ...over,
} as typeof arxLiveCommandsTable.$inferInsert).returning())[0]!;
const liveStatus = async (commandId: string) => (await db.select().from(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.commandId, commandId)))[0]!;

test("\"filled\" for a pending-order command on the market endpoint is unknown, never a fill", async () => {
  for (const [id, commandType] of [["ol_lp", "PLACE_LIVE_PENDING_ORDER"], ["ol_lc", "CANCEL_LIVE_PENDING_ORDER"]] as const) {
    await live(id, { commandType });
    const r = await post("/mt5/live-command-result", tokens.live, { commandId: id, status: "LIVE_FILLED", brokerTicket: "1", fillPrice: 1.1, executedVolume: 0.1 });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = await liveStatus(id);
    assert.deepEqual([row.status, row.filledAt], ["LIVE_UNKNOWN", null]);
  }
  await live("ol_lm", {});
  await post("/mt5/live-command-result", tokens.live, { commandId: "ol_lm", status: "LIVE_FILLED", brokerTicket: "2", fillPrice: 1.1, executedVolume: 0.1 });
  assert.equal((await liveStatus("ol_lm")).status, "LIVE_FILLED");
});

const livePos = async (over: Record<string, unknown> = {}) => (await db.insert(arxLivePositionsTable).values({
  userId, bridgeConnectionId: bridge.live, accountLogin: "100", brokerServer: "QA Broker", brokerTicket: "31", symbol: "EURUSD", side: "BUY",
  volume: 0.4, entryPrice: 1.1, openedAt: new Date(), ...over } as typeof arxLivePositionsTable.$inferInsert).returning())[0]!;

test("a close without a signed size is measured against the open ledger row", async () => {
  await livePos();
  assert.equal(await closeReferenceVolume({ userId, payload: { brokerTicket: "31" } }), 0.4);
  assert.equal(await closeReferenceVolume({ userId, payload: { brokerTicket: "31", manualClosePositionBasisV1: { volume: 0.1 } } }), 0.1);
  assert.equal(await closeReferenceVolume({ userId, payload: { brokerTicket: "99" } }), null);
  await db.update(arxLivePositionsTable).set({ closedAt: new Date() }).where(eq(arxLivePositionsTable.userId, userId));
  assert.equal(await closeReferenceVolume({ userId, payload: { brokerTicket: "31" } }), null);
});

const absentRow = (over: Record<string, unknown> = {}) => livePos({ brokerAbsentSnapshotCount: 5, firstBrokerAbsentAt: new Date(Date.now() - 600_000),
  lastBrokerAbsentAt: new Date(), lastReliableSnapshotAt: new Date(), ...over });
const marker = (b: number, at: Date | null) => db.update(mt5ConnectionTable).set({ lastPositionsSnapshotAt: at }).where(eq(mt5ConnectionTable.id, b));

test("a position whose ARX close is still in flight is never stamped closed by absence", async () => {
  await absentRow(); await marker(bridge.live, new Date());
  const policy = { ...brokerAbsenceAutoReconcilePolicy, enabled: true };
  await live("ol_close", { commandType: "CLOSE_LIVE_POSITION", payload: { brokerTicket: "31" } });
  const held = await runBrokerAbsenceReconcile({ userId, bridgeConnectionId: bridge.live, dryRun: false, policy });
  assert.deepEqual([held.candidateCount, held.safeToStampCount, held.stampedCount], [1, 0, 0]);
  await db.update(arxLiveCommandsTable).set({ status: "LIVE_REJECTED" }).where(eq(arxLiveCommandsTable.commandId, "ol_close"));
  const now = await runBrokerAbsenceReconcile({ userId, bridgeConnectionId: bridge.live, dryRun: false, policy });
  assert.equal(now.stampedCount, 1);
});

test("an unscoped absence report judges each row by its own bridge's sweep", async () => {
  await absentRow(); await absentRow({ bridgeConnectionId: bridge.live2, accountLogin: "200", brokerTicket: "32" });
  await marker(bridge.live, new Date()); await marker(bridge.live2, new Date(Date.now() - 3_600_000));
  const r = await runBrokerAbsenceReconcile({ userId, dryRun: true });
  assert.deepEqual([r.safeToStampCount, r.snapshotReliable], [1, false]);
  assert.equal(r.candidates.find((c) => c.brokerTicket === "32")!.safeToStampClosed, false);
});

test("a sweep dated in the future is not reliable; a settled close is closed, an evidence close is not", () => {
  assert.equal(isSnapshotReliable(2000, 60_000, 1000), false);
  assert.equal(isSnapshotReliable(1000, 60_000, 1000), true);
  const t = new Date("2026-12-03T10:00:00Z"), later = new Date("2026-12-03T10:00:05Z");
  assert.equal(settledClosed({ closedAt: t, lastSyncedAt: t }), true);
  assert.equal(settledClosed({ closedAt: t, lastSyncedAt: later }), false);
  assert.equal(settledClosed({ closedAt: t, reconcileState: "RECONCILED_BROKER_ABSENT", lastSyncedAt: t }), false);
  assert.equal(settledClosed({ closedAt: null }), false);
});

test("a paper order fills at the simulator price, never at the caller's", async () => {
  const [acct] = await db.insert(paperAccountsTable).values({ userId, accountName: "QA", startingBalance: 10_000, currentBalance: 10_000, equity: 10_000, isActive: 1 } as typeof paperAccountsTable.$inferInsert).returning();
  // One readable safety state, put back afterwards.
  const before = await db.select().from(safetyCoreTable);
  const [seeded] = before.length ? [] : await db.insert(safetyCoreTable).values({ operationalMode: "PAPER_TRADING", globalState: "NORMAL", killSwitchEngaged: false }).returning();
  if (before.length) await db.update(safetyCoreTable).set({ operationalMode: "PAPER_TRADING", globalState: "NORMAL", killSwitchEngaged: false }).where(eq(safetyCoreTable.id, before[0]!.id));
  try {
  const px = getMockPrice("EURUSD", Date.now());
  const order = (over: Record<string, unknown>) => openPaperOrder({ userId, paperAccountId: acct!.id, symbol: "EURUSD", side: "BUY", orderType: "MARKET",
    lots: 0.01, entryPrice: px * 0.5, stopLoss: px * 0.98, takeProfit: px * 1.04, strategyId: null, tradePlanId: null, decisionId: null, caller: "QA", ...over } as never);
  const limit = await order({ orderType: "LIMIT" });
  assert.equal(limit.ok, false);
  assert.equal((limit as { reason: string }).reason, "LIMIT_PRICE_NOT_REACHED");
  const r = await order({});
  assert.ok(r.ok, JSON.stringify(r));
  assert.ok(Math.abs(r.order!.entryPrice - px) / px < 0.01, `filled at ${r.order!.entryPrice}, market ${px}`);
  } finally {
    if (seeded) await db.delete(safetyCoreTable).where(eq(safetyCoreTable.id, seeded.id));
    else await db.update(safetyCoreTable).set({ operationalMode: before[0]!.operationalMode, globalState: before[0]!.globalState, killSwitchEngaged: before[0]!.killSwitchEngaged }).where(eq(safetyCoreTable.id, before[0]!.id));
  }
});
