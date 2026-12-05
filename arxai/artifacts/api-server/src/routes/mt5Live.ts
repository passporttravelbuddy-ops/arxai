import { MANAGEMENT_TARGET_HEADER, managementTargetPollSupported } from "../lib/mt5/managementTargetProtocol.js";
// Phase B — EA-facing LIVE execution endpoints.
//
// SAFETY (inviolable):
// - All routes are guarded by `bridgeAuthPerUserOnly`. Server-wide
//   server-wide bridge token env value is REJECTED.
// - Every route asserts `mt5Connection.accountType` is "live" or "real".
//   Demo bridges hitting these endpoints are refused with 403
//   BRIDGE_NOT_LIVE_ACCOUNT.
// - Live commands are NEVER read or written by the demo poll endpoints, and
//   vice versa — the demo path (`/api/mt5/demo-commands-poll`) reads only
//   from `mt5_demo_commands`; this file reads only from `arx_live_commands`.
// - Per-user isolation: every query is scoped by `req.mt5Connection.userId`.

import { livePositionWriter, livePositionLedger, livePositionColumns } from "../lib/positions/ledger.js";
import { updateConnection, type BrokerConnectionRecord } from "../lib/brokerHub/connections.js";
import { Router, type Request, type Response } from "express";
import { and, eq, isNull, inArray, sql } from "drizzle-orm";
import { db, arxLiveCommandsTable } from "@workspace/db";
import { bridgeAuthPerUserOnly } from "./mt5.js";
import { brokerAbsenceAutoReconcilePolicy } from "../lib/live/brokerAbsencePolicy.js";
import { runBrokerAbsenceReconcile } from "../lib/live/brokerAbsenceReconcileRunner.js";
import {
  pickupNextLiveCommand,
  recordLiveCommandResult,
  reconcileGhostClosedPositions,
} from "../lib/live/liveCommandPipeline.js";
import { boundManagementTransportSymbol } from "../lib/selfTrade/managementTarget.js";
import { reportedManagementIdentity } from "../lib/selfTrade/managementConsumers.js";
import { resolveBrokerSymbolName } from "../lib/instruments/index.js";
import { emitLiveAccountChanged } from "../lib/live/liveAccountEventBus.js";
import { unroundedVolume } from "../lib/positions/reportedVolume.js";
import { chooseSnapshotRow, connectionAccount, sameBrokerAccountRef } from "../lib/positions/ticketAccount.js";
import { readLiveRowsByTicket } from "../lib/positions/livePositionByTicket.js";
import { scheduleGuardian } from "../lib/positionGuardian/reconcile.js";
import { atiCostReceiptFromResult } from "../lib/mt5/atiCostEvidence.js";
import { pendingSweepFromBody, recordPendingOrderSweep, terminalSweepIsReliable } from "../lib/brokerHub/pendingOrderSweep.js";

const router = Router();

interface AugReq extends Request {
  mt5Connection?: BrokerConnectionRecord;
}

function requireLiveBridge(req: AugReq, res: Response): BrokerConnectionRecord | null {
  const conn = req.mt5Connection;
  if (!conn) {
    res.status(401).json({ error: "BRIDGE_AUTH_REQUIRED" });
    return null;
  }
  const acct = (conn.accountType ?? "").toLowerCase();
  if (acct !== "live" && acct !== "real") {
    res.status(403).json({
      error: "BRIDGE_NOT_LIVE_ACCOUNT",
      detail: `Live endpoints require accountType=live/real. Bridge reports "${conn.accountType ?? "?"}".`,
    });
    return null;
  }
  // Phase B MOCK refusal at the EA-facing edge. A MOCK placeholder cannot
  // poll live commands or write live results even if its accountType
  // column reads 'live'. The heartbeat ingest path is what lifts a real
  // EA out of MOCK (mode -> LIVE on first heartbeat with accountType).
  if (conn.mode === "MOCK") {
    res.status(403).json({
      error: "BRIDGE_IS_MOCK_NOT_LIVE_CAPABLE",
      detail: `Bridge ${conn.id} is a MOCK placeholder. A real MT5 EA must POST /api/mt5/heartbeat with accountType=live/real before live endpoints accept it.`,
    });
    return null;
  }
  if (conn.userId == null) {
    res.status(401).json({ error: "BRIDGE_NO_USER_ATTRIBUTION" });
    return null;
  }
  return conn;
}

