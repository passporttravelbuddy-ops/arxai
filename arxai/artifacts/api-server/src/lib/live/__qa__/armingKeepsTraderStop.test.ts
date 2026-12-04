// Arming never releases the trader's own kill switch (docs/ARCHITECTURE_MAP.md:
// Platform Safety must not "implicitly release a stop on activation").
//
// Real database. The bridge and the operator live flag are stubbed so all 15
// arming checks pass; the arming row, its writer and the routes are real.
//
// Run: pnpm --filter @workspace/api-server run test:arming-keeps-trader-stop

import { after, before, beforeEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { eq, inArray } from "drizzle-orm";
import {
  arxLiveArmingTable, db, liveTradingAuditTable, masterLiveAccessAuditTable, riskTemplatesTable, userMasterLiveAccessTable, usersTable,
} from "@workspace/db";

const bridge = {
  id: 31, mode: "LIVE", accountType: "live", eaVersion: "1.50", status: "ACTIVE",
  brokerName: "Broker", serverName: "Broker-Live", accountNumber: "77001234",
  capabilities: { eaInputs: { terminalConnected: true, algoTradingAllowed: true, readOnlyMode: false, enableLiveExecution: true } },
};
/** Runs while the arming checks run, i.e. before the row is written. */
let duringChecks: (() => Promise<void>) | null = null;
const connMod = await import("../../brokerHub/connections.js");
mock.module("../../brokerHub/connections.js", {
  namedExports: {
    ...connMod,
    getUserActiveConnection: async (userId: number) => ({ ...bridge, userId, lastHeartbeat: new Date(Date.now() - 2_000) }),
  },
});
const phaseB = await import("../phaseBConfig.js");
mock.module("../phaseBConfig.js", {
  namedExports: {
    ...phaseB,
    resolveLiveBrokerExecutionEnabledAsync: async () => { await duringChecks?.(); return true; },
  },
});

const { LIVE_CONFIRMATION_PHRASE, adminForceArmLiveForUser, armLiveForUser, engageKillSwitchForUser, getMyArming, releaseKillSwitchForUser } =
  await import("../liveArming.js");
const { default: express } = await import("express");
const { default: cockpitRouter } = await import("../../../routes/adminCockpit.js");
const { default: masterLiveRouter } = await import("../../../routes/adminMasterLiveAccess.js");

const EMAILS = ["qa+arming-stop-trader@arx.test", "qa+arming-stop-admin@arx.test"];
let userId = 0;
let adminId = 0;
let server: Server;
let base = "";

const ids = async () => (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((u) => u.id);
async function cleanup() {
  const found = await ids();
  if (!found.length) return;
  await db.delete(arxLiveArmingTable).where(inArray(arxLiveArmingTable.userId, found));
  await db.delete(masterLiveAccessAuditTable).where(inArray(masterLiveAccessAuditTable.targetUserId, found));
  await db.delete(userMasterLiveAccessTable).where(inArray(userMasterLiveAccessTable.userId, found));
  // The bulk repair may create the approved-trader default template.
  await db.delete(riskTemplatesTable).where(inArray(riskTemplatesTable.createdBy, found));
  await db.delete(usersTable).where(inArray(usersTable.id, found));
}

before(async () => {
  await cleanup();
  const [t] = await db.insert(usersTable).values({ email: EMAILS[0]!, name: "QA trader", role: "USER" }).returning({ id: usersTable.id });
  const [a] = await db.insert(usersTable).values({ email: EMAILS[1]!, name: "QA admin", role: "ADMIN" }).returning({ id: usersTable.id });
  userId = t!.id; adminId = a!.id;
  await db.insert(userMasterLiveAccessTable).values({
    userId, approvedForMasterLive: true, masterLiveStatus: "APPROVED", maxLot: 0.01, dailyLossLimitUsd: 10,
  });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { authUser: unknown }).authUser = { id: adminId, role: "ADMIN", email: EMAILS[1] };
    next();
  });
  app.use("/api", cockpitRouter, masterLiveRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
});
after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await cleanup();
});
beforeEach(async () => {
  duringChecks = null;
  await db.delete(arxLiveArmingTable).where(eq(arxLiveArmingTable.userId, userId));
});

