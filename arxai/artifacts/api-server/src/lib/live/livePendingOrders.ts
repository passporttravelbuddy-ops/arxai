// Live pending orders — the user's MT5 pending orders (Buy/Sell Limit, Stop,
// Stop Limit) that ARX placed through the live pipeline.
//
// The list is built from the command ledger (arx_live_commands): a
// PLACE_LIVE_PENDING_ORDER whose last EA result reported a broker order ticket.
// The EA's pending-order sweeps (POST /api/mt5/pending-snapshot, kept in memory
// by brokerHub/pendingOrderSweep.ts) only take orders OUT of it. It is per-user. Rows ARX can
// cancel / modify (LIVE_ACKNOWLEDGED) say so (`controllable`); a broker-
// confirmed modify from ARX overlays its price / SL / TP (livePendingControl.ts).
//
// What "working" means here, and why each exclusion is honest:
//   • status LIVE_FILLED / LIVE_ACKNOWLEDGED / LIVE_PARTIALLY_FILLED with a broker
//     ticket — the EA answered the PLACE_PENDING with the order ticket
//     (mapBridgedLiveOutcome maps a ticketed PLACED pending order to
//     LIVE_ACKNOWLEDGED; older rows say LIVE_FILLED. Either means "placed at
//     the broker", not "a position opened"). The Risk Governor counts these
//     as pending exposure (riskGovernor/enforce.ts restingLivePendingInFlight).
//   • NOT when a live position carries the same ticket — MT5 gives the position
//     opened by a pending order the order's ticket, so the order has filled.
//   • NOT after its own expiration time.
//   • NOT once the placing bridge's reliable pending sweeps, which listed the
//     ticket before, have left it out several times in a row for long enough
//     (cancelled or deleted in the terminal). After a restart that evidence is
//     gathered again, and until then the order stays listed and counted.
//   • However old it is, and however many there are: a good-till-cancelled
//     order can rest for months, and the Risk Governor counts every one of
//     these, so the screen shows every one it counts.
// Each row says the basis of its state (`stateBasis: "LAST_EA_RESULT"`) so the
// screen can say the order may since have filled, expired or been removed in
// the terminal.
import { db, arxLiveCommandsTable } from "@workspace/db";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { sameBrokerAccountRef } from "../positions/ticketAccount.js";
import { pendingOrderGoneAtBroker } from "../brokerHub/pendingOrderSweep.js";
import { livePositionLedger, livePositionColumns } from "../positions/ledger.js";

import { WORKING_PENDING_STATUSES, selectWorkingPendingOrders, type LivePendingOrderView } from "./livePendingOrdersView.js";
import { MODIFY_LIVE_PENDING_ORDER, PENDING_CONTROL_COMMAND_TYPES, PENDING_CONTROL_IN_FLIGHT_STATUSES, currentPendingLevels } from "./livePendingControl.js";
export { WORKING_PENDING_STATUSES, selectWorkingPendingOrders, type LivePendingOrderView };

/** The user's working live pending orders (every ledger row still working). */
export async function listMyLivePendingOrders(userId: number, nowMs: number = Date.now()): Promise<LivePendingOrderView[]> {
  const rows = await db.select({
    commandId: arxLiveCommandsTable.commandId,
    status: arxLiveCommandsTable.status,
    symbol: arxLiveCommandsTable.symbol,
    side: arxLiveCommandsTable.side,
    orderType: arxLiveCommandsTable.orderType,
    requestedVolume: arxLiveCommandsTable.requestedVolume,
    stopLoss: arxLiveCommandsTable.stopLoss,
    takeProfit: arxLiveCommandsTable.takeProfit,
    brokerTicket: arxLiveCommandsTable.brokerTicket,
    payload: arxLiveCommandsTable.payload,
    createdAt: arxLiveCommandsTable.createdAt,
    bridgeConnectionId: arxLiveCommandsTable.bridgeConnectionId,
    accountLogin: arxLiveCommandsTable.accountLogin,
    brokerServer: arxLiveCommandsTable.brokerServer,
  }).from(arxLiveCommandsTable)
    .where(and(
      eq(arxLiveCommandsTable.userId, userId),
      eq(arxLiveCommandsTable.commandType, "PLACE_LIVE_PENDING_ORDER"),
      inArray(arxLiveCommandsTable.status, [...WORKING_PENDING_STATUSES]),
      isNotNull(arxLiveCommandsTable.brokerTicket),
    ))
    .orderBy(desc(arxLiveCommandsTable.id));
  const recent = rows;
  const tickets = [...new Set(recent.map((r) => r.brokerTicket).filter((t): t is string => !!t))];
  const positionTickets = new Set<string>();
  if (tickets.length > 0) {
    const pos = await livePositionLedger.select(
      {
        brokerTicket: livePositionColumns.brokerTicket,
        bridgeConnectionId: livePositionColumns.bridgeConnectionId,
        accountLogin: livePositionColumns.accountLogin,
        brokerServer: livePositionColumns.brokerServer,
      },
      { where: and(eq(livePositionColumns.userId, userId), inArray(livePositionColumns.brokerTicket, tickets)) },
    );
    // A position on another account with this number is not this order's fill.
    for (const p of pos) {
      if (recent.some((r) => r.brokerTicket === p.brokerTicket && sameBrokerAccountRef(r, p) !== false)) positionTickets.add(String(p.brokerTicket));
    }
  }
  // Cancel / modify from ARX: the latest broker-confirmed modify of each order
  // (its tracked levels) and any control still in flight.
  const ids = recent.map((r) => r.commandId);
  const latestModify = new Map<string, { price: number | null; stopLoss: number | null; takeProfit: number | null }>();
  const inFlight = new Set<string>();
  if (ids.length > 0) {
    const target = sql<string>`${arxLiveCommandsTable.payload} ->> 'targetCommandId'`;
    const controls = await db.select({
      commandType: arxLiveCommandsTable.commandType,
      status: arxLiveCommandsTable.status,
      payload: arxLiveCommandsTable.payload,
      target,
    }).from(arxLiveCommandsTable)
      .where(and(
        eq(arxLiveCommandsTable.userId, userId),
        inArray(arxLiveCommandsTable.commandType, [...PENDING_CONTROL_COMMAND_TYPES]),
        inArray(target, ids),
      ))
      .orderBy(desc(arxLiveCommandsTable.id));
    const byId = new Map(recent.map((r) => [r.commandId, r]));
    for (const c of controls) {
      if (!c.target) continue;
      if ((PENDING_CONTROL_IN_FLIGHT_STATUSES as readonly string[]).includes(c.status)) inFlight.add(c.target);
      const orig = byId.get(c.target);
      if (orig && c.commandType === MODIFY_LIVE_PENDING_ORDER && c.status === "LIVE_FILLED" && !latestModify.has(c.target)) {
        const lv = currentPendingLevels(orig, { payload: c.payload });
        latestModify.set(c.target, { price: lv.price, stopLoss: lv.stopLoss, takeProfit: lv.takeProfit });
      }
    }
  }
  return selectWorkingPendingOrders(recent, positionTickets, nowMs, {
    latestModify, inFlight,
    goneAtBroker: (bridgeConnectionId, ticket) => pendingOrderGoneAtBroker(bridgeConnectionId, ticket, nowMs),
  });
}