const LIVE_SAFETY_ENVELOPE = {
  safetyMode: "phase_b_live" as const,
  liveDispatchPath: "phase_b" as const,
  perUserIsolation: true as const,
};

// ── POST /api/mt5/live-commands-poll ───────────────────────────────────────
// EA pulls the next SENT_TO_MT5_LIVE command for its bridge.
router.post("/mt5/live-commands-poll", bridgeAuthPerUserOnly, async (req: AugReq, res) => {
  const conn = requireLiveBridge(req, res);
  if (!conn) return;
  const result = await pickupNextLiveCommand({
    userId: conn.userId!,
    bridgeConnectionId: conn.id,
    bridgeAccountType: conn.accountType,
    managementTargetSupported: managementTargetPollSupported(conn.capabilities, req.get(MANAGEMENT_TARGET_HEADER)),
    prepareResponse: async (c, reader) => {
      // Task #28 — expose TTL freshness to the EA. `secondsUntilExpiry` is
      // computed server-side so the EA never has to parse ISO timestamps or
      // trust its own wall-clock: if it is <= 0 the EA refuses the command with
      // STALE_COMMAND_REJECTED. `expiresAt`/`serverTimestamp`/`ttlSeconds` are
      // included for audit + forward-compat.
      const nowMs = Date.now();
      const expiresAtMs = c.expiresAt ? new Date(c.expiresAt).getTime() : null;
      const secondsUntilExpiry = expiresAtMs != null
        ? Math.floor((expiresAtMs - nowMs) / 1000)
        : null;
      // Transport-layer name translation: hand the EA the broker's EXACT,
      // case-sensitive Market Watch symbol (e.g. "Volatility 75 Index") rather
      // than ARX's internal uppercased/alias form. No-op for forex; verbatim
      // fallback for anything not in the registry. Does NOT alter the stored
      // command or any safety gate.
      const brokerSymbol = boundManagementTransportSymbol(c) ?? await resolveBrokerSymbolName(c.symbol, reader);
      return JSON.stringify({
        command: {
          commandId: c.commandId,
          commandType: c.commandType,
          symbol: brokerSymbol,
          side: c.side,
          orderType: c.orderType,
          requestedVolume: c.requestedVolume,
          stopLoss: c.stopLoss,
          takeProfit: c.takeProfit,
          // Task #30 — drafted reference price for the EA's slippage/deviation
          // guard. Stored on payload at draft; null when the caller drafted no
          // reference price (EA then skips the deviation leg, fail-open).
          referencePrice: ((): number | null => {
            const p = c.payload as Record<string, unknown> | null | undefined;
            const v = p?.["referencePrice"];
            return typeof v === "number" && v > 0 ? v : null;
          })(),
          accountLogin: c.accountLogin,
          brokerServer: c.brokerServer,
          ttlSeconds: c.ttlSeconds,
          expiresAt: c.expiresAt,
          serverTimestamp: c.serverTimestamp,
          secondsUntilExpiry,
          // Last: the EA takes the first match of a field name, so nothing in
          // the stored payload can stand in for a command field above.
          payload: c.payload,
    },
    ...LIVE_SAFETY_ENVELOPE,
  });
    },
  });
  if (result.refusalReason) {
    res.status(403).json({ error: result.refusalReason, ...LIVE_SAFETY_ENVELOPE });
    return;
  }
  if (!result.command) {
    res.json({ command: null, ...LIVE_SAFETY_ENVELOPE });
    return;
  }
  res.type("application/json").send(result.serializedResponse!);
});

