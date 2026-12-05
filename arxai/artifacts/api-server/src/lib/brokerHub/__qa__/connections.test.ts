// Broker Hub connection store on a real database (Tier 1 finalization, item 1).
//
// Proves the one owner of mt5_connection:
//   - per-user reads never return another user's connection,
//   - token hashes never leave the hub (hasBridgeToken instead),
//   - the active / primary / live-bridge picks follow one rule each,
//   - bridge auth accepts the current token, the previous token only inside
//     its grace window, and nothing once the connection is revoked,
//   - operator rotation parks the old hash in SQL; revocation clears both.
//
// Run: pnpm --filter @workspace/api-server run test:broker-hub-connections

import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { inArray } from "drizzle-orm";
import { db, usersTable } from "@workspace/db";
import {
  createConnection, deleteFixtureConnections, findConnectionByBridgeTokenHash, getUserActiveConnection,
  getUserConnection, getUserLiveBridge, getUserLiveSnapshotMarkers, getUserPrimaryConnection, listConnections,
  listUserConnections, revokeBridgeToken, rotateBridgeToken, updateUserConnection,
} from "../connections.js";

const EMAILS = ["qa+broker-hub-a@arx.test", "qa+broker-hub-b@arx.test"];
let a = 0;
let b = 0;
const created: number[] = [];
const stamp = Date.now();
const hash = (s: string) => `qa_hash_${stamp}_${s}`;

async function cleanup(): Promise<void> {
  await deleteFixtureConnections(created.splice(0));
  const ids = (await db.select({ id: usersTable.id }).from(usersTable).where(inArray(usersTable.email, EMAILS))).map((u) => u.id);
  if (ids.length) {
    await deleteFixtureConnections((await listConnections({ userIds: ids })).map((c) => c.id));
    await db.delete(usersTable).where(inArray(usersTable.id, ids));
  }
}

async function conn(userId: number, over: Parameters<typeof createConnection>[0] = {}) {
  const c = await createConnection({ userId, connectionName: "qa", status: "connected", ...over });
  created.push(c.id);
  return c;
}

before(async () => {
  await cleanup();
  const rows = await db.insert(usersTable).values(EMAILS.map((email) => ({ email, name: "QA Hub", role: "USER", isSystemUser: true })))
    .returning({ id: usersTable.id });
  a = rows[0]!.id;
  b = rows[1]!.id;
});
beforeEach(async () => { await deleteFixtureConnections(created.splice(0)); });
after(cleanup);

test("per-user reads never return another user's connection", async () => {
  const mine = await conn(a);
  const theirs = await conn(b);
  assert.deepEqual((await listUserConnections(a)).map((c) => c.id), [mine.id]);
  assert.equal(await getUserConnection(a, theirs.id), null);
  assert.equal((await getUserConnection(b, theirs.id))?.id, theirs.id);
  assert.equal(await updateUserConnection(a, theirs.id, { connectionName: "hijack" }), null, "a write to another user's row is refused");
});

test("token hashes never leave the hub; presence is a boolean", async () => {
  const c = await conn(a, { apiKeyHash: hash("x"), previousApiKeyHash: hash("old") });
  const [read] = await listUserConnections(a);
  assert.equal(read!.id, c.id);
  assert.equal("apiKeyHash" in read!, false);
  assert.equal("previousApiKeyHash" in read!, false);
  assert.equal(read!.hasBridgeToken, true);
  await revokeBridgeToken(c.id, new Date());
  assert.equal((await getUserConnection(a, c.id))!.hasBridgeToken, false);
});

test("primary = first registered; active = freshest heartbeat among non-revoked; live = non-demo", async () => {
  const now = Date.now();
  const first = await conn(a, { accountType: "demo", lastHeartbeat: new Date(now - 60_000), apiKeyHash: hash("1") });
  const fresh = await conn(a, { accountType: "demo", lastHeartbeat: new Date(now - 1_000), apiKeyHash: hash("2") });
  const live = await conn(a, { accountType: "live", lastHeartbeat: new Date(now - 30_000), apiKeyHash: hash("3"),
    lastPositionsSnapshotAt: new Date(now - 5_000) });
  const never = await conn(a, { accountType: "live", lastHeartbeat: null, apiKeyHash: hash("4") });
  assert.equal((await getUserPrimaryConnection(a))?.id, first.id);
  assert.equal((await getUserActiveConnection(a))?.id, fresh.id, "a bridge that never beat does not win");
  assert.equal((await getUserLiveBridge(a))?.id, live.id);
  const markers = await getUserLiveSnapshotMarkers(a);
  assert.equal(markers.latestMs, now - 5_000);
  assert.equal(markers.forBridge(live.id), now - 5_000);
  assert.equal(markers.forBridge(never.id), null, "a live bridge that never swept answers null, not another bridge's sweep");
  await revokeBridgeToken(fresh.id, new Date());
  assert.equal((await getUserActiveConnection(a))?.id, live.id);
  assert.ok(never.id > 0);
});

