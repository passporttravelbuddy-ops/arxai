// Unit tests for the live open-position freshness/visibility classifier. Run via:
//   node --import tsx --test src/lib/live/__qa__/positionFreshness.test.ts
// (wired as `pnpm --filter @workspace/api-server run test:position-freshness`)
//
// SAFETY INVARIANT under test: a stale `lastSyncedAt` on its own NEVER hides a
// real open position. A stale/missing row is broker-confirmed-absent (hideable)
// ONLY when we ALSO have a reliable recent COMPLETE snapshot — which is now the
// per-bridge `last_positions_snapshot_at` marker (stamped on EVERY ingest,
// including an empty/flat book), NOT the newest row timestamp. This keeps real
// synthetic-index (V75/V25) positions visible while an EA snapshot is merely
// lagging, while still letting a genuinely flat broker clear closed rows.

import { test } from "node:test";
import assert from "node:assert/strict";
import { isSnapshotReliable, classifyRow } from "../positionFreshness.js";

const NOW = 1_000_000_000_000;
const WINDOW = 90_000;

test("isSnapshotReliable: recent marker => reliable; stale/missing => not", () => {
  assert.equal(isSnapshotReliable(NOW - 1_000, WINDOW, NOW), true);
  assert.equal(isSnapshotReliable(NOW - WINDOW, WINDOW, NOW), true); // exactly at edge
  assert.equal(isSnapshotReliable(NOW - WINDOW - 1, WINDOW, NOW), false);
  assert.equal(isSnapshotReliable(null, WINDOW, NOW), false);
});

test("fresh row is always broker-confirmed and never absent", () => {
  const cls = classifyRow(NOW - 5_000, { windowMs: WINDOW, now: NOW, snapshotReliable: true });
  assert.equal(cls.freshness, "FRESH");
  assert.equal(cls.confirmation, "BROKER_CONFIRMED");
  assert.equal(cls.brokerConfirmedAbsent, false);
});

test("FLAT-BROKER: empty snapshot marker is fresh => stale row is broker-confirmed-absent (hidden)", () => {
  // Broker went flat: EA pushed an empty list, marker is fresh, but this row's
  // own lastSyncedAt has aged past the window (never re-stamped). It is genuinely
  // gone and must be hidden — the regression this fix closes.
  const cls = classifyRow(NOW - WINDOW - 10_000, { windowMs: WINDOW, now: NOW, snapshotReliable: true });
  assert.equal(cls.freshness, "STALE");
  assert.equal(cls.brokerConfirmedAbsent, true);
});

test("DELAYED/OFFLINE: marker stale => stale row STAYS VISIBLE pending confirmation", () => {
  // No reliable recent sweep. A real V75 position whose row aged out must NOT be
  // hidden — keep it visible and flag confirmation pending.
  const cls = classifyRow(NOW - WINDOW - 10_000, { windowMs: WINDOW, now: NOW, snapshotReliable: false });
  assert.equal(cls.freshness, "STALE");
  assert.equal(cls.confirmation, "BROKER_CONFIRMATION_PENDING");
  assert.equal(cls.brokerConfirmedAbsent, false);
});

test("MISSING row (never synced) is only absent under a reliable snapshot", () => {
  const reliable = classifyRow(null, { windowMs: WINDOW, now: NOW, snapshotReliable: true });
  assert.equal(reliable.freshness, "MISSING");
  assert.equal(reliable.brokerConfirmedAbsent, true);

  const unreliable = classifyRow(null, { windowMs: WINDOW, now: NOW, snapshotReliable: false });
  assert.equal(unreliable.freshness, "MISSING");
  assert.equal(unreliable.brokerConfirmedAbsent, false);
});

// ── Two live accounts: one account's sweep never speaks for the other ──────
process.env["DATABASE_URL"] ??= "postgres://user:pass@127.0.0.1:1/nonexistent";
// Imported inside each test: a top-level await here lets --test-force-exit end
// the file before the tests below are registered.
const load = async () => ({
  ...(await import("../../brokerHub/connections.js")), ...(await import("../liveAccountSnapshot.js")),
});
const bridge = (id: number, markerMs: number | null, over: Record<string, unknown> = {}) =>
  ({ id, status: "connected", accountType: "live", lastPositionsSnapshotAt: markerMs == null ? null : new Date(markerMs), ...over }) as never;
const row = (id: number, bridgeConnectionId: number, lastSyncedAtMs: number) => ({
  id, brokerTicket: String(id), symbol: "EURUSD", side: "buy", volume: 0.1, entryPrice: 1.1, currentPrice: 1.1,
  floatingPl: -5, stopLoss: null, takeProfit: null, closedAt: null, reconcileState: null, lastSyncedAtMs, bridgeConnectionId,
});

test("markers: a live bridge answers for itself only; revoked, demo and unknown bridges use the newest live marker", async () => {
  const { liveSnapshotMarkers } = await load();
  const m = liveSnapshotMarkers([
    bridge(1, NOW - 1_000), bridge(2, NOW - 600_000), bridge(3, null),
    bridge(4, NOW, { status: "revoked" }), bridge(5, NOW, { accountType: "demo" }),
  ]);
  assert.equal(m.latestMs, NOW - 1_000);
  assert.equal(m.forBridge(1), NOW - 1_000);
  assert.equal(m.forBridge(2), NOW - 600_000);
  assert.equal(m.forBridge(3), null);
  for (const id of [4, 5, 99, null]) assert.equal(m.forBridge(id), NOW - 1_000);
  assert.equal(liveSnapshotMarkers([]).forBridge(1), null);
});

test("TWO ACCOUNTS: an online account's sweep never hides an offline account's open position", async () => {
  const { liveSnapshotMarkers, buildLiveAccountSnapshot } = await load();
  const m = liveSnapshotMarkers([bridge(1, NOW - 1_000), bridge(2, NOW - 600_000)]);
  const rows = [row(10, 1, NOW - 600_000), row(20, 2, NOW - 600_000)];
  const base = { userId: 1, accountMode: "LIVE_SHARED" as never, rows, now: NOW };
  const ids = (s: { positions: Array<{ brokerTicket?: unknown }> }) => JSON.stringify(s.positions);
  const snap = buildLiveAccountSnapshot({ ...base, snapshotMarkerForBridge: m.forBridge });
  assert.equal(snap.openPositionsCount, 1, "bridge 1's swept-out row is absent; bridge 2's row stays");
  assert.match(ids(snap as never), /20/);
  // The defect: one account-wide marker hid both.
  assert.equal(buildLiveAccountSnapshot({ ...base, lastPositionsSnapshotAtMs: m.latestMs }).openPositionsCount, 0);
});

test("the live position screens judge each row by its own bridge", async () => {
  const { readFileSync } = await import("node:fs");
  const src = (p: string) => readFileSync(new URL(`../../../routes/${p}`, import.meta.url), "utf8");
  const meLive = src("meLive.ts"), account = src("meLiveAccount.ts");
  assert.equal(meLive.match(/snapshotMarkerForBridge: markers\.forBridge/g)?.length, 2);
  for (const s of [meLive, account]) {
    assert.match(s, /markers\.forBridge\((r|p)\.bridgeConnectionId\)/);
    assert.doesNotMatch(s, /getUserLiveSnapshotMarkerMs/);
  }
});