// ── POST /api/mt5/live-command-result ──────────────────────────────────────
// EA reports a LIVE_FILLED / LIVE_REJECTED / LIVE_FAILED / STALE_COMMAND_REJECTED
// outcome. STALE_COMMAND_REJECTED (Task #28) is the EA refusing a command whose
// TTL had already elapsed when it polled it; the server maps it to LIVE_EXPIRED.
router.post("/mt5/live-command-result", bridgeAuthPerUserOnly, async (req: AugReq, res) => {
  const conn = requireLiveBridge(req, res);
  if (!conn) return;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const commandId = typeof b["commandId"] === "string" ? b["commandId"] : null;
  // EA v1.27 posts the result under the field name `status`. Earlier
  // server drafts used `outcome`. Accept BOTH for forward/backward
  // compatibility — otherwise live commands would be trapped in
  // SENT_TO_MT5_LIVE and the EA loop could re-execute them.
  const outcomeRaw =
    typeof b["status"] === "string" ? b["status"]
    : typeof b["outcome"] === "string" ? b["outcome"]
    : null;
  const allowedOutcomes = ["LIVE_FILLED", "LIVE_REJECTED", "LIVE_FAILED", "STALE_COMMAND_REJECTED"] as const;
  if (!commandId || !outcomeRaw || !(allowedOutcomes as readonly string[]).includes(outcomeRaw)) {
    res.status(400).json({ error: "INVALID_BODY", detail: "commandId and status required" });
    return;
  }
  const reported = outcomeRaw as (typeof allowedOutcomes)[number];

  // Ownership re-check: the command must belong to this bridge's user.
  const owned = await db.select().from(arxLiveCommandsTable)
    .where(and(eq(arxLiveCommandsTable.commandId, commandId), eq(arxLiveCommandsTable.userId, conn.userId!)))
    .limit(1);
  if (!owned[0]) {
    res.status(404).json({ error: "COMMAND_NOT_FOUND_FOR_USER" });
    return;
  }

  // This endpoint's EAs execute market orders, closes and stop/target changes
  // only. "Filled" for a pending-order command is not a fill anyone can rely
  // on: it is kept as unknown (reservation held) for reconciliation.
  const unsupported = reported === "LIVE_FILLED" && /PENDING/.test(owned[0].commandType);
  const outcome = unsupported ? "LIVE_UNKNOWN" as const : reported;
  const result = await recordLiveCommandResult({
    userId: conn.userId!,
    commandId,
    outcome,
    reportingBridgeConnectionId: conn.id,
    atiCostEvidence: atiCostReceiptFromResult(b, conn, "LIVE"),
    reportedExecutionIdentity: reportedManagementIdentity(b),
    brokerTicket: typeof b["brokerTicket"] === "string" || typeof b["brokerTicket"] === "number" ? String(b["brokerTicket"]) : null,
    fillPrice: typeof b["fillPrice"] === "number" ? Number(b["fillPrice"]) : null,
    executedVolume: typeof b["executedVolume"] === "number" ? Number(b["executedVolume"]) : null,
    mt5Retcode: typeof b["mt5Retcode"] === "number" ? Number(b["mt5Retcode"]) : null,
    brokerMessage: typeof b["brokerMessage"] === "string" ? String(b["brokerMessage"]) : null,
    // EA-side preflight refusals (PreTradeBrokerGuard, lot ceiling, maintenance,
    // command-type, etc.) carry their precise cause ONLY in the `reason` field —
    // there is no mt5Retcode/brokerMessage because the broker was never called.
    // Capture it so the row surfaces the real cause instead of EA_REJECTED_NO_DETAIL.
    eaReason: typeof b["reason"] === "string" ? String(b["reason"]) : null,
  });
  if (result.reason === "LIVE_RESULT_RECEIPT_CAPACITY") {
    res.status(503).json({ ...result, ...LIVE_SAFETY_ENVELOPE });
    return;
  }
  // Position Guardian — a confirmed entry fill (full or partial) starts
  // protection checks on its ticket; a filled close re-checks the remainder.
  const resulting = result.ok
    ? (result as { command?: { brokerTicket?: string | null; commandType?: string; payload?: unknown; status?: string } }).command : null;
  const filled = resulting && (resulting.status === "LIVE_FILLED" || resulting.status === "LIVE_PARTIALLY_FILLED") ? resulting : null;
  if (filled?.brokerTicket && /^PLACE_LIVE_/.test(filled.commandType ?? "")) {
    scheduleGuardian("LIVE", conn.userId!, filled.brokerTicket, "fill", connectionAccount(conn));
  } else if (filled?.commandType === "CLOSE_LIVE_POSITION") {
    const t = (filled.payload as Record<string, unknown> | null)?.["brokerTicket"];
    if (typeof t === "string" && t) scheduleGuardian("LIVE", conn.userId!, t, "fill", connectionAccount(conn));
  }
  // Task #1 — fill/reject changes user reservedRisk + positions; refresh pool.
  void (async () => {
    try {
      const { recomputeMasterPool } = await import("../lib/live/masterBridgePool.js");
      await recomputeMasterPool();
    } catch (err) {
      req.log.warn({ err }, "Master pool recompute after live-command-result failed");
    }
  })();
  res.status(result.ok ? 200 : 409).json({ ...result, ...LIVE_SAFETY_ENVELOPE });
});

