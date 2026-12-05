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
import { buildRiskContext, loadTradingActivity } from "../../lib/riskGovernor/enforce.js";
import { loadDemoCloses, valueDemoCloses } from "../../lib/riskGovernor/demoCloses.js";
import { unroundedVolume } from "../../lib/positions/reportedVolume.js";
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

const demoContext = () => buildRiskContext({ userId, venue: "DEMO", origin: "manual", action: "OPEN", symbol: "EURUSD", side: "BUY", lots: 0.1 }, { facts: { quote: null, halt: null } });
async function seedClose(price: number, lots: number, over: Record<string, unknown> = {}) {
  await seedEntry({ commandType: "CLOSE_POSITION", payload: { ticket: TICKET, lotSize: lots }, brokerTicket: String(TICKET + 50),
    fillPrice: price, fillVolume: lots, filledAt: new Date(Date.now() - 60_000), ...over });
}

test("an ARX demo close at a loss reaches the daily loss, the streak and the trade count", async () => {
  await db.update(mt5ConnectionTable).set({ accountCurrency: "USD" }).where(eq(mt5ConnectionTable.id, bridgeId));
  await seedEntry();
  await sync([eaPosition()]);
  assert.equal((await demoContext()).daily.realizedPnl, 0);
  await seedClose(1.095, 0.1);
  await sync([]);
  assert.equal((await rows())[0]!.status, "CLOSED");
  const ctx = await demoContext();
  assert.ok(Math.abs(ctx.daily.realizedPnl! - -50) < 0.01, `0.1 lots x 50 pips = -50 USD, got ${ctx.daily.realizedPnl}`);
  const act = await loadTradingActivity(userId, "DEMO");
  assert.deepEqual([act!.consecutiveLosses, act!.lastClosedWasLoss, act!.tradesToday, Math.round(act!.weekRealizedPnl)], [1, true, 1, -50]);
});

test("a position the broker closed itself counts at its last reported P/L, and is not booked as a result", async () => {
  await seedEntry();
  await sync([eaPosition({ profit: -42 })]);
  const t0 = Date.now();
  for (let i = 0; i < DEMO_ABSENCE_POLICY.requiredReliableAbsences; i++) {
    const at = new Date(t0 + i * DEMO_ABSENCE_POLICY.minimumAbsentAgeMs);
    await ingestOwnDemoSnapshot({ ...(await conn()), lastHeartbeat: at }, [], at);
  }
  const [p] = await rows();
  assert.deepEqual([p!.status, p!.realizedProfitLoss, p!.unrealizedProfitLoss], ["CLOSED", null, null]);
  const [c] = await loadDemoCloses(userId, "USD", new Date(0));
  assert.deepEqual([c!.pnl, c!.basis], [-42, "LAST_REPORTED"]);
});

test("a demo close with no evidence of its result leaves today's total unknown, never zero", async () => {
  await seedEntry({ payload: { symbol: "EURUSD", side: "BUY", lotSize: 0.1 } });
  await db.insert(livePositionsTable).values({ userId, brokerPositionId: String(TICKET), symbol: "EURUSD", direction: "BUY", lotSize: 0.1,
    entryPrice: 1.1, status: "CLOSED", openedAt: new Date(), closedAt: new Date() } as typeof livePositionsTable.$inferInsert);
  assert.equal((await demoContext()).daily.realizedPnl, null);
  assert.equal(await loadTradingActivity(userId, "DEMO"), null);
});

test("a partial demo close counts its loss while the rest stays open, and is not a second trade", async () => {
  await seedEntry();
  await sync([eaPosition()]);
  await seedClose(1.095, 0.05);
  await sync([eaPosition({ lot: 0.05 })]);
  assert.ok(Math.abs((await demoContext()).daily.realizedPnl! - -25) < 0.01);
  const act = await loadTradingActivity(userId, "DEMO");
  assert.deepEqual([act!.tradesToday, act!.consecutiveLosses], [1, 0]);
});

