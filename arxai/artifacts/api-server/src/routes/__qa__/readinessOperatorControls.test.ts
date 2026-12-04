// Live readiness reads the same operator controls dispatch enforces.
//
// The defect this locks: GET /me/readiness/summary (the live-trading page's
// readiness card) and GET /me/live-readiness decided "available" from the
// server env flag alone. They said "Live trading is available for your
// account" / execution.ready:true with no operator arm, with a platform stop
// engaged, with the live venue closed and with the broker's operator controls
// off, all of which dispatch refuses. The shared trader state and the unified
// readiness did not read the venue switch or the broker controls, and the
// live-test precheck took the env flag OR the arm as the master switch.
//
// Run: node --import tsx --experimental-test-module-mocks --test --test-force-exit \
//        src/routes/__qa__/readinessOperatorControls.test.ts

import { mock, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createFakeDb, withRouter } from "./_fakeRouteDb.js";

process.env["ARX_LIVE_BROKER_EXECUTION_ENABLED"] = "true";

const settings = {
  id: 1, platformMode: "LIVE", simulatedEnabled: true, demoEnabled: true, liveEnabled: true,
  emergencyKillSwitch: false, killSwitchEngagedAt: null, killSwitchReason: null,
  liveBrokerExecutionArmed: true, liveBrokerExecutionArmedAt: null,
  liveBrokerExecutionArmedBy: null, liveBrokerExecutionArmedBridgeId: null,
  accountRoutingMode: "SHARED_MASTER_MT5", sharedLiveTradingEnabled: true,
  masterBridgeLiveEnabled: true, platformMasterBridgeConnectionId: null,
};
const core = { on: false, why: null, at: null, mode: "LIVE_TRADING", state: "OK" };
const broker = { id: 1, executionEnabled: true, maintenanceMode: false };
// tradingHalt projects on/why; getMyArming reads the row.
const arming = { on: false, why: null, isArmed: true, killSwitchEngaged: false, armedAt: null, killSwitchReason: null };
const access = {
  approvedForMasterLive: true, masterLiveStatus: "APPROVED", liveExecutionEnabled: true, liveConfirmationRequired: false,
  assignedLiveBridgeId: 7, allowedSymbols: ["EURUSD"], maxLot: 0.01, dailyLossLimitUsd: 10,
};
const rows: Record<string, unknown[]> = {
  global_trading_settings: [settings], safety_core: [core], broker_health_state: [broker],
  arx_live_arming: [arming], user_master_live_access: [access],
  users: [{ id: 5, role: "USER", isSystemUser: false, email: "t@example.invalid" }],
  virtual_trading_accounts: [{ status: "active", sharedMasterAccountId: 3 }],
};

const realDb = await import("@workspace/db");
const fake = createFakeDb(rows);
mock.module("@workspace/db", { namedExports: { ...realDb, db: { ...fake.db, execute: async () => ({ rows: [{ ok: 1 }] }) } } });
const realGate = await import("../../lib/mt5/userMasterLiveAccessGate.js");
mock.module("../../lib/mt5/userMasterLiveAccessGate.js", {
  namedExports: {
    ...realGate,
    loadAndEvaluateUserMasterLiveAccessGate: async () => ({
      decision: "PASS", access: { masterLiveStatus: "APPROVED", masterLiveTradingEnabled: true, scannerLiveEnabled: false },
    }),
  },
});

const summaryRouter = (await import("../meReadinessSummary.js")).default;
const liveRouter = (await import("../meLiveReadiness.js")).default;
const meLiveRouter = (await import("../meLive.js")).default;
const realConns = await import("../../lib/brokerHub/connections.js");
mock.module("../../lib/brokerHub/connections.js", {
  namedExports: {
    ...realConns,
    getUserActiveConnection: async () => ({ status: "connected", lastHeartbeat: new Date(Date.now() - 1_000), accountType: "live" }),
  },
});
mock.module("../meAccountShell.js", {
  namedExports: {
    computeAccountShell: async () => ({
      tradingMode: "LIVE", tradingStatus: "ACTIVE", notes: { sharedMasterAccountAssigned: true, needsReviewItems: 0 },
      allocation: {}, risk: {},
    }),
  },
});
const realDetect = await import("../../lib/mt5/currentConnectedBridgeDetector.js");
mock.module("../../lib/mt5/currentConnectedBridgeDetector.js", {
  namedExports: { ...realDetect, detectCurrentConnectedBridge: async () => ({ ok: false, primaryReason: "NONE", latestHint: null }) },
});
const realRecon = await import("../../lib/reconciliation/detect.js");
mock.module("../../lib/reconciliation/detect.js", {
  namedExports: { ...realRecon, aggregateReconciliationIssues: async () => ({ total: 0, complete: true, uncheckedTypes: [], truncated: false, truncatedTypes: [], truncatedSeverities: [] }) },
});
const unifiedRouter = (await import("../meUnifiedMode.js")).default;
const commandCenterRouter = (await import("../adminOperatorCommandCenter.js")).default;
const { evaluateUserReadiness } = await import("../../lib/userReadiness/engine.js");
const { buildApprovedTraderLiveState } = await import("../../lib/live/approvedTraderLiveState.js");
const { runPrecheck } = await import("../../lib/live/liveTestCycle.js");

