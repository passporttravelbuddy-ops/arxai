// Which broker account a ticket belongs to.
//
// A broker ticket is unique only within one trading account, so (trader,
// ticket) can name two positions. The account is the login at its broker; the
// bridge connection decides only when an account is not known, because a
// re-paired terminal has a new connection id for the same account. (The same
// rule as live/opsTargetAccount.ts, for rows instead of connections.)
//
// Pure: no DB, no network.

export interface BrokerAccountRef {
  bridgeConnectionId: number | null;
  accountLogin: string | null;
  brokerServer: string | null;
}

/** A bridge connection's account, in the shape stored on positions and commands. */
export function connectionAccount(c: { id: number; accountNumber?: string | null; brokerName?: string | null }): BrokerAccountRef {
  return { bridgeConnectionId: c.id, accountLogin: c.accountNumber ?? null, brokerServer: c.brokerName ?? null };
}

/** The account a demo command was sent to. A master-routed command stores a masked login: its bridge decides. */
export function demoCommandAccount(c: { bridgeConnectionId: number; accountLogin: string | null; routedViaMaster?: boolean | null }): BrokerAccountRef {
  return { bridgeConnectionId: c.bridgeConnectionId, accountLogin: c.routedViaMaster ? null : c.accountLogin, brokerServer: null };
}

const text = (v: unknown): string | null => {
  const s = typeof v === "string" ? v.trim() : "";
  return s === "" ? null : s;
};

const known = (a: BrokerAccountRef): boolean => text(a.accountLogin) != null || a.bridgeConnectionId != null;

/** True / false when the two are on the same / different accounts; null when neither can be shown. */
export function sameBrokerAccountRef(a: BrokerAccountRef, b: BrokerAccountRef): boolean | null {
  const la = text(a.accountLogin), lb = text(b.accountLogin);
  const sameBridge = a.bridgeConnectionId != null && a.bridgeConnectionId === b.bridgeConnectionId;
  if (la != null && lb != null) {
    if (la !== lb) return false;
    if (sameBridge) return true; // same terminal and login: a renamed broker is not a new account
    const sa = text(a.brokerServer), sb = text(b.brokerServer);
    return sa == null || sb == null || sa === sb;
  }
  // A different connection with a login missing may still be the same account.
  return sameBridge ? true : null;
}

/** The stored position an operation acts on, signed into the command at draft. */
export interface TargetPositionV1 extends BrokerAccountRef { positionRowId: number }

export function targetPositionFrom(payload: unknown): TargetPositionV1 | null {
  const t = (payload as Record<string, unknown> | null | undefined)?.["targetPositionV1"] as Record<string, unknown> | null | undefined;
  if (!t || typeof t["positionRowId"] !== "number") return null;
  return {
    positionRowId: t["positionRowId"],
    bridgeConnectionId: typeof t["bridgeConnectionId"] === "number" ? t["bridgeConnectionId"] : null,
    accountLogin: text(t["accountLogin"]),
    brokerServer: text(t["brokerServer"]),
  };
}

interface TicketRow extends BrokerAccountRef { id: number; closedAt: Date | string | null }

export type TicketChoice<T> = { ok: true; row: T | null } | { ok: false; reason: "AMBIGUOUS_BROKER_TICKET" };

/**
 * The one row a ticket names. With an account, only that account's row (a row
 * whose account cannot be compared is kept only when nothing matches exactly).
 * Open rows come before closed ones. Two that both fit are refused, never guessed.
 */
export function chooseTicketRow<T extends TicketRow>(rows: readonly T[], account?: BrokerAccountRef | null): TicketChoice<T> {
  let fit = [...rows];
  if (account && known(account)) {
    const exact = rows.filter((r) => sameBrokerAccountRef(r, account) === true);
    fit = exact.length > 0 ? exact : rows.filter((r) => sameBrokerAccountRef(r, account) === null);
  }
  const open = fit.filter((r) => r.closedAt == null);
  const pool = open.length > 0 ? open : fit;
  if (pool.length > 1) return { ok: false, reason: "AMBIGUOUS_BROKER_TICKET" };
  return { ok: true, row: pool[0] ?? null };
}

/**
 * Does this close / modify command act on this position? The signed row wins,
 * then the account. An old command that states neither counts only when the
 * ticket names one position (`ticketIsUnique`).
 */
export function commandActsOnPosition(
  cmd: BrokerAccountRef & { payload?: unknown },
  position: BrokerAccountRef & { id: number },
  ticketIsUnique: boolean,
): boolean {
  const target = targetPositionFrom(cmd.payload);
  if (target) return target.positionRowId === position.id;
  return sameBrokerAccountRef(cmd, position) ?? ticketIsUnique;
}

/**
 * The stored row a snapshot of `account` refers to, or null for a new one.
 * A row with no comparable account is adopted only when it is visibly the same
 * position (symbol, side and entry price).
 */
export function chooseSnapshotRow<T extends TicketRow & { symbol: string; side: string; entryPrice: number }>(
  rows: readonly T[], account: BrokerAccountRef, seen: { symbol: string; side: string; entryPrice: number },
): T | null {
  const same = rows.filter((r) => sameBrokerAccountRef(r, account) === true);
  if (same.length > 0) return same.find((r) => r.bridgeConnectionId === account.bridgeConnectionId) ?? same[0]!;
  const samePosition = (r: T) => r.symbol === seen.symbol && r.side.toUpperCase() === seen.side.toUpperCase()
    && Math.abs(Number(r.entryPrice) - seen.entryPrice) <= 1e-9;
  // Connection ids differ and a login is missing on one side: not proof of
  // another account, so the position itself decides.
  return rows.find((r) => (text(r.accountLogin) == null || text(account.accountLogin) == null) && samePosition(r)) ?? null;
}

/**
 * Closed, and not seen at the broker since: nothing is left to act on. A row
 * closed on evidence (operator or absence) stays actionable, because that
 * evidence can be wrong and the trader must be able to flatten.
 */
export function settledClosed(r: { closedAt: Date | string | null; reconcileState?: string | null; lastSyncedAt?: Date | string | null }): boolean {
  if (r.closedAt == null || r.reconcileState != null) return false;
  return r.lastSyncedAt == null || new Date(r.lastSyncedAt).getTime() <= new Date(r.closedAt).getTime();
}

export const AMBIGUOUS_TICKET_DETAIL =
  "More than one of your live accounts holds this ticket. Nothing was sent. Act on the position row, or use that account's terminal.";

/** The position row a client names; anything else is ignored and the ticket must be unique. */
export function positionRowIdFrom(body: unknown): number | null {
  const v = (body as Record<string, unknown> | null | undefined)?.["positionRowId"];
  return typeof v === "number" && Number.isInteger(v) && v > 0 ? v : null;
}
