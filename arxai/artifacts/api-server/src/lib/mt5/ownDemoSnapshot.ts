// A trader's own DEMO positions, from the full position list their EA posts
// every few seconds (POST /mt5/sync-positions; /mt5/sync-positions-per-user).
//
// Tracks, refreshes and closes only rows that belong to one of the trader's
// own governed demo orders on the reporting account. Records what the broker
// reports; it never sends a broker command. A live or unknown account type is
// never recorded as demo.

import { and, eq, inArray } from "drizzle-orm";
import { db, mt5DemoCommandsTable, positionEventsTable } from "@workspace/db";
import { demoPositionColumns, demoPositionLedger } from "../positions/ledger.js";
import { connectionAccount, demoCommandAccount, sameBrokerAccountRef, type BrokerAccountRef } from "../positions/ticketAccount.js";
import { classifyHeartbeatAt, heartbeatIsOnline } from "../brokerHub/freshness.js";
import { logger } from "../logger.js";
import { remainingLots } from "../positionGuardian/reconcile.js";
import { applyOwnPositionSnapshot, recordDemoPositionGone } from "./executionReconciler.js";

export type ReportedPosition = Parameters<typeof applyOwnPositionSnapshot>[1][number];

/** The fields of a bridge connection this needs. */
export interface DemoSnapshotConnection {
  id: number;
  userId: number | null;
  accountType?: string | null;
  accountNumber?: string | null;
  brokerName?: string | null;
  lastHeartbeat?: Date | string | null;
  capabilities?: unknown;
}

/** Same evidence the LIVE broker-absence rule asks for (live/brokerAbsencePolicy.ts). */
export const DEMO_ABSENCE_POLICY = { requiredReliableAbsences: 3, minimumAbsentAgeMs: 120_000 } as const;

const DEMO_ENTRY_TYPES = ["PLACE_MARKET_ORDER", "PLACE_PENDING_ORDER"];
const LOT_EPS = 1e-6;

export function isExplicitDemo(conn: Pick<DemoSnapshotConnection, "accountType">): boolean {
  return conn.accountType === "demo" || conn.accountType === "contest";
}

// Consecutive absences, per connection and row. In memory on purpose: a
// restart forgets the evidence and it is gathered again.
const absences = new Map<string, { count: number; firstAt: number }>();
export function resetDemoAbsenceForTests(): void { absences.clear(); }

/** Absence is evidence only while the terminal says it is connected to this account's broker. */
function absenceIsReliable(conn: DemoSnapshotConnection, now: Date): boolean {
  const inputs = (conn.capabilities as { eaInputs?: { terminalConnected?: unknown } } | null)?.eaInputs;
  const last = conn.lastHeartbeat == null ? null : new Date(conn.lastHeartbeat);
  return inputs?.terminalConnected === true
    && typeof conn.accountNumber === "string" && conn.accountNumber.trim() !== ""
    && heartbeatIsOnline(classifyHeartbeatAt(last, now.getTime()));
}

export interface OwnDemoSnapshotResult { tracked: boolean; refreshed: number; closed: number }

export async function ingestOwnDemoSnapshot(
  conn: DemoSnapshotConnection, positions: ReportedPosition[], now = new Date(),
): Promise<OwnDemoSnapshotResult> {
  if (conn.userId == null || !isExplicitDemo(conn)) return { tracked: false, refreshed: 0, closed: 0 };
  const account = connectionAccount(conn);
  const refreshed = await applyOwnPositionSnapshot(conn.userId, positions, now, account);
  const closed = await closeAbsentRows(conn, conn.userId, account, new Set(positions.map((p) => String(p.ticket))), now);
  return { tracked: true, refreshed, closed };
}