type Json = Record<string, any>;
async function get(router: typeof summaryRouter, path: string): Promise<Json> {
  let body: Json = {};
  await withRouter(router, { id: 5, role: "USER" }, async (base) => {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 200);
    body = (await res.json()) as Json;
  });
  return body;
}
async function getAs(role: string, router: typeof summaryRouter, path: string): Promise<Json> {
  let body: Json = {};
  await withRouter(router, { id: 5, role }, async (base) => {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 200);
    body = (await res.json()) as Json;
  });
  return body;
}
const summary = () => get(summaryRouter, "/me/readiness/summary");
const live = () => get(liveRouter, "/me/live-readiness");
const state = () => buildApprovedTraderLiveState(5, { includeBridgeHeartbeat: false });
const precheck = async () => Object.fromEntries((await runPrecheck(5)).checks.map((c) => [c.key, c.ok]));

beforeEach(() => {
  Object.assign(settings, { liveBrokerExecutionArmed: true, emergencyKillSwitch: false, liveEnabled: true, platformMode: "LIVE" });
  rows["global_trading_settings"] = [settings];
  core.on = false;
  Object.assign(broker, { executionEnabled: true, maintenanceMode: false });
  Object.assign(arming, { on: false, isArmed: true, killSwitchEngaged: false });
});

async function assertHeld(code: string, reason: RegExp) {
  const s = await summary();
  assert.equal(s.plainEnglish.liveBrokerExecutionPossible, false);
  assert.notEqual(s.plainEnglish.headline, "Live trading is available for your account");
  assert.match(s.plainEnglish.primaryReason, reason);
  const l = await live();
  assert.equal(l.execution.ready, false);
  assert.equal(l.execution.blocked, true);
  const st = await state();
  assert.equal(st.executionReady, false);
  assert.equal(st.blockingReasonCode, code);
}

test("everything open: both routes, the shared state and the precheck say so", async () => {
  const s = await summary();
  assert.equal(s.plainEnglish.liveBrokerExecutionPossible, true);
  assert.equal(s.plainEnglish.headline, "Live trading is available for your account");
  assert.equal((await live()).execution.ready, true);
  const st = await state();
  assert.equal(st.blockingReasonCode, null);
  assert.equal(st.executionReady, true);
  const p = await precheck();
  assert.equal(p["master_switch_on"], true);
  assert.equal(p["live_venue_allows_entries"], true);
});

test("server env on, no operator arm: not available, and the precheck master switch fails", async () => {
  settings.liveBrokerExecutionArmed = false;
  await assertHeld("SERVER_LIVE_EXECUTION_OFF", /./);
  assert.equal((await precheck())["master_switch_on"], false);
});

test("platform emergency stop", async () => {
  settings.emergencyKillSwitch = true;
  await assertHeld("EMERGENCY_STOP_ACTIVE", /emergency stop/i);
  assert.equal((await precheck())["live_venue_allows_entries"], false);
});

test("safety-core kill switch", async () => {
  core.on = true;
  await assertHeld("SAFETY_CORE_KILL_SWITCH_ENGAGED", /./);
});

test("live venue switched off while the platform mode is LIVE", async () => {
  settings.liveEnabled = false;
  await assertHeld("LIVE_VENUE_CLOSED", /venue is switched off/);
});

test("broker execution disabled by the operator", async () => {
  broker.executionEnabled = false;
  await assertHeld("BROKER_CONTROLS_HOLD", /disabled by the operator/);
  assert.equal((await precheck())["live_venue_allows_entries"], false);
});