test("a revoked first connection never answers for the one that replaced it", async () => {
  const removed = await conn(a, { accountType: "demo", lastHeartbeat: new Date(), apiKeyHash: hash("gone") });
  const kept = await conn(a, { accountType: "live", lastHeartbeat: new Date(Date.now() - 1_000), apiKeyHash: hash("kept") });
  assert.equal((await getUserPrimaryConnection(a))?.id, removed.id);
  await revokeBridgeToken(removed.id, new Date());
  const primary = await getUserPrimaryConnection(a);
  assert.equal(primary?.id, kept.id);
  assert.equal(primary?.accountType, "live");
  assert.equal((await getUserActiveConnection(a))?.id, kept.id);
  await revokeBridgeToken(kept.id, new Date());
  assert.equal(await getUserPrimaryConnection(a), null, "only revoked connections left = no connection");
});

test("no caller picks one user connection without excluding revoked ones", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const src = new URL("../../../", import.meta.url);
  const bad: string[] = [];
  for (const rel of readdirSync(src, { recursive: true }) as string[]) {
    if (!rel.endsWith(".ts") || rel.includes("__qa__") || rel.endsWith(".test.ts") || rel.startsWith("scripts/")) continue;
    const text = readFileSync(new URL(rel, src), "utf8");
    for (const m of text.matchAll(/listUserConnections\([^)]*limit:\s*1\b[^)]*\)/g)) {
      if (!/activeTokenOnly:\s*true/.test(m[0])) bad.push(`${rel}: ${m[0]}`);
    }
  }
  assert.deepEqual(bad, [], "use getUserPrimaryConnection / getUserActiveConnection");
});

test("bridge auth: current token, previous token only in grace, nothing once revoked", async () => {
  const c = await conn(a, { apiKeyHash: hash("cur") });
  assert.equal((await findConnectionByBridgeTokenHash(hash("cur")))?.via, "current");
  assert.equal(await findConnectionByBridgeTokenHash(hash("nope")), null);

  const now = new Date();
  await rotateBridgeToken(c.id, { hash: hash("new"), last4: "abcd", now, graceExpiry: new Date(now.getTime() + 60_000), adminId: null, reason: "qa rotation" });
  assert.equal((await findConnectionByBridgeTokenHash(hash("new")))?.via, "current");
  const grace = await findConnectionByBridgeTokenHash(hash("cur"));
  assert.equal(grace?.via, "previous_grace", "the old hash was parked in SQL");
  assert.equal(await findConnectionByBridgeTokenHash(hash("cur"), new Date(now.getTime() + 120_000)), null, "grace expired");

  await rotateBridgeToken(c.id, { hash: hash("newer"), last4: "efgh", now, graceExpiry: null, adminId: null, reason: "instant cutover" });
  assert.equal(await findConnectionByBridgeTokenHash(hash("new")), null, "no grace = instant cutover");

  await revokeBridgeToken(c.id, new Date());
  assert.equal(await findConnectionByBridgeTokenHash(hash("newer")), null);
});

test("operator listing filters by user, status, mode and id", async () => {
  const x = await conn(a, { mode: "LIVE", status: "ACTIVE" });
  await conn(b, { mode: "DEMO", status: "ACTIVE" });
  assert.deepEqual((await listConnections({ userIds: [a, b], modes: ["LIVE"] })).map((c) => c.id), [x.id]);
  assert.deepEqual((await listConnections({ connectionIds: [x.id] })).map((c) => c.id), [x.id]);
  assert.deepEqual(await listConnections({ userIds: [] }), []);
});
