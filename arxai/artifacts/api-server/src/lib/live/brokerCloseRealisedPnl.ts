// Realised P&L of a broker-side close, from the broker's own deal receipts
// (roadmap 2026-12-02, B4). READ-ONLY.
//
// The broker-absence reconcile (brokerAbsenceReconcileRunner) stamps a position
// closed when the broker stops reporting it (SL, TP, manual close, stop-out).
// It records WHEN, not HOW MUCH: arx_live_positions has no realised P&L column.
// The broker's figure arrives separately as bridge-v2 DEAL_HISTORY receipts
// (`profit` is the broker's realised P/L for that deal). This module joins the
// two for one position: every accepted receipt from the same user and bridge
// whose positionTicket is the position's broker ticket.
//
// Honesty rules:
//   - no receipt → "unknown" (never 0);
//   - the same dealTicket reported with different numbers → "contradictory";
//   - net = Σ(profit + commission + swap) over distinct deals; a missing
//     commission or swap counts as 0 but is listed in `missingCosts`.

import { and, eq, sql } from "drizzle-orm";
import { bridgeV2EventsTable, db } from "@workspace/db";
import { bridgeV2 } from "@workspace/domain";

export interface DealReceipt {
  dealTicket: string;
  positionTicket?: string | null;
  symbol: string;
  side: "BUY" | "SELL";
  volume: number;
  price: number;
  profit: number;
  commission?: number | null;
  swap?: number | null;
  closedAtEpochMs: number;
}

export type BrokerCloseRealisedPnl =
  | { status: "unknown"; reason: string; deals: 0 }
  | { status: "contradictory"; reason: string; deals: number; dealTickets: string[] }
  | {
      status: "measured";
      deals: number;
      dealTickets: string[];
      grossProfit: number;
      commission: number;
      swap: number;
      net: number;
      lastDealAtEpochMs: number;
      lastDealPrice: number;
      missingCosts: string[];
    };

const round = (n: number) => Math.round(n * 1e8) / 1e8;

/** Pure: summarise the deal receipts of ONE position. */
export function summarizeBrokerCloseDeals(receipts: readonly DealReceipt[]): BrokerCloseRealisedPnl {
  if (receipts.length === 0) {
    return { status: "unknown", reason: "No DEAL_HISTORY receipt for this position. The EA may not send deal history, or it has not arrived yet.", deals: 0 };
  }
  const byTicket = new Map<string, DealReceipt>();
  const conflicting = new Set<string>();
  const sig = (d: DealReceipt) => JSON.stringify([d.profit, d.commission ?? null, d.swap ?? null, d.volume, d.price, d.side]);
  for (const d of receipts) {
    const seen = byTicket.get(d.dealTicket);
    if (!seen) byTicket.set(d.dealTicket, d);
    else if (sig(seen) !== sig(d)) conflicting.add(d.dealTicket);
  }
  const tickets = [...byTicket.keys()].sort();
  if (conflicting.size > 0) {
    return { status: "contradictory", reason: `Deal ${[...conflicting].sort().join(", ")} was reported with different figures.`, deals: byTicket.size, dealTickets: tickets };
  }
  const deals = [...byTicket.values()].sort((a, b) => a.closedAtEpochMs - b.closedAtEpochMs);
  const missingCosts: string[] = [];
  let gross = 0, commission = 0, swap = 0;
  for (const d of deals) {
    gross += d.profit;
    if (d.commission == null) missingCosts.push(`${d.dealTicket}: commission`); else commission += d.commission;
    if (d.swap == null) missingCosts.push(`${d.dealTicket}: swap`); else swap += d.swap;
  }
  const last = deals[deals.length - 1]!;
  return {
    status: "measured",
    deals: deals.length,
    dealTickets: tickets,
    grossProfit: round(gross),
    commission: round(commission),
    swap: round(swap),
    net: round(gross + commission + swap),
    lastDealAtEpochMs: last.closedAtEpochMs,
    lastDealPrice: last.price,
    missingCosts,
  };
}

/** Accepted DEAL_HISTORY receipts for one position on one bridge. Read-only. */
export async function readPositionDealReceipts(args: { userId: number; bridgeConnectionId: number; brokerTicket: string }): Promise<DealReceipt[]> {
  const rows = await db.select({ payload: bridgeV2EventsTable.payload }).from(bridgeV2EventsTable).where(and(
    eq(bridgeV2EventsTable.userId, args.userId),
    eq(bridgeV2EventsTable.bridgeConnectionId, args.bridgeConnectionId),
    sql`${bridgeV2EventsTable.messageType} = 'DEAL_HISTORY' AND ${bridgeV2EventsTable.accepted}`,
    sql`${bridgeV2EventsTable.payload}->>'positionTicket' = ${args.brokerTicket}`,
  ));
  const out: DealReceipt[] = [];
  for (const r of rows) {
    const p = bridgeV2.dealHistoryPayloadSchema.safeParse(r.payload);
    if (p.success && p.data.positionTicket === args.brokerTicket) out.push(p.data);
  }
  return out;
}
