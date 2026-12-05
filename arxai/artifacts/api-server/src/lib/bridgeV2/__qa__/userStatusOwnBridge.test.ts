// The trader's own Bridge v2 status reads the heartbeat of the trader's
// bridge (2026-12-05 Broker Hub read).
//
// Before: buildBridgeV2UserStatus read the latest HEARTBEAT only among rows
// with NO connection id. A real bridge always writes under its connection id,
// so the trader's card always said "Account: UNKNOWN".
//
// Needs a real PostgreSQL (DATABASE_URL). Rows are written for a test-only
// user id and removed.
// Run: pnpm --filter @workspace/api-server run test:broker-hub-connections
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { bridgeV2EventsTable, bridgeV2StreamStateTable, db } from "@workspace/db";
import { buildBridgeV2UserStatus } from "../status.js";

const USER = 880_951;
async function clear(): Promise<void> {
  await db.delete(bridgeV2EventsTable).where(eq(bridgeV2EventsTable.userId, USER));
  await db.delete(bridgeV2StreamStateTable).where(eq(bridgeV2StreamStateTable.userId, USER));
}
before(clear);
after(clear);

async function heartbeat(bridgeConnectionId: number | null, accountType: string, at: Date, seq: number): Promise<void> {
  await db.insert(bridgeV2EventsTable).values({
    userId: USER, bridgeConnectionId, protocolVersion: 2, messageType: "HEARTBEAT", streamKey: "hb", sequence: seq,
    idempotencyKey: `qa-hb-${bridgeConnectionId}-${seq}`, sequenceVerdict: "IN_ORDER", gapSize: 0, accepted: true,
    serverReceivedAtEpochMs: at.getTime(), payload: { accountType }, createdAt: at,
  });
  await db.insert(bridgeV2StreamStateTable).values({ userId: USER, bridgeConnectionId, messageType: "HEARTBEAT", streamKey: "hb", lastSequence: seq, lastEventAt: at })
    .onConflictDoUpdate({
      target: [bridgeV2StreamStateTable.userId, bridgeV2StreamStateTable.bridgeConnectionId, bridgeV2StreamStateTable.messageType, bridgeV2StreamStateTable.streamKey],
      set: { lastSequence: seq, lastEventAt: at },
    });
}

test("a bridge writing under its connection id: the trader sees its account type and heartbeat time", async () => {
  await clear();
  const at = new Date(Date.now() - 5_000);
  await heartbeat(41, "live", at, 1);
  const s = await buildBridgeV2UserStatus(USER);
  assert.equal(s.hasV2Bridge, true);
  assert.equal(s.accountType, "live");
  assert.equal(s.lastHeartbeatAt, at.toISOString());
  assert.equal(s.heartbeatFreshness, "fresh");
});

test("the bridge that spoke last answers, not an older one", async () => {
  await clear();
  await heartbeat(41, "demo", new Date(Date.now() - 3_600_000), 1);
  const recent = new Date(Date.now() - 2_000);
  await heartbeat(42, "live", recent, 1);
  const s = await buildBridgeV2UserStatus(USER);
  assert.equal(s.accountType, "live");
  assert.equal(s.lastHeartbeatAt, recent.toISOString());
});

test("no bridge: an honest empty status", async () => {
  await clear();
  const s = await buildBridgeV2UserStatus(USER);
  assert.equal(s.hasV2Bridge, false);
  assert.equal(s.accountType, null);
});