// Coerce helpers for EA open-position snapshot fields. Two EA generations use
// different field names for the same broker truth, so ingest tolerates both.
function snapNumOrNull(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}
// MT5 reports 0.0 for "no stop/target". Treat 0 as absent so the UI never
// renders a phantom SL/TP of 0.00000.
function snapNonZeroOrNull(v: unknown): number | null {
  const n = snapNumOrNull(v);
  return n != null && n !== 0 ? n : null;
}
// Parse MT5 TimeToString "YYYY.MM.DD HH:MM:SS" (v1.50 `openTime`) or an ISO
// string (older `openedAt`). MT5 emits broker-server time without a zone; we
// record it as UTC — best-effort for the openedAt display stamp only, never
// fabricated. Returns null when unparseable.
function parseMt5Time(v: unknown): Date | null {
  if (typeof v !== "string" || v.trim() === "") return null;
  const s = v.trim();
  const m = s.match(/^(\d{4})\.(\d{2})\.(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], m[6] ? +m[6] : 0));
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

// ── Live open-positions snapshot ingest (shared) ───────────────────────────
// Both EA generations POST the broker's COMPLETE list of currently-open live
// positions for this bridge:
//   • v1.27–1.29 → /api/mt5/sync-live-positions (brokerTicket/stopLoss/
//     takeProfit/openedAt)
//   • v1.50+     → /api/mt5/positions-snapshot   (ticket/sl/tp/openTime)
// Same meaning → one shared ingest. Upserts on (userId, account, brokerTicket).
// Positions absent from the snapshot are NOT auto-closed here — auto-close is
// ALERT_ONLY; only ARX-initiated LIVE_FILLED closes are reconciled below
// (recording a close the broker already executed, never initiating one).
async function handleLivePositionsSnapshot(req: AugReq, res: Response): Promise<void> {
  const conn = requireLiveBridge(req, res);
  if (!conn) return;
  const b = (req.body ?? {}) as Record<string, unknown>;
  const positions = Array.isArray(b["positions"]) ? (b["positions"] as Array<Record<string, unknown>>) : [];

  // Resolve the ARX live command that opened a given broker ticket, if any.
  // Only an exact (userId, brokerTicket, LIVE_FILLED) match on THIS account
  // counts — we never fabricate a link. Used for both first-insert linkage and
  // later backfill.
  const account = connectionAccount(conn);
  const findFill = async (ownerId: number, tkt: string): Promise<{ commandId: string; executedVolume: number | null } | null> => {
    const fills = await db.select({
      commandId: arxLiveCommandsTable.commandId,
      executedVolume: arxLiveCommandsTable.executedVolume,
      bridgeConnectionId: arxLiveCommandsTable.bridgeConnectionId,
      accountLogin: arxLiveCommandsTable.accountLogin,
      brokerServer: arxLiveCommandsTable.brokerServer,
    })
      .from(arxLiveCommandsTable)
      .where(and(
        eq(arxLiveCommandsTable.userId, ownerId),
        eq(arxLiveCommandsTable.brokerTicket, tkt),
        eq(arxLiveCommandsTable.status, "LIVE_FILLED"),
      ));
    const own = fills.find((f) => sameBrokerAccountRef(f, account) === true);
    if (own) return own;
    // An old fill that names no account links only when it is the only one.
    return fills.length === 1 && sameBrokerAccountRef(fills[0]!, account) === null ? fills[0]! : null;
  };

  // Single clock for this sweep so all absence-evidence timestamps agree.
  const snapshotNow = new Date();
  // Broker tickets present in THIS reliable complete sweep — used to reset the
  // absence counter for re-confirmed positions and to detect absent ones.
  const presentTickets = new Set<string>();

  let upserts = 0;
  let ticketCollisions = 0;
  for (const p of positions) {
    // v1.50 sends `ticket`; v1.27 sent `brokerTicket`.
    const ticketRaw = p["brokerTicket"] ?? p["ticket"];
    const ticket = typeof ticketRaw === "string" || typeof ticketRaw === "number" ? String(ticketRaw) : null;
    const symbol = typeof p["symbol"] === "string" ? p["symbol"] : null;
    const side = typeof p["side"] === "string" ? p["side"] : null;
    const reportedVolume = snapNumOrNull(p["volume"]);
    const entryPrice = snapNumOrNull(p["entryPrice"]);
    // Listed by the broker: present, even when the rest cannot be stored.
    if (ticket) presentTickets.add(ticket);
    if (!ticket || !symbol || !side || reportedVolume == null || entryPrice == null) continue;
    // openedAt is display-only; a bad/missing time must not drop a real
    // position, so fall back to now() on first insert.
    const openedAt = parseMt5Time(p["openedAt"] ?? p["openTime"]) ?? new Date();

    // The same ticket can be open on another account of this trader: only this
    // account's own row is updated, never another account's.
    const existing = chooseSnapshotRow(
      await readLiveRowsByTicket({ userId: conn.userId!, ticket }), account, { symbol, side, entryPrice });
    const fill = existing?.sourceCommandId != null && Number(existing.volume) > 0 ? null : await findFill(conn.userId!, ticket);
    const volume = unroundedVolume(reportedVolume, [existing?.volume, fill?.executedVolume]);

    const common = {
      symbol,
      side,
      volume,
      entryPrice,
      currentPrice: snapNumOrNull(p["currentPrice"]),
      floatingPl: snapNumOrNull(p["floatingPl"]),
      stopLoss: snapNonZeroOrNull(p["stopLoss"] ?? p["sl"]),
      takeProfit: snapNonZeroOrNull(p["takeProfit"] ?? p["tp"]),
      bridgeConnectionId: conn.id,
      accountLogin: conn.accountNumber,
      brokerServer: conn.brokerName,
      lastSyncedAt: snapshotNow,
      // Position re-confirmed open by this reliable complete sweep → reset its
      // broker-absence evidence (matches nextAbsenceEvidence present-branch).
      brokerAbsentSnapshotCount: 0,
      firstBrokerAbsentAt: null,
      lastBrokerAbsentAt: null,
      lastReliableSnapshotAt: snapshotNow,
    };
    if (existing) {
      // Backfill the ARX command link if the snapshot row landed BEFORE the
      // command reached LIVE_FILLED (so it was inserted with no link). Without
      // this, a genuine ARX-placed position stays mislabeled broker_sync forever.
      // Only backfill when currently unlinked; never overwrite an existing link.
      let backfill: { sourceCommandId?: string } = {};
      if (existing.sourceCommandId == null) {
        if (fill) backfill = { sourceCommandId: fill.commandId };
      }
      await livePositionWriter.update(
        { ...common, ...backfill },
        eq(livePositionColumns.id, existing.id),
      );
    } else {
      // Link this snapshot position back to the ARX live command that opened it
      // (the broker ticket matches a LIVE_FILLED command for this user). When a
      // link exists the UI shows it as an ARX-placed live trade; with no link it
      // is honestly flagged as a broker-detected position opened outside ARX. We
      // NEVER fabricate a link — only an exact broker-ticket match counts.
      const linkId = fill?.commandId ?? null;
      const inserted = await livePositionWriter.insertReturning({
        userId: conn.userId!,
        brokerTicket: ticket,
        openedAt,
        sourceCommandId: linkId,
        ...common,
      }, { id: livePositionColumns.id }, true);
      if (inserted.length === 0) {
        // A key refused the row: the (user, ticket) key from before migration
        // 2026-12-03, or a concurrent sweep that already wrote it.
        const now = chooseSnapshotRow(
          await readLiveRowsByTicket({ userId: conn.userId!, ticket }), account, { symbol, side, entryPrice });
        if (now) {
          await livePositionWriter.update(common, eq(livePositionColumns.id, now.id));
        } else {
          ticketCollisions += 1;
          req.log.error({ userId: conn.userId, bridgeConnectionId: conn.id, ticket },
            "live position NOT STORED: another account of this trader holds this ticket and migration 2026-12-03_live_ticket_per_account is not applied");
          continue;
        }
      }
    }
    upserts += 1;
  }

  // Task #28 (T003) — forced reconciliation. Any position still marked open
  // (closedAt IS NULL) whose ticket has a LIVE_FILLED CLOSE command is a
  // ghost: the broker confirmed the close but the snapshot never cleared it
  // (e.g. the position dropped out of the EA snapshot before closedAt was
  // stamped). Stamp closedAt from broker truth. Still ALERT_ONLY — we never
  // initiate a close, only record one the broker already executed.
  let reconciledClosed = 0;
  try {
    reconciledClosed = await reconcileGhostClosedPositions(conn.userId!, snapshotNow);
  } catch (err) {
    req.log.warn({ err }, "sync-live-positions ghost-close reconciliation failed");
  }

  // Broker-Side Close Reconciliation Guardrail — consecutive reliable-absence
  // evidence. This sweep is a reliable COMPLETE broker snapshot (the EA pushes
  // the full open-position list), so any still-open, not-yet-reconciled row for
  // THIS user+bridge whose ticket is NOT in the snapshot is absent for this
  // sweep: increment its absence counter and stamp first/last-absent. Present
  // rows were already reset above (common). This only ACCUMULATES evidence —
  // it never stamps closed_at here. Best-effort; a failure must not fail ingest.
  try {
    const absentOpen = await livePositionLedger.select(
      {
        id: livePositionColumns.id,
        brokerTicket: livePositionColumns.brokerTicket,
      },
      {
        where: and(
          eq(livePositionColumns.userId, conn.userId!),
          eq(livePositionColumns.bridgeConnectionId, conn.id),
          isNull(livePositionColumns.closedAt),
          isNull(livePositionColumns.reconcileState),
        ),
      },
    );
    const absentIds = absentOpen
      .filter((r) => typeof r.brokerTicket === "string" && r.brokerTicket.length > 0 && !presentTickets.has(r.brokerTicket))
      .map((r) => r.id);
    if (absentIds.length > 0) {
      await livePositionWriter.update(
        {
          brokerAbsentSnapshotCount: sql`${livePositionColumns.brokerAbsentSnapshotCount} + 1`,
          lastBrokerAbsentAt: snapshotNow,
          lastReliableSnapshotAt: snapshotNow,
          firstBrokerAbsentAt: sql`coalesce(${livePositionColumns.firstBrokerAbsentAt}, ${snapshotNow})`,
        },
        and(
          eq(livePositionColumns.userId, conn.userId!),
          eq(livePositionColumns.bridgeConnectionId, conn.id),
          isNull(livePositionColumns.closedAt),
          isNull(livePositionColumns.reconcileState),
          inArray(livePositionColumns.id, absentIds),
        ),
      );
    }
  } catch (err) {
    req.log.warn({ err }, "sync-live-positions broker-absence evidence tracking failed");
  }

  // Stamp the bridge's "complete sweep landed" marker on EVERY snapshot,
  // including an EMPTY positions list (broker flat). The live position READ
  // layers use this — NOT row timestamps — as the reliability signal: a
  // stale/missing position row is treated as broker-confirmed-absent only when
  // this marker is recent (a reliable complete sweep excluded it). Stamping on
  // empty pushes is what lets a genuinely flat book clear, while a delayed or
  // absent snapshot leaves the marker stale so every open position stays
  // visible pending confirmation. Best-effort: a failed stamp must not fail the
  // ingest (the upserts above already landed).
  try {
    await updateConnection(conn.id, { lastPositionsSnapshotAt: new Date() });
  } catch (err) {
    req.log.warn({ err }, "sync-live-positions snapshot-marker stamp failed");
  }

  // Broker-Side Close Reconciliation Guardrail — DB-WRITE path. Runs ONLY when
  // the policy flag is explicitly enabled (default OFF → dry-run only). When on,
  // it stamps closed_at + reconcileState=RECONCILED_BROKER_ABSENT for rows that
  // satisfy ALL safety conditions (N consecutive reliable absences, min age, no
  // pending ARX close, same user/bridge). Never sends a broker command.
  // Best-effort + fire-and-forget so it cannot slow or fail the ingest.
  if (brokerAbsenceAutoReconcilePolicy.enabled) {
    void (async () => {
      try {
        await runBrokerAbsenceReconcile({ userId: conn.userId!, bridgeConnectionId: conn.id });
      } catch (err) {
        req.log.warn({ err }, "broker-absence auto-reconcile after sync-live-positions failed");
      }
    })();
  }

  // Task #1 — live position snapshot drives totalUserUnrealizedPnl; refresh pool.
  void (async () => {
    try {
      const { recomputeMasterPool } = await import("../lib/live/masterBridgePool.js");
      await recomputeMasterPool();
    } catch (err) {
      req.log.warn({ err }, "Master pool recompute after sync-live-positions failed");
    }
  })();
  // Task #333 — instant SSE push. This is the reliable complete broker
  // positions sweep that /me/live/account-stream reads (open positions +
  // floating P/L), so signal this user's stream to rebuild now instead of
  // waiting on its 3s fallback tick. Best-effort; never blocks the EA ACK.
  emitLiveAccountChanged(conn.userId ?? null);
  // Position Guardian — compare every governed open position against what
  // the broker just reported, restore a missing or widened stop through the
  // governed queue, escalate what it cannot fix. Never blocks the EA ACK.
  scheduleGuardian("LIVE", conn.userId!, null, "snapshot");
  res.json({ ok: true, upserts, received: positions.length, reconciledClosed, ticketCollisions, ...LIVE_SAFETY_ENVELOPE });
}