test("demo close valuation: evidence order and direction", () => {
  const at = new Date("2026-12-03T10:00:00Z");
  const base = { id: 1, symbol: "X", direction: "SELL", entryPrice: 100, stopLoss: 110, closedAt: at, realized: null, lots: 2, fills: [], lastReported: null };
  const money = (move: number, lots: number) => move * lots;
  // The position's close (the one non-partial entry): the whole trade's result and its evidence.
  const one = (o: object, m: typeof money | (() => null) = money) => {
    const c = valueDemoCloses({ ...base, ...o }, m).find((x) => !x.partial);
    return [c!.tradePnl, c!.basis];
  };
  assert.deepEqual(one({ realized: 7, lastReported: -5, endedBy: "ARX" }), [7, "REALIZED"]);
  assert.deepEqual(one({ realized: 7, lastReported: -5 }), [2, "LAST_REPORTED"], "a remainder the broker held is counted on top of the realized slices");
  assert.deepEqual(one({ fills: [{ at, lots: 2, price: 90 }] }), [20, "CLOSE_FILLS"]);
  assert.deepEqual(one({ fills: [{ at, lots: 1, price: 90 }], lastReported: -3 }), [7, "LAST_REPORTED"]);
  assert.deepEqual(one({}), [-20, "LOSS_AT_STOP"]);
  assert.deepEqual(one({ stopLoss: 95 }), [0, "LOSS_AT_STOP"], "a stop in profit is never counted as a gain");
  assert.deepEqual(one({ stopLoss: null }), [null, "UNKNOWN"]);
  assert.deepEqual(one({ fills: [{ at, lots: 2, price: 90 }] }, () => null), [null, "UNKNOWN"]);
  assert.deepEqual(one({ fills: [{ at, lots: 2, price: 90 }], lastReported: -3 }, () => null), [-3, "LAST_REPORTED"]);
});

test("a remainder the broker closed at a loss is counted on top of ARX's realized partial close", async () => {
  // Regression: the row keeps the realized P/L of ARX's partial close when the
  // broker later stops listing the rest, and that realized figure was taken as
  // the whole position's result, so the remainder's loss was never counted.
  await db.update(mt5ConnectionTable).set({ accountCurrency: "USD" }).where(eq(mt5ConnectionTable.id, bridgeId));
  await seedEntry();
  await sync([eaPosition()]);
  await seedClose(1.105, 0.05);
  await sync([eaPosition({ lot: 0.05, profit: -80 })]);
  // What executionReconciler records for that partial close: 0.05 lots x 50 pips = +25 USD.
  await db.update(livePositionsTable).set({ realizedProfitLoss: 25 }).where(eq(livePositionsTable.userId, userId));
  const t0 = Date.now();
  for (let i = 0; i < DEMO_ABSENCE_POLICY.requiredReliableAbsences; i++) {
    const at = new Date(t0 + i * DEMO_ABSENCE_POLICY.minimumAbsentAgeMs);
    await ingestOwnDemoSnapshot({ ...(await conn()), lastHeartbeat: at }, [], at);
  }
  assert.equal((await rows())[0]!.status, "CLOSED");
  const ctx = await demoContext();
  assert.ok(Math.abs(ctx.daily.realizedPnl! - -55) < 0.01, `+25 closed by ARX and -80 last reported for the rest = -55 USD, got ${ctx.daily.realizedPnl}`);
  const act = await loadTradingActivity(userId, "DEMO");
  assert.deepEqual([act!.tradesToday, act!.consecutiveLosses, act!.lastClosedWasLoss, Math.round(act!.weekRealizedPnl)], [1, 1, true, -55]);
});

