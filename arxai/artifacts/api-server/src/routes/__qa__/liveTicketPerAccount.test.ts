// Two LIVE accounts of one trader holding the same broker ticket, on a real
// database and the real snapshot route. Nothing here reaches a broker: no EA
// runs, and commands are drafted only.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import express from "express";
import { asc, eq, inArray, sql } from "drizzle-orm";
import {
  arxLiveArmingTable, arxLiveCommandsTable, arxLivePositionsTable, db, mt5ConnectionTable, userRiskEventsTable, usersTable,
} from "@workspace/db";
import mt5LiveRouter from "../mt5Live.js";
import { hashBridgeToken } from "../meMt5Connections.js";
import { createLiveOpsDraft, findGhostClosedPositionIds, readLiveModifyRiskPosition, reconcileGhostClosedPositions } from "../../lib/live/liveCommandPipeline.js";
import { reconcileOpenPositions, type CorrectionSubmitter } from "../../lib/positionGuardian/reconcile.js";

const EMAIL = "qa+ticket-per-account@arx.test";
const T = "770001";
const tokens = { a: randomBytes(16).toString("hex"), b: randomBytes(16).toString("hex") };
const bridge = { a: 0, b: 0 };
let userId = 0;
let server: Server;
let base = "";

async function clean(): Promise<void> {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, EMAIL))).map((u) => u.id);
  if (!ids.length) return;
  for (const t of [userRiskEventsTable, arxLivePositionsTable, arxLiveCommandsTable, arxLiveArmingTable, mt5ConnectionTable]) {
    await db.delete(t).where(inArray(t.userId, ids));
  }
  await db.delete(usersTable).where(inArray(usersTable.id, ids));
}

const position = (over: Record<string, unknown> = {}) =>
  ({ ticket: T, symbol: "EURUSD", side: "BUY", volume: 0.1, entryPrice: 1.1, currentPrice: 1.1, sl: 1.09, tp: 1.12, floatingPl: 1, ...over });
async function push(who: "a" | "b", positions: unknown[]) {
  const r = await fetch(`${base}/mt5/positions-snapshot`, {
    method: "POST", headers: { "content-type": "application/json", "X-MT5-Bridge-Token": tokens[who] }, body: JSON.stringify({ positions }),
  });
  assert.equal(r.status, 200);
  return await r.json() as { upserts: number; ticketCollisions: number };
}
const rows = () => db.select().from(arxLivePositionsTable).where(eq(arxLivePositionsTable.userId, userId)).orderBy(asc(arxLivePositionsTable.id));
const rowOf = async (b: number) => (await rows()).find((r) => r.bridgeConnectionId === b)!;

before(async () => {
  await clean();
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: "QA", role: "USER", isSystemUser: true }).returning({ id: usersTable.id });
  userId = u!.id;
  for (const who of ["a", "b"] as const) {
    const [c] = await db.insert(mt5ConnectionTable).values({
      userId, connectionName: `QA ${who}`, status: "connected", mode: "LIVE", accountType: "live", lastHeartbeat: new Date(),
      accountNumber: who === "a" ? "100" : "200", brokerName: "QA Broker", apiKeyHash: hashBridgeToken(tokens[who]),
    }).returning({ id: mt5ConnectionTable.id });
    bridge[who] = c!.id;
  }
  await db.insert(arxLiveArmingTable).values({ userId, isArmed: true, killSwitchEngaged: false, armedAt: new Date() });
  const app = express();
  app.use(express.json());
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  app.use((req, _res, next) => { (req as unknown as { log: unknown }).log = log; next(); });
  app.use(mt5LiveRouter);
  server = createServer(app).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(async () => {
  await db.delete(userRiskEventsTable).where(eq(userRiskEventsTable.userId, userId));
  await db.delete(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.userId, userId));
  await db.delete(arxLivePositionsTable).where(eq(arxLivePositionsTable.userId, userId));
});
after(async () => { server?.close(); await clean(); });

