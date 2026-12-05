// What a trader's own governed DEMO positions closed for, for the Risk
// Governor's DEMO loss and activity rules. The trades journal those rules read
// is not written by the governed demo path, so without this every demo close
// was invisible to the daily loss limit, the weekly limit, the losing streak
// and the cooldown.
//
// A risk count, not a booked result. Per position: what ARX closed (each ARX
// close fill priced from the entry, at its own time; else the realized P/L on
// record, which adds up those same slices), plus what the broker ended without
// an ARX close (its last reported floating P/L for what was still open when it
// stopped listing the position; else the loss at its stop). With neither the
// close is `pnl: null` and the rules that need it refuse, never read it as zero.
//
// Each figure is counted once, at its own time: a partial close ARX filled
// yesterday stays in yesterday, so it never nets down today's loss, and the
// realized P/L of ARX's slices never stands in for a remainder the broker
// closed at a loss.

import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db, arxSymbolSpecsTable, mt5DemoCommandsTable, positionEventsTable } from "@workspace/db";
import { demoPositionColumns, demoPositionLedger } from "../positions/ledger.js";
import { demoCommandAccount, sameBrokerAccountRef } from "../positions/ticketAccount.js";
import { decideContractSize, resolveQuoteToAccountFx } from "../mt5/contractSize.js";

export type DemoCloseBasis = "REALIZED" | "CLOSE_FILLS" | "LAST_REPORTED" | "LOSS_AT_STOP" | "UNKNOWN";
export interface DemoClose {
  positionId: number; closedAt: Date;
  /**
   * The result counted at closedAt: a partial close's own; on the final close,
   * what was not already counted at an earlier partial close's time.
   */
  pnl: number | null;
  basis: DemoCloseBasis; partial: boolean;
  /** Final close only (partial false): the whole position's result, for the losing streak and the cooldown. */
  tradePnl?: number | null;
}

export interface DemoClosePosition {
  id: number; symbol: string; direction: string; entryPrice: number; stopLoss: number | null;
  closedAt: Date | null; realized: number | null;
  /** Lots the entry filled; the row's remaining lots when the entry fill is not on record (entryKnown false). */
  lots: number;
  fills: ReadonlyArray<{ at: Date; lots: number | null; price: number | null }>;
  /** Broker floating P/L in the last list that held it (what was still open then). */
  lastReported: number | null;
  /**
   * How the position ended, from its last position event: "ARX" when the ARX
   * close filled and the broker stopped listing it (CLOSED), "BROKER" when the
   * broker stopped listing it with lots ARX had not closed (BROKER_ABSENT).
   * Absent or null: no such event (the lots ARX closed decide).
   */
  endedBy?: "ARX" | "BROKER" | null;
  /** false when the entry fill is not on record: no ARX close fills are seen and `lots` is what the row has left. */
  entryKnown?: boolean;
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
  // What the broker ended without an ARX close.
  const restLots = p.endedBy === "ARX" ? 0
    : p.entryKnown === false ? (p.endedBy === "BROKER" ? p.lots : 0)
    : Math.max(0, p.lots - closedLots);
  const hasRest = restLots > LOT_EPS;

  // What ARX closed: each priced fill at its own time; else the realized P/L
  // on record (the same slices, one figure, counted at the close); else, when
  // one fill closed it all, the last reported P/L (for the same lots).
  let pieces: DemoClose[] = [];
  let arx: number | null;
  let arxBasis: DemoCloseBasis;
  if (p.fills.length > 0 && priced.every((f) => f.pnl != null)) {
    pieces = priced.map((f) => ({ positionId: p.id, closedAt: f.at, pnl: f.pnl, basis: "CLOSE_FILLS" as const, partial: true }));
    arx = priced.reduce((s, f) => s + f.pnl!, 0);
    arxBasis = "CLOSE_FILLS";
  } else if (finite(p.realized)) {
    arx = p.realized; arxBasis = "REALIZED";
  } else if (p.fills.length === 0) {
    arx = 0; arxBasis = "CLOSE_FILLS";
  } else if (!hasRest && p.fills.length === 1 && finite(p.lastReported)) {
    arx = p.lastReported; arxBasis = "LAST_REPORTED";
  } else {
    arx = null; arxBasis = "UNKNOWN";
  }

  let rest: number | null = 0;
  let restBasis: DemoCloseBasis = arxBasis;
  if (hasRest) {
    if (finite(p.lastReported)) { rest = p.lastReported; restBasis = "LAST_REPORTED"; }
    else {
      const atStop = finite(p.stopLoss) && p.stopLoss > 0 && p.entryPrice > 0
        ? money(sign * (p.stopLoss - p.entryPrice), restLots, p.stopLoss) : null;
      rest = atStop == null ? null : Math.min(0, atStop); restBasis = "LOSS_AT_STOP";
    }
  }
  const tradePnl = arx == null || rest == null ? null : arx + rest;
  if (pieces.length > 0 && !hasRest && tradePnl != null) {
    // ARX closed it all: its last fill is the close.
    const last = pieces.reduce((a, b) => (b.closedAt.getTime() >= a.closedAt.getTime() ? b : a));
    return pieces.map((c) => (c === last ? { ...c, partial: false, tradePnl } : c));
  }
  const pnl = tradePnl == null ? null : pieces.length > 0 ? rest : tradePnl;
  return [...pieces, { positionId: p.id, closedAt, pnl, basis: pnl == null ? "UNKNOWN" : hasRest ? restBasis : arxBasis, partial: false, tradePnl }];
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
      endedBy: gone?.type === "CLOSED" ? "ARX" : gone?.type === "BROKER_ABSENT" ? "BROKER" : null,
      entryKnown: entry != null,
    }, money));
  }
  return out.filter((c) => c.closedAt >= since).sort((a, b) => b.closedAt.getTime() - a.closedAt.getTime());
}