async function closeAbsentRows(
  conn: DemoSnapshotConnection, userId: number, account: BrokerAccountRef, reported: Set<string>, now: Date,
): Promise<number> {
  const open = (await demoPositionLedger.select(
    { id: demoPositionColumns.id, ticket: demoPositionColumns.brokerPositionId, status: demoPositionColumns.status,
      profit: demoPositionColumns.unrealizedProfitLoss, syncedAt: demoPositionColumns.lastSyncedAt },
    { where: eq(demoPositionColumns.userId, userId) },
  )).filter((r): r is typeof r & { ticket: string } => !!r.ticket && r.status !== "CLOSED");
  for (const r of open) if (reported.has(r.ticket)) absences.delete(`${conn.id}:${r.id}`);
  const missing = open.filter((r) => !reported.has(r.ticket));
  if (missing.length === 0 || !absenceIsReliable(conn, now)) return 0;

  const tickets = missing.map((r) => r.ticket);
  const entries = await db.select().from(mt5DemoCommandsTable).where(and(
    eq(mt5DemoCommandsTable.userId, userId), eq(mt5DemoCommandsTable.status, "FILLED_DEMO"),
    inArray(mt5DemoCommandsTable.commandType, DEMO_ENTRY_TYPES), inArray(mt5DemoCommandsTable.brokerTicket, tickets),
  ));
  const closes = await filledDemoCloses(userId, account);
  let closed = 0;
  for (const row of missing) {
    // Only a row one governed order on THIS account opened. Two that could have
    // opened it are not judged.
    const own = entries.filter((e) => e.brokerTicket === row.ticket);
    if (own.length === 0 || own.some((e) => sameBrokerAccountRef(demoCommandAccount(e), account) !== true)) continue;
    const entry = own.reduce((a, b) => (a.id > b.id ? a : b));
    // The fill must be older than this list, or the list may predate it.
    if (entry.filledAt == null || entry.filledAt.getTime() >= now.getTime()) continue;

    const taken = closes.filter((c) => c.ticket === row.ticket && c.at != null && c.at.getTime() < now.getTime());
    const filledLots = entry.fillVolume ?? lotOf(entry.payload) ?? 0;
    const arxClosed = taken.length > 0 && remainingLots(filledLots, taken.map((c) => c.lots)) <= LOT_EPS;

    const key = `${conn.id}:${row.id}`;
    const seen = absences.get(key) ?? { count: 0, firstAt: now.getTime() };
    seen.count += 1;
    absences.set(key, seen);
    const enough = seen.count >= DEMO_ABSENCE_POLICY.requiredReliableAbsences
      && now.getTime() - seen.firstAt >= DEMO_ABSENCE_POLICY.minimumAbsentAgeMs;
    if (!arxClosed && !enough) continue;

    // The broker no longer holds it. How and at what price it ended is not in
    // the list, so no realized result is written.
    await recordDemoPositionGone(userId, row.id, now);
    absences.delete(key);
    closed += 1;
    await appendPositionEvent(userId, row.id, arxClosed ? "CLOSED" : "BROKER_ABSENT", arxClosed
      ? "Closed: the ARX close filled and the broker no longer lists the position."
      : `Closed: absent from ${seen.count} position lists in a row from a connected terminal. The closing price was not reported.`,
      // What the broker last said it was worth: the risk count's evidence, not a result.
      { lastReportedProfit: row.profit, lastReportedAt: row.syncedAt?.toISOString() ?? null });
  }
  return closed;
}

const lotOf = (payload: unknown): number | null => {
  const v = Number((payload as Record<string, unknown> | null)?.["lotSize"]);
  return Number.isFinite(v) && v > 0 ? v : null;
};

/** The trader's filled demo closes on this account, by position ticket. */
export async function filledDemoCloses(userId: number, account: BrokerAccountRef) {
  const rows = await db.select().from(mt5DemoCommandsTable).where(and(
    eq(mt5DemoCommandsTable.userId, userId), eq(mt5DemoCommandsTable.status, "FILLED_DEMO"),
    eq(mt5DemoCommandsTable.commandType, "CLOSE_POSITION"),
  ));
  return rows.filter((c) => sameBrokerAccountRef(demoCommandAccount(c), account) !== false).map((c) => {
    const p = (c.payload ?? {}) as Record<string, unknown>;
    return { ticket: String(p["ticket"] ?? p["positionTicket"] ?? ""), lots: c.fillVolume ?? lotOf(p), at: c.filledAt };
  });
}

export async function appendPositionEvent(userId: number, livePositionId: number, eventType: string, message: string, newValue: Record<string, unknown> | null = null): Promise<void> {
  try {
    await db.insert(positionEventsTable).values({ userId, livePositionId, eventType, severity: "INFO", message, newValue });
  } catch (err) {
    logger.warn({ err, livePositionId, eventType }, "demo position event write failed");
  }
}