const close = (over: Record<string, unknown> = {}) => createLiveOpsDraft({
  userId, commandType: "CLOSE_LIVE_POSITION", brokerTicket: T, symbol: "EURUSD", side: "BUY", volume: 0.1, sourcePage: "QA", ...over,
});
const both = async () => {
  await push("a", [position()]);
  await push("b", [position({ side: "SELL", volume: 0.5, entryPrice: 1.2, sl: 1.25, tp: 1.15 })]);
};

test("two accounts keep their own row; a sweep never overwrites the other account", async () => {
  await both();
  await push("a", [position({ currentPrice: 1.105 })]);
  const r = await rows();
  assert.equal(r.length, 2);
  const a = await rowOf(bridge.a), b = await rowOf(bridge.b);
  assert.deepEqual([a.accountLogin, a.side, a.volume, a.currentPrice], ["100", "BUY", 0.1, 1.105]);
  assert.deepEqual([b.accountLogin, b.side, b.volume, b.entryPrice], ["200", "SELL", 0.5, 1.2]);
});

test("a re-paired terminal on the same account updates its row, it does not add one", async () => {
  await db.insert(arxLivePositionsTable).values({
    userId, bridgeConnectionId: 999999, accountLogin: "100", brokerServer: "QA Broker", brokerTicket: T,
    symbol: "EURUSD", side: "BUY", volume: 0.1, entryPrice: 1.1, openedAt: new Date(),
  });
  await push("a", [position()]);
  const r = await rows();
  assert.equal(r.length, 1);
  assert.equal(r[0]!.bridgeConnectionId, bridge.a);
});

test("the other account's absence sweep does not count this account's position absent", async () => {
  await both();
  await push("b", []);
  assert.equal((await rowOf(bridge.a)).brokerAbsentSnapshotCount, 0);
  assert.equal((await rowOf(bridge.b)).brokerAbsentSnapshotCount, 1);
});

test("a close by ticket alone is refused; with the row it is signed for that row", async () => {
  await both();
  const blind = await close();
  assert.equal(blind.ok ? null : blind.reason, "AMBIGUOUS_BROKER_TICKET");
  const b = await rowOf(bridge.b);
  const bound = await close({ positionRowId: b.id, side: "SELL", volume: 0.5 });
  assert.ok(bound.ok, JSON.stringify(bound));
  const p = bound.command.payload as Record<string, Record<string, unknown>>;
  assert.equal(p["targetPositionV1"]!["positionRowId"], b.id);
  assert.equal(p["targetPositionV1"]!["accountLogin"], "200");
  assert.equal(p["manualClosePositionBasisV1"]!["positionRowId"], b.id);
  const other = await close({ positionRowId: 2_000_000_000 });
  assert.equal(other.ok ? null : other.reason, "POSITION_NOT_FOUND", "a row that is not this trader's ticket is refused");
});

test("the Risk Governor judges a modify against the position it is bound to", async () => {
  await both();
  const b = await rowOf(bridge.b);
  const d = await createLiveOpsDraft({ userId, commandType: "MODIFY_LIVE_SLTP", brokerTicket: T, positionRowId: b.id,
    symbol: "EURUSD", side: "SELL", volume: 0.5, newStopLoss: 1.24, sourcePage: "QA" });
  assert.ok(d.ok);
  assert.deepEqual(await readLiveModifyRiskPosition(d.command), { entryPrice: 1.2, stopLoss: 1.25 });
});

test("a filled close on one account never closes the other account's position", async () => {
  await both();
  const a = await rowOf(bridge.a), b = await rowOf(bridge.b);
  await db.insert(arxLiveCommandsTable).values({
    commandId: "qa_tpa_close", userId, commandType: "CLOSE_LIVE_POSITION", status: "LIVE_FILLED", symbol: "EURUSD", side: "SELL",
    orderType: "CLOSE", requestedVolume: 0.5, executedVolume: 0.5, brokerTicket: T, filledAt: new Date(),
    bridgeConnectionId: bridge.b, accountLogin: "200", brokerServer: "QA Broker", payload: { brokerTicket: T },
  });
  await reconcileGhostClosedPositions(userId);
  assert.equal((await rowOf(bridge.a)).closedAt, null, "account 100 is untouched");
  assert.notEqual((await rowOf(bridge.b)).closedAt, null);
  assert.deepEqual(findGhostClosedPositionIds(
    [{ id: a.id, brokerTicket: T }, { id: b.id, brokerTicket: T }], [{ brokerTicket: T, payload: null }]), [],
    "an old close that names no account closes neither");
  assert.deepEqual(findGhostClosedPositionIds([{ id: a.id, brokerTicket: T }], [{ brokerTicket: T, payload: null }]), [a.id],
    "a unique ticket still works as before");
});

