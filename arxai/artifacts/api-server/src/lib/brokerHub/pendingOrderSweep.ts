// ── Broker pending-order sweeps (per bridge) ─────────────────────────────────
//
// The EA (v1.55: POST /api/mt5/pending-snapshot every cycle) sends the
// terminal's COMPLETE list of working pending orders. Until 2026-12-05 the
// server acknowledged the count and threw the list away, so a pending order
// cancelled or deleted in the terminal stayed "working" in ARX — listed, and
// counted by the Risk Governor as pending exposure — until an ARX cancel
// retired it.
//
// This module keeps, per bridge connection and IN MEMORY, which order tickets
// the bridge's sweeps have listed and how many reliable sweeps in a row have
// not. A ticket is "gone at the broker" only when ALL of these hold:
//   • a sweep from THIS bridge listed it before (proves the sweep can see that
//     order and that the ticket spellings match; an order this process never
//     saw listed is never judged gone),
//   • at least PENDING_ABSENCE_POLICY.requiredReliableAbsences sweeps in a row
//     have not listed it since, each taken while the terminal reported itself
//     connected to its broker with a fresh heartbeat (the same evidence rule as
//     the demo position absence check, ownDemoSnapshot.ts), and
//   • the first of those absences is at least minimumAbsentAgeMs old.
// The EA posts its positions list BEFORE its pending list in the same cycle, so
// by the time an order is judged gone, positions sweeps taken after it left the
// pending list have landed: an order that filled is already a position (and is
// counted as one), not silently dropped.
//
// Fail-safe: a restart forgets everything, and then every order counts again
// until a sweep lists it and later sweeps leave it out. Nothing here writes a
// row or changes a command's status; it only stops counting an order the
// broker no longer holds. A ticket that reappears in a sweep counts again.

import { classifyHeartbeatAt, heartbeatIsOnline } from "./freshness.js";

export const PENDING_ABSENCE_POLICY = { requiredReliableAbsences: 3, minimumAbsentAgeMs: 120_000 } as const;

interface TicketEvidence {
  /** When a sweep from this bridge last listed the ticket. */
  lastSeenAtMs: number;
  /** Reliable sweeps in a row that have not listed it since (0 while listed). */
  absentCount: number;
  /** When the first of those absences was taken. */
  firstAbsentAtMs: number;
}

interface BridgeSweeps {
  lastSweepAtMs: number;
  tickets: Map<string, TicketEvidence>;
}

const byBridge = new Map<number, BridgeSweeps>();

/** Canonical ticket spelling: a positive integer as a decimal string, or null. */
export function canonicalOrderTicket(v: unknown): string | null {
  const s = typeof v === "number" ? (Number.isSafeInteger(v) ? String(v) : null)
    : typeof v === "string" ? v.trim() : null;
  if (!s || !/^\d+$/.test(s)) return null;
  const t = s.replace(/^0+/, "");
  return t === "" ? null : t;
}

/**
 * Record one complete pending-order sweep from a bridge. `reliable` says the
 * terminal was connected to its broker with a fresh heartbeat when it was
 * taken; an unreliable sweep still marks listed tickets as seen but never
 * counts an absence.
 */
export function recordPendingOrderSweep(
  bridgeConnectionId: number,
  tickets: Iterable<string>,
  opts: { reliable: boolean; atMs?: number },
): void {
  const atMs = opts.atMs ?? Date.now();
  const prev = byBridge.get(bridgeConnectionId);
  if (prev && atMs < prev.lastSweepAtMs) return; // out of order: an older sweep says nothing new
  const listed = new Set<string>();
  for (const t of tickets) { const c = canonicalOrderTicket(t); if (c) listed.add(c); }
  // Rebuilt each sweep; every ticket seen since this process started keeps its
  // evidence (never pruned: a gone order must stay gone, and the map holds
  // only order tickets this bridge has listed since boot).
  const next = new Map<string, TicketEvidence>();
  for (const [t, ev] of prev?.tickets ?? []) {
    if (listed.has(t)) continue;
    next.set(t, !opts.reliable ? ev : ev.absentCount > 0
      ? { ...ev, absentCount: ev.absentCount + 1 }
      : { ...ev, absentCount: 1, firstAbsentAtMs: atMs });
  }
  for (const t of listed) next.set(t, { lastSeenAtMs: atMs, absentCount: 0, firstAbsentAtMs: 0 });
  byBridge.set(bridgeConnectionId, { lastSweepAtMs: atMs, tickets: next });
}

/** A sweep is evidence of absence only while the terminal says it is connected to its broker. */
export function terminalSweepIsReliable(
  conn: { capabilities?: unknown; lastHeartbeat?: Date | string | null; accountNumber?: string | null },
  nowMs: number = Date.now(),
): boolean {
  const inputs = (conn.capabilities as { eaInputs?: { terminalConnected?: unknown } } | null | undefined)?.eaInputs;
  const last = conn.lastHeartbeat == null ? null : new Date(conn.lastHeartbeat);
  return inputs?.terminalConnected === true
    && typeof conn.accountNumber === "string" && conn.accountNumber.trim() !== ""
    && heartbeatIsOnline(classifyHeartbeatAt(last, nowMs));
}

/** True only when this bridge's sweeps show the order left the broker (rules above). */
export function pendingOrderGoneAtBroker(
  bridgeConnectionId: number | null | undefined,
  ticket: unknown,
  nowMs: number = Date.now(),
): boolean {
  if (bridgeConnectionId == null) return false;
  const t = canonicalOrderTicket(ticket);
  if (!t) return false;
  const ev = byBridge.get(bridgeConnectionId)?.tickets.get(t);
  return ev != null
    && ev.absentCount >= PENDING_ABSENCE_POLICY.requiredReliableAbsences
    && nowMs - ev.firstAbsentAtMs >= PENDING_ABSENCE_POLICY.minimumAbsentAgeMs;
}

/**
 * Read an EA pending-snapshot body ({ pending: [{ ticket, ... }], count }).
 * Complete only when `count` equals the number of entries and every entry has
 * a readable ticket; anything else is never recorded.
 */
export function pendingSweepFromBody(body: unknown): { complete: boolean; tickets: string[]; received: number } {
  const b = (body ?? {}) as Record<string, unknown>;
  const pending = Array.isArray(b["pending"]) ? (b["pending"] as unknown[]) : null;
  if (!pending) return { complete: false, tickets: [], received: 0 };
  const tickets = pending.map((o) => canonicalOrderTicket((o as Record<string, unknown> | null)?.["ticket"]));
  const complete = typeof b["count"] === "number" && b["count"] === pending.length && tickets.every((t) => t != null);
  return { complete, tickets: complete ? (tickets as string[]) : [], received: pending.length };
}

/** Test helper. */
export function __resetPendingOrderSweeps(): void { byBridge.clear(); }
