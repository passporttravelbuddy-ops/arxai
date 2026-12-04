// One trader's LIVE position row for a broker ticket, by account.
// See ticketAccount.ts: a ticket alone may name positions on two accounts.

import { and, eq } from "drizzle-orm";
import { livePositionColumns, livePositionLedger, type LivePositionRow } from "./ledger.js";
import { chooseTicketRow, type BrokerAccountRef, type TicketChoice } from "./ticketAccount.js";

type Executor = NonNullable<Parameters<typeof livePositionLedger.read>[1]>;

export interface TicketLookup {
  userId: number;
  ticket: string;
  /** The stored row the caller already chose; still scoped to the trader and the ticket. */
  positionRowId?: number | null;
  account?: BrokerAccountRef | null;
}

export async function readLiveRowsByTicket(
  args: TicketLookup, executor?: Executor, forUpdate = false,
): Promise<LivePositionRow[]> {
  const where = and(
    eq(livePositionColumns.userId, args.userId),
    eq(livePositionColumns.brokerTicket, args.ticket),
    args.positionRowId != null ? eq(livePositionColumns.id, args.positionRowId) : undefined,
  );
  if (forUpdate) {
    if (!executor) throw new Error("A locking ticket read needs the caller's transaction");
    return livePositionLedger.readForUpdate({ where }, executor);
  }
  return livePositionLedger.read({ where }, executor);
}

export async function findLivePositionByTicket(
  args: TicketLookup, executor?: Executor, forUpdate = false,
): Promise<TicketChoice<LivePositionRow>> {
  return chooseTicketRow(await readLiveRowsByTicket(args, executor, forUpdate), args.account);
}