test("the Position Guardian judges each account against its own entry", async () => {
  await both();
  for (const [who, side, stop, lots] of [["a", "BUY", 1.095, 0.1], ["b", "SELL", 1.24, 0.5]] as const) {
    await db.insert(arxLiveCommandsTable).values({
      commandId: `qa_tpa_open_${who}`, userId, commandType: "PLACE_LIVE_MARKET_ORDER", status: "LIVE_FILLED", symbol: "EURUSD", side,
      orderType: `MARKET_${side}`, requestedVolume: lots, executedVolume: lots, stopLoss: stop, brokerTicket: T, filledAt: new Date(),
      bridgeConnectionId: bridge[who], accountLogin: who === "a" ? "100" : "200", brokerServer: "QA Broker",
    });
  }
  const calls: Array<{ row: number | null | undefined; stop: number; side: string }> = [];
  const submit: CorrectionSubmitter = async (_v, _u, g, stop) => {
    calls.push({ row: g.positionRowId, stop, side: g.side });
    return { ok: true, commandId: "qa", reason: null };
  };
  const out = await reconcileOpenPositions("LIVE", userId, { trigger: "sweep", submit });
  assert.equal(out.length, 2);
  const a = await rowOf(bridge.a), b = await rowOf(bridge.b);
  assert.deepEqual(calls.sort((x, y) => x.stop - y.stop), [
    { row: a.id, stop: 1.095, side: "BUY" }, { row: b.id, stop: 1.24, side: "SELL" },
  ], "broker stops 1.09 and 1.25 are each wider than their own governed stop");
});

test("a listed position whose volume cannot be stored is present, never counted absent", async () => {
  await push("a", [position()]);
  const r = await push("a", [position({ volume: "n/a" })]);
  assert.equal(r.upserts, 0);
  const a = await rowOf(bridge.a);
  assert.deepEqual([a.volume, a.brokerAbsentSnapshotCount], [0.1, 0]);
});

test("a live size the EA rounds to 0.00 is the size that filled", async () => {
  const c = await close();
  const [cmd] = await db.select().from(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.userId, userId));
  assert.ok(c && cmd, "fixture: a command row to turn into the opening fill");
  await db.update(arxLiveCommandsTable).set({ commandType: "PLACE_LIVE_MARKET_ORDER", status: "LIVE_FILLED", brokerTicket: T,
    executedVolume: 0.003, bridgeConnectionId: bridge.a, accountLogin: "100", brokerServer: "QA Broker" }).where(eq(arxLiveCommandsTable.id, cmd!.id));
  await push("a", [position({ volume: 0 })]);
  assert.equal((await rowOf(bridge.a)).volume, 0.003);
  await push("a", [position({ volume: 0 })]);
  assert.equal((await rowOf(bridge.a)).volume, 0.003);
});

test("on the old key the second account's row is refused and reported, never written over the first", async () => {
  await db.execute(sql`create unique index arx_live_positions_user_ticket_uq on arx_live_positions (user_id, broker_ticket)`);
  try {
    await push("a", [position()]);
    const r = await push("b", [position({ side: "SELL", volume: 0.5, entryPrice: 1.2 })]);
    assert.equal(r.ticketCollisions, 1);
    const all = await rows();
    assert.equal(all.length, 1);
    assert.deepEqual([all[0]!.bridgeConnectionId, all[0]!.side, all[0]!.volume], [bridge.a, "BUY", 0.1]);
  } finally {
    await db.execute(sql`drop index arx_live_positions_user_ticket_uq`);
  }
});