const arm = () => armLiveForUser({
  userId, isAdmin: true, confirmationPhrase: LIVE_CONFIRMATION_PHRASE, riskAcknowledged: true,
  accountNumberConfirmed: bridge.accountNumber, brokerConfirmed: bridge.brokerName, serverConfirmed: bridge.serverName,
  maxLotConfirmed: 0.1, dailyLossLimitConfirmed: 50, killSwitchAcknowledged: true,
});
const forceArm = () => adminForceArmLiveForUser({ userId, adminId, maxLotConfirmed: 0.01, dailyLossLimitConfirmed: 10 });
async function assertStopKept() {
  const row = await getMyArming(userId);
  assert.equal(row?.isArmed, false, "not armed");
  assert.equal(row?.killSwitchEngaged, true, "the stop is still engaged");
  assert.equal(row?.killSwitchReason, "qa stop");
  assert.ok(row?.killSwitchEngagedAt);
}
const post = async (path: string, body: unknown) => {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, json: await r.json() as Record<string, unknown> };
};
const full = { fullLiveActivation: true, adminConfirmationPhrase: LIVE_CONFIRMATION_PHRASE, adminAcknowledgedRealMoneyExecution: true, reason: "qa" };

test("with no stop the trader arms, on a new row and again on the existing row", async () => {
  assert.equal((await arm()).ok, true);
  assert.equal((await getMyArming(userId))?.isArmed, true);
  assert.equal((await arm()).ok, true);
});

test("the trader's own arm is refused while their stop is engaged, and works after they release it", async () => {
  await engageKillSwitchForUser({ userId, reason: "qa stop" });
  const r = await arm();
  assert.equal(r.gate.allPassed, true, "every arming check passes: the stop alone refuses");
  assert.equal(r.ok, false);
  assert.equal(r.ok === false && r.reason, "KILL_SWITCH_ENGAGED");
  await assertStopKept();
  const [event] = await db.select().from(liveTradingAuditTable)
    .where(eq(liveTradingAuditTable.eventType, "ARM_FAILURE")).orderBy(liveTradingAuditTable.id).then((x) => x.slice(-1));
  assert.match(event?.message ?? "", /kill switch is engaged/);

  await releaseKillSwitchForUser({ userId });
  assert.equal((await getMyArming(userId))?.isArmed, false, "a release does not arm");
  assert.equal((await arm()).ok, true);
});

test("a stop engaged while the arming checks run still wins", async () => {
  assert.equal((await arm()).ok, true);
  duringChecks = async () => { await engageKillSwitchForUser({ userId, reason: "qa stop" }); };
  const r = await arm();
  assert.equal(r.ok, false);
  await assertStopKept();
});

test("the admin force-arm is refused while the trader's stop is engaged, and works without it", async () => {
  await engageKillSwitchForUser({ userId, reason: "qa stop" });
  assert.deepEqual(await forceArm(), { ok: false, reason: "KILL_SWITCH_ENGAGED" });
  await assertStopKept();
  await releaseKillSwitchForUser({ userId });
  assert.deepEqual(await forceArm(), { ok: true });
  assert.equal((await getMyArming(userId))?.armedByUserId, adminId);
});

test("cockpit full activation answers 409 and leaves the stop engaged", async () => {
  await engageKillSwitchForUser({ userId, reason: "qa stop" });
  const r = await post(`/admin/cockpit/traders/${userId}/full-activation`, { enabled: true, reason: "qa activate" });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(r.json["error"], "KILL_SWITCH_ENGAGED");
  await assertStopKept();
});

test("bulk full activation does not arm a stopped trader and does not report them activated", async () => {
  await engageKillSwitchForUser({ userId, reason: "qa stop" });
  const r = await post("/admin/traders/bulk-activate-approved-live", full);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const mine = (r.json["results"] as Array<{ userId: number; outcome: string; blockingReasonCode: string | null }>).find((x) => x.userId === userId);
  assert.deepEqual(mine, { userId, outcome: "REPAIRED_NOT_ARMED", blockingReasonCode: "KILL_SWITCH_ENGAGED" });
  assert.ok(Number((r.json["summary"] as Record<string, number>)["forceArmFailed"]) >= 1);
  await assertStopKept();

  await releaseKillSwitchForUser({ userId });
  const again = await post("/admin/traders/bulk-activate-approved-live", full);
  const armed = (again.json["results"] as Array<{ userId: number; outcome: string }>).find((x) => x.userId === userId);
  assert.equal(armed?.outcome, "FULLY_ACTIVATED");
  assert.equal((await getMyArming(userId))?.isArmed, true);
});
