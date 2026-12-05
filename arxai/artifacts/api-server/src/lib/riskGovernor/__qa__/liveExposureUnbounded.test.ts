// Risk Governor (LIVE): what may still execute at the broker counts as
// pending exposure for as long as it may (2026-12-05, closing the "known
// limits" #187 left).
//
// Before:
//   - a placement whose outcome is unknown (LIVE_UNKNOWN /
//     LIVE_RECONCILIATION_REQUIRED: it may have executed) counted only for
//     30 minutes after it was created, although the exposure reservation
//     holds it until the reconciler settles it;
//   - a resting pending order counted only if it was placed in the last 30
//     days and among the newest 200, although a good-till-cancelled order can
//     rest for months.
//
// Needs a real PostgreSQL (DATABASE_URL); the REAL fact loader runs.
// Run: pnpm --filter @workspace/api-server run test:risk-governor-broker-activity
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { arxLiveCommandsTable, db, usersTable } from "@workspace/db";
import { buildRiskContext } from "../enforce.js";
import { listMyLivePendingOrders } from "../../live/livePendingOrders.js";
import type { TradeIntent } from "../preTrade.js";

const EMAIL = "qa+governor-live-exposure@arx.test";
let userId = 0;
const NOW = new Date();
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function clear(): Promise<void> {
  const users = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, EMAIL));
  for (const u of users) {
    await db.delete(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.userId, u.id));
    await db.delete(usersTable).where(eq(usersTable.id, u.id));
  }
}
before(async () => {
  await clear();
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: "QA governor exposure", role: "USER", isSystemUser: true }).returning({ id: usersTable.id });
  userId = u!.id;
});
after(clear);

const command = (commandId: string, over: Partial<typeof arxLiveCommandsTable.$inferInsert>) => ({
  commandId, userId, commandType: "PLACE_LIVE_MARKET_ORDER", status: "LIVE_UNKNOWN", symbol: "EURUSD", side: "BUY",
  orderType: "MARKET_BUY", requestedVolume: 0.1, stopLoss: 1.09, takeProfit: 1.12, sourcePage: "LIVE_TRADE_TICKET", ...over,
});
const pending = (commandId: string, ticket: string, createdAt: Date) => command(commandId, {
  commandType: "PLACE_LIVE_PENDING_ORDER", status: "LIVE_ACKNOWLEDGED", orderType: "BUY_LIMIT", brokerTicket: ticket,
  payload: { price: 1.095 }, createdAt,
});
const intent = (): TradeIntent => ({ userId, venue: "LIVE", origin: "manual", action: "OPEN", symbol: "GBPUSD", side: "BUY", lots: 0.1, stopLoss: 1.25, takeProfit: 1.3 });
const inFlightRefs = async () => (await buildRiskContext(intent(), { facts: { now: NOW, quote: null } })).inFlight.map((f) => f.ref).sort();

test("an unknown outcome counts however old it is; a settled one does not", async () => {
  await db.delete(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.userId, userId));
  await db.insert(arxLiveCommandsTable).values([
    command("qa-unknown-2h", { status: "LIVE_UNKNOWN", createdAt: ago(2 * HOUR) }),
    command("qa-recon-3d", { status: "LIVE_RECONCILIATION_REQUIRED", createdAt: ago(3 * DAY) }),
    command("qa-rejected", { status: "LIVE_REJECTED", createdAt: ago(2 * HOUR) }),
    command("qa-stale-draft", { status: "USER_CONFIRMATION_REQUIRED", createdAt: ago(2 * HOUR) }),
  ]);
  assert.deepEqual(await inFlightRefs(), ["live_command:qa-recon-3d", "live_command:qa-unknown-2h"]);
});

test("a resting pending order placed 40 days ago still counts, and so does every one past the newest 200", async () => {
  await db.delete(arxLiveCommandsTable).where(eq(arxLiveCommandsTable.userId, userId));
  await db.insert(arxLiveCommandsTable).values(pending("qa-gtc-40d", "990001", ago(40 * DAY)));
  await db.insert(arxLiveCommandsTable).values(Array.from({ length: 205 }, (_, i) => pending(`qa-p-${i}`, String(991000 + i), ago(HOUR + i * 1000))));
  const refs = await inFlightRefs();
  assert.equal(refs.length, 206);
  assert.ok(refs.includes("live_command:qa-gtc-40d"));
  const shown = await listMyLivePendingOrders(userId, NOW.getTime());
  assert.equal(shown.length, 206, "the trader's list shows every order the governor counts");
});
