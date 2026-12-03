// What a trader's own governed DEMO positions closed for, for the Risk
// Governor's DEMO loss and activity rules. The trades journal those rules read
// is not written by the governed demo path, so without this every demo close
// was invisible to the daily loss limit, the weekly limit, the losing streak
// and the cooldown.
//
// A risk count, not a booked result. Per position, in this order of evidence:
// the realized P/L on record; the ARX close fills priced from the entry; the
// broker's last reported floating P/L for what was still open when the broker
// stopped listing it; the loss at its stop. With none of these the close is
// `pnl: null` and the rules that need it refuse, never read it as zero.

import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db, arxSymbolSpecsTable, mt5DemoCommandsTable, positionEventsTable } from "@workspace/db";
import { demoPositionColumns, demoPositionLedger } from "../positions/ledger.js";
import { demoCommandAccount, sameBrokerAccountRef } from "../positions/ticketAccount.js";
import { decideContractSize, resolveQuoteToAccountFx } from "../mt5/contractSize.js";

export type DemoCloseBasis = "REALIZED" | "CLOSE_FILLS" | "LAST_REPORTED" | "LOSS_AT_STOP" | "UNKNOWN";
export interface DemoClose { positionId: number; closedAt: Date; pnl: number | null; basis: DemoCloseBasis; partial: boolean }

export interface DemoClosePosition {
  id: number; symbol: string; direction: string; entryPrice: number; stopLoss: number | null;
  closedAt: Date | null; realized: number | null;
  /** Lots the entry filled. */
  lots: number;
  fills: ReadonlyArray<{ at: Date; lots: number | null; price: number | null }>;
  /** Broker floating P/L in the last list that held it (what was still open then). */
  lastReported: number | null;
}

const LOT_EPS = 1e-6;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * The closes of one position. `money` values a price move on lots in account
 * currency at a price, or null when the contract or currency is unknown.
 */
export function valueDemoCloses(
  p: DemoClosePosition, money: (move: number, lots: number, atPrice: number) => number | null,
): DemoClose[] {
  const sign = p.direction.toUpperCase() === "SELL" ? -1 : 1;
  const open = p.closedAt == null;
  if (!open && finite(p.realized)) {
    return [{ positionId: p.id, closedAt: p.closedAt!, pnl: p.realized, basis: "REALIZED", partial: false }];
  }
  const priced = p.fills.map((f) => ({
    ...f,
    pnl: finite(f.price) && f.price > 0 && finite(f.lots) && f.lots > 0 && p.entryPrice > 0
      ? money(sign * (f.price - p.entryPrice), f.lots, f.price) : null,
  }));
  if (open) {
    // Still open: only the parts ARX closed have a result.
    return priced.map((f) => ({ positionId: p.id, closedAt: f.at, pnl: f.pnl, basis: f.pnl == null ? "UNKNOWN" : "CLOSE_FILLS", partial: true }));
  }
  const closedAt = p.closedAt!;
  const closedLots = p.fills.reduce((s, f) => s + (finite(f.lots) && f.lots > 0 ? f.lots : 0), 0);
  const remainder = p.lots - closedLots;
  const fillsTotal = priced.every((f) => f.pnl != null) ? priced.reduce((s, f) => s + f.pnl!, 0) : null;
  const one = (pnl: number | null, basis: DemoCloseBasis): DemoClose[] =>
    [{ positionId: p.id, closedAt, pnl, basis: pnl == null ? "UNKNOWN" : basis, partial: false }];
  if (p.fills.length > 0 && remainder <= LOT_EPS) {
    if (fillsTotal != null) return one(fillsTotal, "CLOSE_FILLS");
    // One fill closed it all: the last reported P/L was for the same lots.
    return p.fills.length === 1 ? one(p.lastReported, "LAST_REPORTED") : one(null, "UNKNOWN");
  }
  if (fillsTotal == null) return one(null, "UNKNOWN");
  if (finite(p.lastReported)) return one(fillsTotal + p.lastReported, "LAST_REPORTED");
  const atStop = finite(p.stopLoss) && p.stopLoss > 0 && p.entryPrice > 0
    ? money(sign * (p.stopLoss - p.entryPrice), remainder > 0 ? remainder : p.lots, p.stopLoss) : null;
  return one(atStop == null ? null : fillsTotal + Math.min(0, atStop), "LOSS_AT_STOP");
}

