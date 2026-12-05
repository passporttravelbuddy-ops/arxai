// POST /admin/live-shared/arm-live-execution must refuse while EITHER
// install-wide stop is engaged: the platform emergency stop
// (global_trading_settings.emergency_kill_switch) or the safety-core kill
// switch (safety_core.kill_switch_engaged). Dispatch already refuses on both;
// before this test the arm handler checked only the emergency stop, so an
// operator could arm live during a safety-core stop and live would start on
// that arm the moment the safety core was reset.
//
// The real route runs against a disposable PostgreSQL (DATABASE_URL). With no
// bridge rows, a request that passes the stop check stops next at
// NO_LIVE_BRIDGE_DETECTED, which is how the "released" case proves the stop
// check does not over-refuse. The arm columns are read back to prove nothing
// was armed.
//
// Run (disposable DB only): node --import tsx --test --test-force-exit \
//        src/routes/__qa__/armLiveRefusesEitherStop.test.ts

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { asc } from "drizzle-orm";
import { db, globalTradingSettingsTable, safetyCoreTable } from "@workspace/db";

const { default: express } = await import("express");
const { default: router } = await import("../adminLiveSharedReadiness.js");

let server: Server;
let base = "";

before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { authUser: unknown }).authUser = { id: 1, role: "ADMIN" };
    next();
  });
  app.use("/api", router);
  server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await db.delete(safetyCoreTable);
  await db.delete(globalTradingSettingsTable);
  await db.insert(globalTradingSettingsTable).values({});
  await db.insert(safetyCoreTable).values({});
});

after(async () => {
  await new Promise<void>((r) => server.close(() => r()));
});

async function setStops(emergency: boolean, safetyCore: boolean): Promise<void> {
  await db.update(globalTradingSettingsTable).set({
    emergencyKillSwitch: emergency, killSwitchReason: emergency ? "drill" : null,
    liveBrokerExecutionArmed: false,
  });
  await db.update(safetyCoreTable).set({
    killSwitchEngaged: safetyCore, killSwitchReason: safetyCore ? "core drill" : null,
  });
}

async function arm(): Promise<{ status: number; body: Record<string, unknown> }> {
  const r = await fetch(`${base}/api/admin/live-shared/arm-live-execution`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }),
  });
  return { status: r.status, body: await r.json() as Record<string, unknown> };
}

async function armedNow(): Promise<boolean> {
  const rows = await db.select({ a: globalTradingSettingsTable.liveBrokerExecutionArmed })
    .from(globalTradingSettingsTable).orderBy(asc(globalTradingSettingsTable.id));
  return rows.some((r) => r.a === true);
}

test("safety-core kill switch engaged, emergency stop released: arming is refused and nothing is armed", async () => {
  await setStops(false, true);
  const r = await arm();
  assert.equal(r.status, 409);
  assert.equal(r.body["error"], "KILL_SWITCH_ACTIVE");
  assert.deepEqual(r.body["platformStopSources"], ["safety_core_kill_switch"]);
  assert.match(String(r.body["detail"]), /safety-core kill switch is engaged/);
  assert.equal(await armedNow(), false);
});

test("emergency stop engaged: arming is refused (unchanged)", async () => {
  await setStops(true, false);
  const r = await arm();
  assert.equal(r.status, 409);
  assert.equal(r.body["error"], "KILL_SWITCH_ACTIVE");
  assert.deepEqual(r.body["platformStopSources"], ["platform_emergency_stop"]);
  assert.equal(await armedNow(), false);
});

test("both stops released: the stop check passes and the next precondition decides", async () => {
  await setStops(false, false);
  const r = await arm();
  assert.equal(r.status, 409);
  assert.equal(r.body["error"], "NO_LIVE_BRIDGE_DETECTED", "with no bridge the handler stops at the bridge check, not the stop check");
  assert.equal(await armedNow(), false);
});