test("demo close valuation: each part counts once, at its own time", () => {
  const yesterday = new Date("2026-12-02T10:00:00Z");
  const today = new Date("2026-12-03T10:00:00Z");
  const base = { id: 1, symbol: "X", direction: "BUY", entryPrice: 100, stopLoss: 90, closedAt: today, realized: null, lots: 2, fills: [], lastReported: null };
  const money = (move: number, lots: number) => move * lots;
  const sumSince = (cs: ReturnType<typeof valueDemoCloses>, since: Date) =>
    cs.filter((c) => c.closedAt >= since).reduce((s, c) => s + c.pnl!, 0);

  // ARX closed half yesterday at +10, the broker stopped the rest out today.
  const stopped = valueDemoCloses({ ...base, fills: [{ at: yesterday, lots: 1, price: 110 }], endedBy: "BROKER" }, money);
  assert.equal(sumSince(stopped, today), -10, "today counts the stop-out alone, never netted down by yesterday's gain");
  assert.equal(sumSince(stopped, yesterday), 0);
  assert.deepEqual(stopped.filter((c) => !c.partial).map((c) => [c.tradePnl, c.basis]), [[0, "LOSS_AT_STOP"]], "one trade, signed by its whole result");
  // The same with the realized P/L on record and the fills unpriceable: one figure at the close.
  const realized = valueDemoCloses({ ...base, fills: [{ at: yesterday, lots: 1, price: null }], realized: 10, endedBy: "BROKER", lastReported: -25 }, money);
  assert.deepEqual(realized.map((c) => [c.pnl, c.basis, c.partial]), [[-15, "LAST_REPORTED", false]]);
  // ARX closed it all, in two fills on two days: each at its own time, the last is the close.
  const both = valueDemoCloses({ ...base, fills: [{ at: yesterday, lots: 1, price: 110 }, { at: today, lots: 1, price: 95 }] }, money);
  assert.deepEqual(both.map((c) => [c.pnl, c.partial, c.tradePnl ?? null]), [[10, true, null], [-5, false, 5]]);
  assert.equal(sumSince(both, today), -5);
  // The entry fill not on record: the row's lots are what was left; the events say who closed it.
  assert.deepEqual(valueDemoCloses({ ...base, entryKnown: false, realized: 7, lots: 1, lastReported: -20, endedBy: "BROKER" }, money)
    .map((c) => [c.pnl, c.basis]), [[-13, "LAST_REPORTED"]]);
  assert.deepEqual(valueDemoCloses({ ...base, entryKnown: false, realized: 7, lots: 1 }, money).map((c) => [c.pnl, c.basis]), [[7, "REALIZED"]]);
  // A remainder with no evidence of its result leaves the close unknown, never the realized slices alone.
  assert.deepEqual(valueDemoCloses({ ...base, realized: 10, stopLoss: null, endedBy: "BROKER" }, money).map((c) => [c.pnl, c.basis]), [[null, "UNKNOWN"]]);
});

test("a size the EA rounds to two decimals is the size that filled, never 0 lots", async () => {
  await seedEntry({ payload: { symbol: "Volatility 75 Index", side: "BUY", lotSize: 0.003 }, fillVolume: 0.003 });
  const p = (lot: number) => eaPosition({ symbol: "Volatility 75 Index", entry: 300000, sl: 0, tp: 0, lot });
  await sync([p(0)]);
  assert.ok(Math.abs((await rows())[0]!.lotSize - 0.003) < 1e-6);
  await seedClose(300001, 0.001, { payload: { ticket: TICKET, lotSize: 0.001 } });
  await sync([p(0)]);
  assert.ok(Math.abs((await rows())[0]!.lotSize - 0.002) < 1e-6, "what ARX closed is taken off");
});

test("reported volume: only a rounding of a known size is replaced", () => {
  assert.equal(unroundedVolume(0, [0.001]), 0.001);
  assert.equal(unroundedVolume(0.01, [0.006]), 0.006);
  assert.equal(unroundedVolume(0.1, [0.2]), 0.1, "a real change is taken as reported");
  assert.equal(unroundedVolume(0.104, [0.1]), 0.104, "a precise report is never replaced");
  assert.equal(unroundedVolume(0, [null, 0.05]), 0.05, "an open position is never 0 lots");
  assert.equal(unroundedVolume(0, []), 0);
});