/** Every demo close of this trader since `since` (and partial closes of positions still open), newest first. */
export async function loadDemoCloses(userId: number, accountCurrency: string, since: Date): Promise<DemoClose[]> {
  const rows = (await demoPositionLedger.read({ where: and(eq(demoPositionColumns.userId, userId), isNotNull(demoPositionColumns.brokerPositionId)) }))
    .filter((r) => r.status !== "CLOSED" || (r.closedAt != null && r.closedAt >= since));
  if (rows.length === 0) return [];
  const commands = await db.select().from(mt5DemoCommandsTable).where(and(
    eq(mt5DemoCommandsTable.userId, userId), eq(mt5DemoCommandsTable.status, "FILLED_DEMO"),
    inArray(mt5DemoCommandsTable.commandType, ["PLACE_MARKET_ORDER", "PLACE_PENDING_ORDER", "CLOSE_POSITION"])));
  const entryOf = (ticket: string) => commands
    .filter((c) => c.commandType !== "CLOSE_POSITION" && c.brokerTicket === ticket)
    .reduce<(typeof commands)[number] | null>((a, b) => (a == null || b.id > a.id ? b : a), null);
  const ticketOf = (c: (typeof commands)[number]) => {
    const p = (c.payload ?? {}) as Record<string, unknown>;
    return String(p["ticket"] ?? p["positionTicket"] ?? "");
  };
  const lotsOf = (c: (typeof commands)[number]) => {
    const v = c.fillVolume ?? Number((c.payload as Record<string, unknown> | null)?.["lotSize"]);
    return finite(v) && v > 0 ? v : null;
  };
  const events = await db.select({ id: positionEventsTable.id, row: positionEventsTable.livePositionId, type: positionEventsTable.eventType, value: positionEventsTable.newValue })
    .from(positionEventsTable).where(and(
      inArray(positionEventsTable.livePositionId, rows.map((r) => r.id)),
      inArray(positionEventsTable.eventType, ["BROKER_ABSENT", "CLOSED"])));
  const specs = await db.select().from(arxSymbolSpecsTable).where(and(
    eq(arxSymbolSpecsTable.userId, userId), inArray(arxSymbolSpecsTable.symbol, [...new Set(rows.map((r) => r.symbol))])));
  const currency = accountCurrency.trim().toUpperCase();

  const out: DemoClose[] = [];
  for (const r of rows) {
    const entry = entryOf(r.brokerPositionId!);
    const recorded = finite(r.realizedProfitLoss) ? r.realizedProfitLoss : null;
    if (!entry && recorded == null) continue; // not a governed demo position and nothing recorded
    const fills = entry ? commands.filter((c) => c.commandType === "CLOSE_POSITION" && c.filledAt != null
      && ticketOf(c) === r.brokerPositionId && c.id > entry.id
      && sameBrokerAccountRef(demoCommandAccount(c), demoCommandAccount(entry)) !== false)
      .map((c) => ({ at: c.filledAt!, lots: lotsOf(c), price: c.fillPrice })) : [];
    const gone = events.filter((e) => e.row === r.id).sort((a, b) => b.id - a.id)[0];
    const last = (gone?.value as Record<string, unknown> | null | undefined)?.["lastReportedProfit"];
    const spec = specs.find((s) => s.symbol === r.symbol);
    const cs = decideContractSize({ symbol: r.symbol, brokerContractSize: spec?.contractSize ?? null, brokerProfitCurrency: spec?.profitCurrency ?? null });
    const money = (move: number, lots: number, atPrice: number): number | null => {
      if (cs.contractSize == null || currency === "") return null;
      const fx = resolveQuoteToAccountFx({ symbol: r.symbol, profitCurrency: cs.profitCurrency, accountCurrency: currency, closePrice: atPrice }).factor;
      return fx == null ? null : move * lots * cs.contractSize * fx;
    };
    out.push(...valueDemoCloses({
      id: r.id, symbol: r.symbol, direction: r.direction, entryPrice: entry?.fillPrice ?? r.entryPrice, stopLoss: r.stopLoss,
      closedAt: r.status === "CLOSED" ? r.closedAt : null, realized: recorded,
      lots: (entry && lotsOf(entry)) ?? r.lotSize, fills, lastReported: finite(last) ? last : null,
    }, money));
  }
  return out.filter((c) => c.closedAt >= since).sort((a, b) => b.closedAt.getTime() - a.closedAt.getTime());
}