router.post("/mt5/sync-live-positions", bridgeAuthPerUserOnly, (req: AugReq, res) =>
  handleLivePositionsSnapshot(req, res),
);
// EA v1.50 renamed the push endpoint to /positions-snapshot (same payload
// meaning, ticket/sl/tp/openTime field names). Routes to the same ingest so
// real broker positions land in arx_live_positions instead of 404ing.
router.post("/mt5/positions-snapshot", bridgeAuthPerUserOnly, (req: AugReq, res) =>
  handleLivePositionsSnapshot(req, res),
);

// ── POST /api/mt5/pending-snapshot ─────────────────────────────────────────
// The EA (v1.55) pushes the terminal's COMPLETE pending-order list every cycle,
// right after its positions list. The list is recorded per bridge in memory
// (brokerHub/pendingOrderSweep.ts) so an order cancelled or deleted in the
// terminal stops being listed and counted as pending exposure once reliable
// sweeps in a row leave it out. Nothing is persisted, and no row or command
// status changes. A list whose count disagrees with its entries, or with an
// unreadable ticket, is acknowledged and ignored. Demo bridges post the same
// list to /api/mt5/demo-pending-snapshot (mt5DemoBridge.ts).
router.post("/mt5/pending-snapshot", bridgeAuthPerUserOnly, async (req: AugReq, res) => {
  const conn = requireLiveBridge(req, res);
  if (!conn) return;
  const sweep = pendingSweepFromBody(req.body);
  if (sweep.complete) recordPendingOrderSweep(conn.id, sweep.tickets, { reliable: terminalSweepIsReliable(conn) });
  res.json({ ok: true, received: sweep.received, recorded: sweep.complete, ...LIVE_SAFETY_ENVELOPE });
});

export default router;