test("broker maintenance mode", async () => {
  broker.maintenanceMode = true;
  await assertHeld("BROKER_CONTROLS_HOLD", /maintenance mode/);
});

test("the trader's own kill switch and arming hold the summary too", async () => {
  Object.assign(arming, { on: true, killSwitchEngaged: true });
  assert.equal((await summary()).plainEnglish.liveBrokerExecutionPossible, false);
  Object.assign(arming, { on: false, killSwitchEngaged: false, isArmed: false });
  const s = await summary();
  assert.equal(s.plainEnglish.liveBrokerExecutionPossible, false);
  assert.equal(s.plainEnglish.headline, "Arm live trading to execute");
});

test("a missing settings row is not seeded by these reads, and is held", async () => {
  rows["global_trading_settings"] = [];
  const before = fake.inserts.length;
  assert.equal((await summary()).plainEnglish.liveBrokerExecutionPossible, false);
  assert.equal((await live()).execution.ready, false);
  assert.equal(fake.inserts.length, before);
});

test("the trade ticket's arming read reports the effective switch and the entry hold", async () => {
  const arm = () => get(meLiveRouter, "/me/live/arming");
  const open = await arm();
  assert.equal(open.liveBrokerExecutionEnabled, true);
  assert.deepEqual(open.liveEntryHold, { held: false, reasons: [] });
  settings.liveBrokerExecutionArmed = false;
  assert.equal((await arm()).liveBrokerExecutionEnabled, false, "server env on, no operator arm");
  settings.liveBrokerExecutionArmed = true;
  for (const hold of [() => { settings.emergencyKillSwitch = true; }, () => { core.on = true; }, () => { broker.maintenanceMode = true; }, () => { settings.liveEnabled = false; }]) {
    hold();
    const r = await arm();
    assert.equal(r.liveEntryHold.held, true);
    assert.ok(r.liveEntryHold.reasons.length > 0);
  }
});

test("ready_for_live needs the effective master switch, and says so when it is off", async () => {
  rows["user_readiness_state"] = [{
    userId: 5, accountMode: "USER_OWNED_MT5", tradingDisclaimerAcceptedAt: new Date(),
    liveAdminApproved: true, liveAdminRevokedAt: null, liveDisclosureAcceptedAt: new Date(),
  }];
  const SWITCH_OFF = /not switched on and armed by an operator/;
  const open = await evaluateUserReadiness(5);
  assert.equal(open.ready_for_live, true);
  assert.doesNotMatch(open.blockers.join(" "), SWITCH_OFF);
  settings.liveBrokerExecutionArmed = false;
  const held = await evaluateUserReadiness(5);
  assert.equal(held.ready_for_live, false);
  assert.match(held.blockers.join(" "), SWITCH_OFF);
  assert.equal(held.liveExecutionHardLockActive, false, "the hard-lock field still names stops only");
});

test("the operator command center reports the effective master switch", async () => {
  const cc = () => getAs("ADMIN", commandCenterRouter, "/admin/operator-command-center");
  const open = await cc();
  assert.equal(open.tradingMode.liveBrokerExecutionEnabled, true);
  assert.equal(open.tradingMode.modeLabel, "MASTER_BRIDGE_LIVE_ENABLED");
  settings.liveBrokerExecutionArmed = false;
  const off = await cc();
  assert.equal(off.tradingMode.liveBrokerExecutionEnabled, false);
  assert.notEqual(off.tradingMode.modeLabel, "MASTER_BRIDGE_LIVE_ENABLED");
  assert.equal(off.safetyControls.liveBrokerExecutionEnabled, false);
  assert.equal(off.safetyControls.liveExecutionHardLockActive, true);
});

test("the account mode says paused, not active, while new live orders are refused", async () => {
  const mode = () => get(unifiedRouter, "/me/account-mode");
  const open = await mode();
  assert.match(open.cleanUserMessage, /Live trading is active/);
  for (const hold of [() => { settings.emergencyKillSwitch = true; }, () => { broker.maintenanceMode = true; }, () => { core.on = true; }]) {
    hold();
    const m = await mode();
    assert.match(m.cleanUserMessage, /^Live trading is paused: new live orders are refused\. \S/);
    assert.equal(m.currentAccountMode, open.currentAccountMode);
    assert.equal(m.cleanBlockedReason, open.cleanBlockedReason);
    assert.equal(m.userCanManualTrade, open.userCanManualTrade, "can-trade flags are not changed by this");
  }
});
