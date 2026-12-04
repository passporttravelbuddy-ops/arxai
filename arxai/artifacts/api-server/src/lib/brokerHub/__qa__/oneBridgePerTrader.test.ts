// One bridge per trader (owner decision 2026-12-04), on a real database.
//
// Proves:
//   - a trader cannot create a second connection while one is active,
//   - removing (revoking) the connection frees the slot,
//   - re-issuing a token on a revoked connection is refused while another is
//     active, and allowed on the trader's one connection,
//   - two simultaneous creates leave exactly one connection,
//   - operators (ADMIN / OWNER) are exempt (platform master bridges),
//   - the route answers 409 ONE_BRIDGE_PER_TRADER with a plain message,
//   - nothing in the app inserts a connection without the check.
//
// Run: pnpm --filter @workspace/api-server run test:broker-hub-connections

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { inArray } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";
import {
  createUserConnection, deleteFixtureConnections, listConnections, listUserConnections,
  reissueUserConnectionToken, revokeBridgeToken,
} from "../connections.js";
import { withRouter } from "../../../routes/__qa__/_fakeRouteDb.js";

const EMAILS = ["qa+one-bridge-trader@arx.test", "qa+one-bridge-admin@arx.test"];
let trader = 0;
let admin = 0;

async function cleanup(): Promise<void> {
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((u) => u.id);
  if (ids.length) {
    await deleteFixtureConnections((await listConnections({ userIds: ids })).map((c) => c.id));
    await db.delete(usersTable).where(inArray(usersTable.id, ids));
  }
}

const values = (userId: number, name = "qa") => ({ userId, connectionName: name, status: "waiting", mode: "MOCK" });
const asTrader = { operator: false };

before(async () => {
  await cleanup();
  const rows = await db.insert(usersTable).values([
    { email: EMAILS[0]!, name: "QA Trader", role: "USER", isSystemUser: true },
    { email: EMAILS[1]!, name: "QA Admin", role: "ADMIN", isSystemUser: true },
  ]).returning({ id: usersTable.id });
  trader = rows[0]!.id;
  admin = rows[1]!.id;
});
beforeEach(async () => {
  await deleteFixtureConnections((await listConnections({ userIds: [trader, admin] })).map((c) => c.id));
});
after(cleanup);

test("a trader gets one connection; a second is refused while the first is active", async () => {
  const first = await createUserConnection(values(trader, "first"), asTrader);
  assert.equal(first.ok, true);
  const second = await createUserConnection(values(trader, "second"), asTrader);
  assert.deepEqual(second, { ok: false, reason: "ONE_BRIDGE_PER_TRADER", activeConnectionId: first.ok ? first.connection.id : -1 });
  assert.equal((await listUserConnections(trader)).length, 1);
});

test("removing the connection frees the slot; the removed one cannot be brought back beside the new one", async () => {
  const first = await createUserConnection(values(trader, "first"), asTrader);
  assert.ok(first.ok);
  await revokeBridgeToken(first.connection.id, new Date());
  const second = await createUserConnection(values(trader, "second"), asTrader);
  assert.ok(second.ok, "a revoked connection does not hold the slot");

  const back = await reissueUserConnectionToken(trader, first.connection.id, { tokenRevokedAt: null, status: "waiting" }, asTrader);
  assert.deepEqual(back, { ok: false, reason: "ONE_BRIDGE_PER_TRADER", activeConnectionId: second.connection.id });

  const again = await reissueUserConnectionToken(trader, second.connection.id, { tokenLast4: "abcd" }, asTrader);
  assert.ok(again.ok, "re-issuing the token of the one active connection is allowed");
  assert.equal((await listUserConnections(trader, { activeTokenOnly: true })).length, 1);
});

test("re-issuing a revoked connection is allowed when it is the trader's only one", async () => {
  const only = await createUserConnection(values(trader), asTrader);
  assert.ok(only.ok);
  await revokeBridgeToken(only.connection.id, new Date());
  const back = await reissueUserConnectionToken(trader, only.connection.id, { tokenRevokedAt: null, status: "waiting" }, asTrader);
  assert.ok(back.ok);
  assert.equal(back.connection.tokenRevokedAt, null);
});

test("re-issuing someone else's connection is not found", async () => {
  const theirs = await createUserConnection(values(admin), { operator: true });
  assert.ok(theirs.ok);
  assert.deepEqual(await reissueUserConnectionToken(trader, theirs.connection.id, { tokenLast4: "zzzz" }, asTrader), { ok: false, reason: "NOT_FOUND" });
});

test("two simultaneous creates leave exactly one connection", async () => {
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) => createUserConnection(values(trader, `race${i}`), asTrader)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal((await listUserConnections(trader)).length, 1);
});

test("operators may hold several connections (platform master bridges)", async () => {
  for (const name of ["shared demo", "shared live", "master"]) {
    assert.ok((await createUserConnection(values(admin, name), { operator: true })).ok);
  }
  assert.equal((await listUserConnections(admin, { activeTokenOnly: true })).length, 3);
});

test("the route refuses a trader's second connection with 409 and a plain message; an admin is not refused", async () => {
  const router = (await import("../../../routes/meMt5Connections.js")).default;
  const post = async (user: { id: number; role: string }) => {
    let out = { status: 0, body: {} as Record<string, unknown> };
    await withRouter(router, user, async (base) => {
      const r = await fetch(`${base}/me/mt5-connections`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ connectionName: "qa" }),
      });
      out = { status: r.status, body: await r.json() as Record<string, unknown> };
    });
    return out;
  };
  const first = await post({ id: trader, role: "USER" });
  assert.equal(first.status, 201);
  assert.equal(typeof first.body["rawToken"], "string");
  const second = await post({ id: trader, role: "USER" });
  assert.equal(second.status, 409);
  assert.equal(second.body["error"], "ONE_BRIDGE_PER_TRADER");
  assert.equal(second.body["activeConnectionId"], first.body["id"]);
  assert.match(String(second.body["message"]), /A trader can have one/);
  assert.equal("rawToken" in second.body, false, "no token is issued on a refusal");
  assert.equal((await post({ id: admin, role: "ADMIN" })).status, 201);
  assert.equal((await post({ id: admin, role: "ADMIN" })).status, 201);
});

test("nothing in the app inserts a connection without the one-bridge check", () => {
  const src = new URL("../../../", import.meta.url);
  const bad: string[] = [];
  for (const rel of readdirSync(src, { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts") || rel.includes("__qa__") || rel.startsWith("scripts/") || rel === "lib/brokerHub/connections.ts") continue;
    if (/\bcreateConnection\s*\(/.test(readFileSync(new URL(rel, src), "utf8"))) bad.push(rel);
  }
  assert.deepEqual(bad, [], "use createUserConnection (QA fixture scripts under src/scripts may use createConnection)");
});
