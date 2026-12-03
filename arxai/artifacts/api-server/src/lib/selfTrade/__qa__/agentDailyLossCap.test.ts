// An agent's daily loss cap on a real database. Regressions: maxDailyLossUsd
// only halved the size near the cap and never stopped an entry, and a position
// the broker closed itself (a stop-out) counted as no loss, because its
// execution stays FILLED with no open row. Nothing here reaches a broker.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import {
  db, arxLivePositionsTable, selfTradeAgentExecutionsTable, selfTradeAgentsTable, usersTable,
} from "@workspace/db";
import { evaluateExecutionPermission, type ExecutionPermissionInput } from "@workspace/domain/self-trade";
import { computeAgentDailyPnlUsd } from "../executionGate.js";

const EMAIL = "qa+agent-loss-cap@arx.test";
let userId = 0;
let agentId = 0;
let seq = 0;
const NOW = new Date();

async function clean() {
  const [u] = await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, EMAIL));
  if (!u) return;
  await db.delete(arxLivePositionsTable).where(eq(arxLivePositionsTable.userId, u.id));
  for (const a of await db.select({ id: selfTradeAgentsTable.id }).from(selfTradeAgentsTable).where(eq(selfTradeAgentsTable.ownerId, u.id))) {
    await db.delete(selfTradeAgentExecutionsTable).where(eq(selfTradeAgentExecutionsTable.agentId, a.id));
    await db.delete(selfTradeAgentsTable).where(eq(selfTradeAgentsTable.id, a.id));
  }
  await db.delete(usersTable).where(eq(usersTable.id, u.id));
}
before(async () => {
  await clean();
  const [u] = await db.insert(usersTable).values({ email: EMAIL, name: "QA", role: "USER", isSystemUser: true }).returning({ id: usersTable.id });
  userId = u!.id;
  const [a] = await db.insert(selfTradeAgentsTable).values({ agentKey: "qa-loss-cap", name: "QA", profileTemplate: "BALANCED", ownerType: "USER", ownerId: userId,
    status: "ACTIVE", mode: "LIVE", autonomyLevel: 2 } as typeof selfTradeAgentsTable.$inferInsert).returning({ id: selfTradeAgentsTable.id });
  agentId = a!.id;
});
beforeEach(async () => {
  await db.delete(arxLivePositionsTable).where(eq(arxLivePositionsTable.userId, userId));
  await db.delete(selfTradeAgentExecutionsTable).where(eq(selfTradeAgentExecutionsTable.agentId, agentId));
});
after(clean);

async function execution(over: Record<string, unknown> = {}) {
  seq += 1;
  await db.insert(selfTradeAgentExecutionsTable).values({
    agentId, agentKey: "qa-loss-cap", symbol: "EURUSD", side: "BUY", autonomyLevel: 2, mode: "LIVE", executingUserId: userId,
    intendedVolume: 0.1, idempotencyKey: `qa:${seq}`, status: "FILLED", commandId: `qa_cmd_${seq}`, brokerTicket: String(700000 + seq),
    fillPrice: 1.1, filledAt: NOW, ...over,
  } as typeof selfTradeAgentExecutionsTable.$inferInsert);
  return { commandId: `qa_cmd_${seq}`, ticket: String(700000 + seq) };
}
async function position(e: { commandId: string; ticket: string }, over: Record<string, unknown> = {}) {
  await db.insert(arxLivePositionsTable).values({
    userId, brokerTicket: e.ticket, sourceCommandId: e.commandId, symbol: "EURUSD", side: "BUY", volume: 0.1, entryPrice: 1.1,
    bridgeConnectionId: 1, openedAt: NOW, ...over,
  } as typeof arxLivePositionsTable.$inferInsert);
}
const daily = () => computeAgentDailyPnlUsd(agentId, userId, NOW);

test("a stop-out the agent did not close itself counts as a loss", async () => {
  await position(await execution(), { floatingPl: -120, closedAt: NOW });
  assert.deepEqual(await daily(), { dailyPnlUsd: -120, dailyPnlComplete: true, openPositionsCount: 0 });
});

test("open, agent-closed and broker-closed P/L add up once each", async () => {
  await execution({ status: "CLOSED", realizedPnl: -10, closedAt: NOW });
  await position(await execution(), { floatingPl: -20 });
  await position(await execution(), { floatingPl: -30, closedAt: NOW });
  assert.deepEqual(await daily(), { dailyPnlUsd: -60, dailyPnlComplete: true, openPositionsCount: 1 });
});

test("another account's position under the same ticket is not this agent's loss", async () => {
  const e = await execution();
  await position(e, { floatingPl: -5, closedAt: NOW });
  await position({ commandId: "someone_else", ticket: e.ticket }, { floatingPl: -900, closedAt: NOW, bridgeConnectionId: 2, accountLogin: "other", brokerServer: "other" })
    .catch(() => undefined); // refused outright while a ticket is unique per trader
  assert.equal((await daily()).dailyPnlUsd, -5);
});

test("yesterday's close is not today's loss", async () => {
  await position(await execution(), { floatingPl: -99, closedAt: new Date(NOW.getTime() - 2 * 86_400_000) });
  assert.equal((await daily()).dailyPnlUsd, 0);
});

test("P/L that is not recorded makes the day incomplete, never zero", async () => {
  await execution({ status: "CLOSED", realizedPnl: null, closedAt: NOW });
  assert.equal((await daily()).dailyPnlComplete, false);
  await db.delete(selfTradeAgentExecutionsTable).where(eq(selfTradeAgentExecutionsTable.agentId, agentId));
  await position(await execution(), { floatingPl: null, closedAt: NOW });
  assert.equal((await daily()).dailyPnlComplete, false);
  await db.delete(selfTradeAgentExecutionsTable).where(eq(selfTradeAgentExecutionsTable.agentId, agentId));
  await execution(); // filled, position not reported yet
  assert.equal((await daily()).dailyPnlComplete, false);
});

const permission = (over: Partial<ExecutionPermissionInput>) => evaluateExecutionPermission({
  agentStatus: "ACTIVE", agentMode: "LIVE", autonomyLevel: 2, outcome: "APPROVED", thesis: { side: "BUY" } as never, setupExpiresAt: null,
  funded: true, governor: { status: "PAPER_ALLOWED", hardBlocks: [] } as never, handshake: { ready: true, degraded: [], blocked: [] },
  quota: { dailyMinTrades: 0, effectiveMaxTrades: 5, tradesTakenToday: 0, remainingToMax: 5, belowDailyMinimum: false, baseReached: false, hardCapReached: false },
  killEngaged: false, openPositionsCount: 0, maxConcurrentPositions: 1, executingUserId: 1, hasMasterLiveAccess: true, now: NOW.getTime(), ...over,
});

test("the daily loss cap blocks new entries at the cap and when P/L is unknown", () => {
  assert.equal(permission({ dailyPnlUsd: -99.99, maxDailyLossUsd: 100 }).blockCode, null);
  assert.equal(permission({ dailyPnlUsd: -100, maxDailyLossUsd: 100 }).blockCode, "DAILY_LOSS_CAP");
  assert.equal(permission({ dailyPnlUsd: null, maxDailyLossUsd: 100 }).blockCode, "DAILY_PNL_UNKNOWN");
  assert.equal(permission({ dailyPnlUsd: null, maxDailyLossUsd: 0 }).blockCode, null, "0 is no cap");
  assert.equal(permission({ dailyPnlUsd: -500, maxDailyLossUsd: 100, agentMode: "SHADOW" }).permitted, false);
});
