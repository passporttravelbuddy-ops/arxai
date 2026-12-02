// Broker-side stop-loss close verifier (roadmap 2026-12-02, B4). READ-ONLY.
//
// After the owner lets a DEMO position's stop loss hit on the broker, this
// checks what ARX recorded for that ticket:
//   1. the position was stamped closed by the broker-absence reconcile
//      (reconcileState RECONCILED_BROKER_ABSENT), not left open;
//   2. the broker's realised P&L for it is available from DEAL_HISTORY
//      receipts, with no contradictory receipt;
//   3. the exit price against the stop (slippage evidence for roadmap C3).
// It places, modifies and closes nothing, and writes nothing.
//
//   pnpm --filter @workspace/api-server run verify:broker-sl-close -- \
//     --user-id <demo user id> --ticket <broker position ticket> [--json out.json]
//
// Exit 0 = PASS, 1 = FAIL (the report says which check), 2 = bad arguments.

import { writeFileSync } from "node:fs";
import { and, desc, eq } from "drizzle-orm";
import { arxLivePositionsTable, db } from "@workspace/db";
import {
  readPositionDealReceipts,
  summarizeBrokerCloseDeals,
  type BrokerCloseRealisedPnl,
} from "../lib/live/brokerCloseRealisedPnl.js";

export interface ClosedPositionFacts {
  symbol: string;
  side: string;
  stopLoss: number | null;
  closedAt: string | null;
  reconcileState: string | null;
  reconcileReason: string | null;
}

export interface SlCloseCheck { id: string; ok: boolean; detail: string }

/** Pure verdict over what ARX recorded. */
export function slCloseChecks(pos: ClosedPositionFacts | null, pnl: BrokerCloseRealisedPnl): SlCloseCheck[] {
  if (!pos) return [{ id: "position_found", ok: false, detail: "No ARX live position with this ticket for this user." }];
  const checks: SlCloseCheck[] = [
    { id: "position_found", ok: true, detail: `${pos.symbol} ${pos.side}, stop ${pos.stopLoss ?? "none"}` },
    {
      id: "reconciled_broker_close",
      ok: pos.closedAt != null && pos.reconcileState === "RECONCILED_BROKER_ABSENT",
      detail: pos.closedAt == null
        ? "Still open in ARX: the broker-absence reconcile has not stamped it. It writes only when BROKER_ABSENCE_AUTO_RECONCILE_ENABLED=true in the server environment, after 3 complete snapshots without the ticket over at least 2 minutes."
        : `closedAt ${pos.closedAt}, reconcileState ${pos.reconcileState ?? "null (closed by an ARX command, not broker-side)"}${pos.reconcileReason ? `, reason: ${pos.reconcileReason}` : ""}`,
    },
    {
      id: "realised_pnl_from_broker",
      ok: pnl.status === "measured",
      detail: pnl.status === "measured"
        ? `net ${pnl.net} (gross ${pnl.grossProfit}, commission ${pnl.commission}, swap ${pnl.swap}) over ${pnl.deals} deal(s)${pnl.missingCosts.length ? `; not reported: ${pnl.missingCosts.join(", ")}` : ""}`
        : pnl.reason,
    },
  ];
  if (pnl.status === "measured" && pos.stopLoss != null) {
    checks.push({
      id: "exit_vs_stop",
      ok: true, // reported, not judged: slippage evidence for C3
      detail: `last deal price ${pnl.lastDealPrice} vs stop ${pos.stopLoss} (difference ${Math.round((pnl.lastDealPrice - pos.stopLoss) * 1e6) / 1e6})`,
    });
  }
  return checks;
}

export function parseVerifyArgs(argv: string[]): { userId: number; ticket: string; json: string | null } | string {
  const val = (k: string) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] ?? null : null);
  const userId = Number(val("--user-id"));
  const ticket = val("--ticket")?.trim() ?? "";
  if (!Number.isInteger(userId) || userId <= 0) return "Name the demo user with --user-id <id>.";
  if (!/^\d{1,32}$/.test(ticket)) return "Name the broker position ticket with --ticket <digits>.";
  return { userId, ticket, json: val("--json") };
}

async function main(): Promise<void> {
  const args = parseVerifyArgs(process.argv.slice(2));
  if (typeof args === "string") { console.error(args); process.exit(2); }
  const [row] = await db.select().from(arxLivePositionsTable)
    .where(and(eq(arxLivePositionsTable.userId, args.userId), eq(arxLivePositionsTable.brokerTicket, args.ticket)))
    .orderBy(desc(arxLivePositionsTable.id)).limit(1);
  const pnl = row?.bridgeConnectionId != null
    ? summarizeBrokerCloseDeals(await readPositionDealReceipts({ userId: args.userId, bridgeConnectionId: row.bridgeConnectionId, brokerTicket: args.ticket }))
    : summarizeBrokerCloseDeals([]);
  const facts: ClosedPositionFacts | null = row ? {
    symbol: row.symbol, side: row.side, stopLoss: row.stopLoss ?? null,
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
    reconcileState: row.reconcileState ?? null, reconcileReason: row.reconcileReason ?? null,
  } : null;
  const checks = slCloseChecks(facts, pnl);
  for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"}  ${c.id}: ${c.detail}`);
  const ok = checks.every((c) => c.ok);
  if (args.json) writeFileSync(args.json, JSON.stringify({ userId: args.userId, ticket: args.ticket, position: facts, realisedPnl: pnl, checks, ok }, null, 2));
  process.exit(ok ? 0 : 1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => { console.error("verify failed:", err instanceof Error ? err.message : err); process.exit(1); });
}
