// Admin — Live Shared Account readiness + activation
//
// Unified surface that aggregates the existing scattered live/shared status
// endpoints into one consolidated panel the operator can consume.
//
// SAFETY (inviolable):
//   - All handlers are ADMIN/OWNER-gated.
//   - Zero side-effects from GET /readiness and POST /test-connection except
//     append-only audit rows. They MUST NOT insert into arx_live_commands,
//     MUST NOT contact the EA, and MUST NOT mutate any per-user state.
//   - POST /activate-step performs the explicit operator-confirmed DB writes
//     against global_trading_settings (mode/routing/flag toggles). It never
//     releases a stop (owner decision 1: POST /admin/trading/reset-kill is the
//     one audited release). It requires a typed confirmation phrase and writes a full
//     before/after audit row to admin_action_audit_log. It does NOT flip
//     the env-level master switch ARX_LIVE_BROKER_EXECUTION_ENABLED —
//     that remains a server-side operator-only env toggle.
//   - Account numbers are masked to the last 4 chars on every response.
//   - Raw bridge tokens / broker passwords / server URLs are never returned.
import { livePositionLedger, livePositionColumns } from "../lib/positions/ledger.js";
import { getConnection, type BrokerConnectionFacts } from "../lib/brokerHub/connections.js";
import express, { type IRouter, Router, type Request, type Response } from "express";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  db,
  usersTable,
  globalTradingSettingsTable,
  adminActionAuditLogTable,
  arxLiveCommandsTable,
  userMasterLiveAccessTable,
  liveRiskDisclosureAcceptancesTable,
} from "@workspace/db";
import {
  evaluateLivePhaseBDispatchGate,
  type LivePhaseBGateInput,
  MIN_LIVE_EA_VERSION,
  LIVE_HEARTBEAT_MAX_AGE_SEC,
} from "@workspace/domain/safety-contracts/livePhaseBDispatchGate";
import { liveBrokerExecutionEnabled } from "../lib/live/phaseBConfig.js";
import { heartbeatAgeSecondsFrom, isHeartbeatAgeSecondsFresh } from "../lib/brokerHub/freshness.js";
import { loadPlatformSettings, platformStopReport, platformStopWith, readPlatformSwitches } from "../lib/safety/platformSwitches.js";
import { engagePlatformStop } from "../lib/safety/platformStopWriter.js";
import { getMyArming } from "../lib/live/liveArming.js";
import { loadAndEvaluateMasterLiveBridgeGate } from "../lib/mt5/masterLiveBridgeGate.js";
import {
  detectCurrentConnectedBridge,
  maskBridgeEvidenceForUser,
} from "../lib/mt5/currentConnectedBridgeDetector.js";
import {
  ARX_LIVE_DEFAULT_ALLOWED_SYMBOLS,
  ARX_LIVE_DEFAULT_MAX_LOT_PER_MARKET,
} from "../lib/live/liveArming.js";
import { operatorRoleFromSession } from "../lib/security/adminRoleGate.js";

const router: IRouter = Router();
router.use(express.json());

// Unified confirmation phrase used across all live-shared activation surfaces
// (admin wizard, LiveSharedAccountPanel, ControlledLiveTestButton, scanner
// micro-test, live unlock card). Keeping it identical to
// `LIVE_CONFIRMATION_PHRASE` in `liveArming.ts` so operators see the exact
// same phrase everywhere they're asked to confirm a live action.
const ACTIVATION_CONFIRM_PHRASE = "ENABLE LIVE TRADING" as const;
const KILL_SWITCH_CONFIRM_PHRASE = "ENGAGE KILL SWITCH" as const;
/** Refusal code when an activation request asks to release a stop (owner decision 1). */
export const ACTIVATION_DOES_NOT_RELEASE_STOP = "ACTIVATION_DOES_NOT_RELEASE_STOP" as const;

function requireAdmin(
  req: Request,
  res: Response,
): { id: number; role: "ADMIN" | "OWNER" } | null {
  const sess = (req as Request & { authUser?: { id: number; role?: string } }).authUser;
  if (!sess?.id) {
    res.status(401).json({ ok: false, error: "AUTH_REQUIRED" });
    return null;
  }
  const role = operatorRoleFromSession(sess.role);
  if (!role) {
    res.status(403).json({ ok: false, error: "ADMIN_REQUIRED" });
    return null;
  }
  return { id: sess.id, role };
}

function maskAccount(num: string | null): string | null {
  if (!num) return null;
  const s = String(num);
  if (s.length <= 4) return `••${s}`;
  return `••••${s.slice(-4)}`;
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
async function writeAuditOn(
  exec: typeof db | Tx,
  args: {
    adminId: number;
    adminRole: string;
    action: string;
    before?: Record<string, unknown> | null;
    after?: Record<string, unknown> | null;
  },
): Promise<void> {
  // before_state / after_state are NOT NULL in DB with default {}; passing
  // explicit null violates the constraint, so coalesce to {} not null.
  await exec.insert(adminActionAuditLogTable).values({
    adminId: args.adminId,
    adminRole: args.adminRole,
    action: args.action,
    beforeState: (args.before ?? {}) as Record<string, unknown>,
    afterState: (args.after ?? {}) as Record<string, unknown>,
  });
}
async function writeAudit(args: {
  adminId: number;
  adminRole: string;
  action: string;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}): Promise<void> {
  await writeAuditOn(db, args);
}
// Best-effort audit: never throw — readiness/test-connection must not 500
// because the audit insert hiccupped.
async function tryAudit(
  req: Request,
  args: Parameters<typeof writeAudit>[0],
): Promise<void> {
  try {
    await writeAudit(args);
  } catch (e) {
    (req as Request & { log?: { warn: (o: unknown, m?: string) => void } }).log?.warn(
      { err: (e as Error).message, action: args.action },
      "live_shared_readiness_audit_write_failed",
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/admin/live-shared/readiness
// Consolidated read-only panel data. Append-only audit row.
// ─────────────────────────────────────────────────────────────────────────────
router.get("/admin/live-shared/readiness", async (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;

  try {
  // Switches from the one switch authority (lib/safety/platformSwitches);
  // missing/unreadable settings read as OFF, stop engaged, not armed.
  const { switches: sw, config: settingsRow } = await loadPlatformSettings();
  const masterSwitchEnvOnly = liveBrokerExecutionEnabled();
  // Effective master switch = env AND DB-armed. The DB flag is the admin-
  // controllable arm switch; the env var remains a hard kill override.
  const masterSwitch = sw.liveBrokerExecution.enabled;
  const liveBrokerExecutionArmedDb = sw.liveBrokerExecution.operatorArmed;

  // Master live bridge — detector + gate
  const detector = await detectCurrentConnectedBridge();
  const bridgeGate = await loadAndEvaluateMasterLiveBridgeGate();
  let pinnedBridge: BrokerConnectionFacts | null = null;
  if (settingsRow?.platformMasterBridgeConnectionId != null) {
    pinnedBridge = await getConnection(settingsRow.platformMasterBridgeConnectionId);
  }
  const bridgeForUi = pinnedBridge
    ? {
        connectionId: pinnedBridge.id,
        mode: pinnedBridge.mode,
        accountType: pinnedBridge.accountType,
        accountNumberMasked: maskAccount(pinnedBridge.accountNumber),
        brokerName: pinnedBridge.brokerName,
        eaVersion: pinnedBridge.eaVersion,
        lastHeartbeatAt: pinnedBridge.lastHeartbeat?.toISOString() ?? null,
        // Shared heartbeat policy: a heartbeat dated after the server's clock
        // has no verifiable age, so it is null, never 0.
        heartbeatAgeSeconds: heartbeatAgeSecondsFrom(pinnedBridge.lastHeartbeat, Date.now()),
        readOnlyMode: pinnedBridge.readOnlyMode,
        tokenRevokedAt: pinnedBridge.tokenRevokedAt?.toISOString() ?? null,
        // Task #30 — EA host clock drift surface (admin-only). SEVERE drift
        // additively blocks the Live Test cycle; WARN is informational.
        clockDriftSeconds: pinnedBridge.clockDriftSeconds ?? null,
        clockDriftSeverity: pinnedBridge.clockDriftSeverity ?? "OK",
      }
    : null;

  // Approved users
  const approvedUsersRaw = await db
    .select({
      userId: userMasterLiveAccessTable.userId,
      email: usersTable.email,
      approvedForMasterLive: userMasterLiveAccessTable.approvedForMasterLive,
      masterLiveTradingEnabled: userMasterLiveAccessTable.masterLiveTradingEnabled,
      status: userMasterLiveAccessTable.masterLiveStatus,
      maxLot: userMasterLiveAccessTable.maxLot,
      maxOpenPositions: userMasterLiveAccessTable.maxOpenPositions,
      maxExposurePerSymbolLots: userMasterLiveAccessTable.maxExposurePerSymbolLots,
      dailyLossLimitUsd: userMasterLiveAccessTable.dailyLossLimitUsd,
      allowedSymbols: userMasterLiveAccessTable.allowedSymbols,
      scannerLiveEnabled: userMasterLiveAccessTable.scannerLiveEnabled,
      approvedAt: userMasterLiveAccessTable.masterLiveApprovedAt,
    })
    .from(userMasterLiveAccessTable)
    .leftJoin(usersTable, eq(usersTable.id, userMasterLiveAccessTable.userId))
    .orderBy(desc(userMasterLiveAccessTable.masterLiveApprovedAt));
  const approvedUsersCount = approvedUsersRaw.filter(
    (u) => u.approvedForMasterLive === true,
  ).length;
  const activeUsersCount = approvedUsersRaw.filter(
    (u) => u.approvedForMasterLive === true && u.masterLiveTradingEnabled === true,
  ).length;

  // Open exposure across all users
  const openExposure = (
    await livePositionLedger.select(
      {
        lots: sql<number>`COALESCE(SUM(${livePositionColumns.volume}), 0)`,
        floatingPl: sql<number>`COALESCE(SUM(${livePositionColumns.floatingPl}), 0)`,
        n: sql<number>`COUNT(*)::int`,
      },
      { where: sql`${livePositionColumns.closedAt} IS NULL` },
    )
  )[0] ?? { lots: 0, floatingPl: 0, n: 0 };

  // Recent commands (last 25)
  const recentCmds = await db
    .select({
      id: arxLiveCommandsTable.id,
      userId: arxLiveCommandsTable.userId,
      symbol: arxLiveCommandsTable.symbol,
      side: arxLiveCommandsTable.side,
      volume: arxLiveCommandsTable.requestedVolume,
      status: arxLiveCommandsTable.status,
      blockReason: arxLiveCommandsTable.rejectionReason,
      createdAt: arxLiveCommandsTable.createdAt,
    })
    .from(arxLiveCommandsTable)
    .orderBy(desc(arxLiveCommandsTable.createdAt))
    .limit(25);

  // Recent audit
  const recentAudit = await db
    .select({
      id: adminActionAuditLogTable.id,
      adminId: adminActionAuditLogTable.adminId,
      adminRole: adminActionAuditLogTable.adminRole,
      action: adminActionAuditLogTable.action,
      createdAt: adminActionAuditLogTable.createdAt,
    })
    .from(adminActionAuditLogTable)
    .orderBy(desc(adminActionAuditLogTable.createdAt))
    .limit(50);

  const liveCount = await db
    .select({ n: sql<number>`COUNT(*)::int` })
    .from(arxLiveCommandsTable);

  const installStop = await platformStopWith(sw);

  await tryAudit(req, {
    adminId: admin.id,
    adminRole: admin.role,
    action: "ADMIN_VIEWED_LIVE_SHARED_READINESS",
    after: {
      arxLiveCommandsCount: Number(liveCount[0]?.n ?? 0),
      masterSwitch,
      platformMode: sw.platformMode,
      accountRoutingMode: settingsRow?.accountRoutingMode ?? "USER_OWNED_MT5",
    },
  });

  res.json({
    ok: true,
    architecture: {
      model: "EA_PULL",
      summary:
        "The operator runs MT5 with EA v1.27 on a Windows VPS. Broker credentials live only on that VPS. The API server never stores broker login/password. Trade commands are queued in arx_live_commands and pulled by the EA over HTTPS using a per-user bridge token.",
      brokerCredentialsOnServer: false,
    },
    globalSwitches: {
      // Effective master switch: env AND DB-armed. Treat THIS as the "is
      // live execution actually enabled?" signal for downstream logic.
      serverMasterSwitchEnabled: masterSwitch,
      // Source breakdown so the UI can distinguish "armed by admin via UI"
      // from "set via Replit Secret env var" (env is a hard-kill override).
      serverMasterSwitchEnvOnly: masterSwitchEnvOnly,
      liveBrokerExecutionArmedDb,
      liveBrokerExecutionArmedAt: sw.liveBrokerExecution.armedAt,
      liveBrokerExecutionArmedBy: sw.liveBrokerExecution.armedBy,
      liveBrokerExecutionArmedBridgeId: sw.liveBrokerExecution.armedBridgeId,
      platformMode: sw.platformMode,
      liveEnabled: sw.venueEnabled.LIVE,
      accountRoutingMode: settingsRow?.accountRoutingMode ?? "USER_OWNED_MT5",
      sharedLiveTradingEnabled: settingsRow?.sharedLiveTradingEnabled ?? false,
      masterBridgeLiveEnabled: settingsRow?.masterBridgeLiveEnabled ?? false,
      complianceReviewFlag: settingsRow?.complianceReviewFlag ?? false,
      emergencyKillSwitch: sw.emergencyStop.engaged,
      killSwitchEngagedAt: sw.emergencyStop.engagedAt,
      killSwitchReason: sw.emergencyStop.reason,
      // Either install-wide stop (platformStop()); the fields above name the
      // platform emergency stop this handler writes. platformStopReadable is
      // false when either stop could not be read (it then counts as engaged);
      // platformStopDetail names each engaged source's stored reason, "state
      // unreadable" / "settings missing" when it was not read.
      ...platformStopReport(installStop),
      platformStopReadable: installStop.readable,
      platformStopDetail: installStop.detail,
    },
    liveAccount: {
      pinnedBridge: bridgeForUi,
      detector: detector.ok
        ? { detected: true, bridge: maskBridgeEvidenceForUser(detector.bridge) }
        : {
            detected: false,
            primaryReason: detector.primaryReason,
            latestHint: detector.latestHint ? maskBridgeEvidenceForUser(detector.latestHint) : null,
          },
      // Raw detected bridge identity surfaced ONLY on this admin/owner-gated
      // endpoint so the operator can compare the typed account-confirmation
      // input against the actual EA-reported account number. Per the safety
      // notes, account numbers may be returned to OWNER/ADMIN sessions on
      // operator endpoints. Never returned to anonymous or user-scope routes.
      detectedAccountNumber: detector.ok ? detector.bridge.accountNumber : null,
      detectedBrokerName: detector.ok ? detector.bridge.brokerName : null,
      detectedServerName: detector.ok ? detector.bridge.serverName : null,
      gate: bridgeGate,
    },
    approvedUsers: {
      approvedCount: approvedUsersCount,
      activeCount: activeUsersCount,
      rows: approvedUsersRaw.map((u) => ({
        userId: u.userId,
        email: u.email,
        approved: u.approvedForMasterLive === true,
        tradingEnabled: u.masterLiveTradingEnabled === true,
        status: u.status,
        maxLot: u.maxLot,
        maxOpenPositions: u.maxOpenPositions,
        maxExposurePerSymbolLots: u.maxExposurePerSymbolLots,
        dailyLossLimitUsd: u.dailyLossLimitUsd,
        allowedSymbols: u.allowedSymbols,
        scannerLiveEnabled: u.scannerLiveEnabled,
        approvedAt: u.approvedAt,
      })),
    },
    openExposure: {
      totalOpenLots: Number(openExposure.lots ?? 0),
      totalFloatingPlUsd: Number(openExposure.floatingPl ?? 0),
      openPositionsCount: Number(openExposure.n ?? 0),
    },
    recentCommands: recentCmds.map((c) => ({
      id: c.id,
      userId: c.userId,
      symbol: c.symbol,
      side: c.side,
      volume: c.volume,
      status: c.status,
      blockReason: c.blockReason,
      createdAt: c.createdAt,
    })),
    recentAudit,
    arxLiveCommandsCount: Number(liveCount[0]?.n ?? 0),
    constants: {
      MIN_LIVE_EA_VERSION,
      LIVE_HEARTBEAT_MAX_AGE_SEC,
      DEFAULT_ALLOWED_SYMBOLS: ARX_LIVE_DEFAULT_ALLOWED_SYMBOLS,
      DEFAULT_MAX_LOT_PER_MARKET: ARX_LIVE_DEFAULT_MAX_LOT_PER_MARKET,
    },
    requiredConfirmationPhrases: {
      activate: ACTIVATION_CONFIRM_PHRASE,
      killSwitch: KILL_SWITCH_CONFIRM_PHRASE,
    },
    safetyEnvelope: {
      didCreateLiveCommand: false,
      didDispatchToMt5: false,
      didMutateAnyUserState: false,
    },
  });
  } catch (err) {
    // Never leak INTERNAL_ERROR / stack traces / DB errors to the page.
    // Return a safe structured shape so the UI can render "not_configured"
    // chips and a meaningful banner instead of a raw error string.
    (req as Request & { log?: { error: (o: unknown, m?: string) => void } }).log?.error(
      { err: (err as Error).message, stack: (err as Error).stack },
      "admin_live_shared_readiness_failed_safely",
    );
    const envOnly = (() => { try { return liveBrokerExecutionEnabled(); } catch { return false; } })();
    // Every value below is a fail-closed stand-in, NOT a reading: the kill
    // switch reads "engaged", counts and exposure read 0 so older consumers
    // never see "safe". `readable: false` on each section (and `degraded`)
    // tells a client to show "could not be loaded" instead of these values.
    res.status(200).json({
      ok: true,
      degraded: true,
      degradedReason: "READINESS_QUERY_FAILED",
      message:
        "Live Shared readiness could not be loaded (a server query failed). The kill switch, arm state, bridge, approved users and open exposure are unknown, not zero. This report does not block or allow live dispatch; each dispatch runs its own gates.",
      architecture: { model: "EA_PULL", brokerCredentialsOnServer: false },
      globalSwitches: {
        readable: false,
        // Effective switch = env AND the operator arm, and the arm was not
        // read: never report it on (the env value alone is below).
        serverMasterSwitchEnabled: false,
        serverMasterSwitchEnvOnly: envOnly,
        liveBrokerExecutionArmedDb: false,
        liveBrokerExecutionArmedAt: null,
        liveBrokerExecutionArmedBy: null,
        liveBrokerExecutionArmedBridgeId: null,
        platformMode: "UNKNOWN",
        liveEnabled: false,
        accountRoutingMode: "USER_OWNED_MT5",
        sharedLiveTradingEnabled: false,
        masterBridgeLiveEnabled: false,
        complianceReviewFlag: false,
        emergencyKillSwitch: true,
        killSwitchEngagedAt: null,
        killSwitchReason: null,
        platformStopEngaged: true,
        platformStopSources: ["platform_emergency_stop", "safety_core_kill_switch"],
        platformStopReason: null,
        platformStopReadable: false,
        platformStopDetail: { platform_emergency_stop: "state unreadable", safety_core_kill_switch: "state unreadable" },
      },
      liveAccount: {
        readable: false,
        pinnedBridge: null,
        detector: { detected: false, primaryReason: "READINESS_DEGRADED" },
        detectedAccountNumber: null,
        detectedBrokerName: null,
        detectedServerName: null,
        gate: { decision: "BLOCKED", primaryReason: "READINESS_DEGRADED" },
      },
      approvedUsers: { readable: false, approvedCount: 0, activeCount: 0, rows: [] },
      openExposure: { readable: false, totalOpenLots: 0, totalFloatingPlUsd: 0, openPositionsCount: 0 },
      recentCommands: [],
      recentAudit: [],
      arxLiveCommandsCount: 0,
      constants: {
        MIN_LIVE_EA_VERSION,
        LIVE_HEARTBEAT_MAX_AGE_SEC,
        DEFAULT_ALLOWED_SYMBOLS: ARX_LIVE_DEFAULT_ALLOWED_SYMBOLS,
        DEFAULT_MAX_LOT_PER_MARKET: ARX_LIVE_DEFAULT_MAX_LOT_PER_MARKET,
      },
      requiredConfirmationPhrases: {
        activate: ACTIVATION_CONFIRM_PHRASE,
        killSwitch: KILL_SWITCH_CONFIRM_PHRASE,
      },
      safetyEnvelope: {
        didCreateLiveCommand: false,
        didDispatchToMt5: false,
        didMutateAnyUserState: false,
      },
      canAttemptLiveTest: false,
      lastUpdated: new Date().toISOString(),
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/live-shared/test-connection
// Run the master-live bridge detector + master-live gate. Dry-run only.
// ─────────────────────────────────────────────────────────────────────────────
router.post("/admin/live-shared/test-connection", async (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;

  const detector = await detectCurrentConnectedBridge();
  const bridgeGate = await loadAndEvaluateMasterLiveBridgeGate();

  // Switches from the one switch authority (missing/unreadable → strict).
  const sw = await readPlatformSwitches();
  const masterSwitch = sw.liveBrokerExecution.enabled;

  // Run the 16-gate Phase B evaluator from the operator's own perspective so
  // the response shows exactly which gates would block a real dispatch right
  // now. This is a pure function — no DB writes to arx_live_commands.
  let preflight: ReturnType<typeof evaluateLivePhaseBDispatchGate> | null = null;
  if (detector.ok) {
    const access = (
      await db
        .select()
        .from(userMasterLiveAccessTable)
        .where(eq(userMasterLiveAccessTable.userId, admin.id))
        .limit(1)
    )[0] ?? null;
    const arming = await getMyArming(admin.id);
    const disclosure =
      (
        await db
          .select({ id: liveRiskDisclosureAcceptancesTable.id })
          .from(liveRiskDisclosureAcceptancesTable)
          .where(eq(liveRiskDisclosureAcceptancesTable.userId, admin.id))
          .limit(1)
      ).length > 0;
    const realisedToday = await livePositionLedger.select(
      {
        pnl: sql<number>`COALESCE(SUM(${livePositionColumns.floatingPl}), 0)`,
      },
      {
        where: and(
          eq(livePositionColumns.userId, admin.id),
          sql`${livePositionColumns.closedAt} >= NOW() - INTERVAL '24 hours'`,
        ),
      },
    );
    const realisedDailyLossUsd = Math.max(0, -Number(realisedToday[0]?.pnl ?? 0));
    const input: LivePhaseBGateInput = {
      liveBrokerExecutionEnabled: masterSwitch,
      globalLiveEnabled: sw.venueEnabled.LIVE,
      userLiveApproved: access?.approvedForMasterLive ?? false,
      userArmed: arming?.isArmed ?? false,
      // Dry run only: either install-wide stop (platformStop()) shows as the
      // kill-switch gate failing, as the Risk Governor would refuse the order.
      killSwitchEngaged:
        (arming?.killSwitchEngaged ?? false) || (await platformStopWith(sw)).engaged,
      bridgeAccountType: detector.bridge.accountType ?? null,
      bridgeHeartbeatAgeSec: detector.bridge.heartbeatAgeSec,
      // Display only: lets gate 7 say a heartbeat with no age is dated after
      // the server's clock rather than "No heartbeat received yet".
      bridgeLastHeartbeatAt:
        detector.bridge.lastHeartbeat && Number.isFinite(detector.bridge.lastHeartbeat.getTime())
          ? detector.bridge.lastHeartbeat.toISOString()
          : null,
      bridgeEaVersion: detector.bridge.eaVersion,
      bridgeEnableLiveExecution: detector.bridge.eaInputs.enableLiveExecution,
      bridgeReadOnlyMode: detector.bridge.eaInputs.readOnlyMode,
      bridgeTerminalConnected: detector.bridge.eaInputs.terminalConnected,
      bridgeAlgoTradingAllowed: detector.bridge.eaInputs.algoTradingAllowed,
      commandSymbol: "EURUSD",
      commandVolume: 0.01,
      commandHasStopLoss: true,
      allowedSymbols:
        access?.allowedSymbols && access.allowedSymbols.length > 0
          ? access.allowedSymbols
          : ARX_LIVE_DEFAULT_ALLOWED_SYMBOLS,
      maxLotForSymbol:
        access?.maxLot ?? ARX_LIVE_DEFAULT_MAX_LOT_PER_MARKET["EURUSD"] ?? 0.01,
      dailyLossLimitUsd: access?.dailyLossLimitUsd ?? 0,
      realisedDailyLossUsd,
      requireStopLoss: access?.requireStopLoss ?? true,
      adminAllowNoStopLoss: false,
      requireTakeProfit: access?.requireTakeProfit ?? true,
      adminAllowNoTakeProfit: false,
      commandHasTakeProfit: true,
      disclosureAccepted: disclosure,
    };
    preflight = evaluateLivePhaseBDispatchGate(input);
  }

  const liveCountAfter = Number(
    (await db.select({ n: sql<number>`COUNT(*)::int` }).from(arxLiveCommandsTable))[0]?.n ?? 0,
  );

  await writeAudit({
    adminId: admin.id,
    adminRole: admin.role,
    action: "ADMIN_RAN_LIVE_SHARED_TEST_CONNECTION",
    after: {
      detectorOk: detector.ok,
      detectorPrimaryReason: detector.ok ? null : detector.primaryReason,
      bridgeGateDecision: bridgeGate.decision,
      bridgeGatePrimaryReason: bridgeGate.decision === "BLOCKED" ? bridgeGate.primaryReason : null,
      preflightDecision: preflight?.decision ?? null,
      preflightPrimaryReason: preflight?.primaryReason ?? null,
      arxLiveCommandsAfter: liveCountAfter,
    },
  });

  res.json({
    ok: true,
    isDryRun: true,
    detector: detector.ok
      ? { detected: true, bridge: maskBridgeEvidenceForUser(detector.bridge) }
      : { detected: false, primaryReason: detector.primaryReason },
    bridgeGate,
    preflight: preflight
      ? {
          decision: preflight.decision,
          primaryReason: preflight.primaryReason,
          blockReasons: preflight.blockReasons,
          gates: preflight.gates,
          evaluatedAt: preflight.evaluatedAt,
        }
      : null,
    arxLiveCommandsAfter: liveCountAfter,
    safetyEnvelope: {
      didCreateLiveCommand: false,
      didDispatchToMt5: false,
      didCallOrderSend: false,
    },
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/live-shared/activate-step
// Atomic operator-confirmed write to global_trading_settings. Requires
// typed confirmation phrase. Does NOT flip the env-level master switch.
//
// Body:
//   confirmationPhrase: "ENABLE LIVE TRADING"  // mandatory
//   accountRoutingMode?: "SHARED_MASTER_MT5"            // optional
//   sharedLiveTradingEnabled?: boolean                  // optional
//   masterBridgeLiveEnabled?: boolean                   // optional
//   platformMode?: "DEMO" | "LIVE"                      // optional
//   liveEnabled?: boolean                               // optional
//   releaseKillSwitch                                   // REFUSED (409): activation never
//                                                       // releases a stop (owner decision 1)
// ─────────────────────────────────────────────────────────────────────────────
router.post("/admin/live-shared/activate-step", async (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  // Phase 22V: switch-based flow. Accept `{ confirm: true }` from the new
  // switch+modal UI; legacy typed phrase still accepted for back-compat
  // with CI tests until the next sweep.
  const confirmed = body.confirm === true || body.confirmationPhrase === ACTIVATION_CONFIRM_PHRASE;
  if (!confirmed) {
    res.status(400).json({
      ok: false,
      error: "CONFIRMATION_REQUIRED",
      detail: "Send { confirm: true } from the switch-based UI.",
    });
    return;
  }

  const settingsRow = (await db.select().from(globalTradingSettingsTable).limit(1))[0];
  if (!settingsRow) {
    res.status(500).json({ ok: false, error: "SETTINGS_ROW_MISSING" });
    return;
  }

  // Build the patch first so we can compute the post-write state and reject
  // dangerous combinations atomically BEFORE writing.
  const patch: Partial<typeof globalTradingSettingsTable.$inferInsert> = {
    updatedAt: new Date(),
  };
  if (body.accountRoutingMode === "SHARED_MASTER_MT5" || body.accountRoutingMode === "USER_OWNED_MT5") {
    patch.accountRoutingMode = body.accountRoutingMode;
    patch.sharedLiveConnectionId =
      body.accountRoutingMode === "SHARED_MASTER_MT5"
        ? settingsRow.platformMasterBridgeConnectionId
        : null;
  }
  if (typeof body.sharedLiveTradingEnabled === "boolean") {
    patch.sharedLiveTradingEnabled = body.sharedLiveTradingEnabled;
  }
  if (typeof body.masterBridgeLiveEnabled === "boolean") {
    patch.masterBridgeLiveEnabled = body.masterBridgeLiveEnabled;
  }
  if (body.platformMode === "DEMO" || body.platformMode === "LIVE" || body.platformMode === "OFF" || body.platformMode === "SIMULATED") {
    patch.platformMode = body.platformMode;
  }
  if (typeof body.liveEnabled === "boolean") {
    patch.liveEnabled = body.liveEnabled;
  }
  // Owner decision 1: live activation never releases a stop. A release is its
  // own explicit, audited operation (releasePlatformStop via
  // POST /api/admin/trading/reset-kill). Nothing is written here.
  if (body.releaseKillSwitch !== undefined && body.releaseKillSwitch !== false) {
    res.status(409).json({
      ok: false,
      error: ACTIVATION_DOES_NOT_RELEASE_STOP,
      detail:
        "Live activation does not release the emergency stop. Release it separately with POST /api/admin/trading/reset-kill (operator role and a reason are required; the release is audited), then repeat this activation step without releaseKillSwitch.",
      releaseEndpoint: "/api/admin/trading/reset-kill",
    });
    return;
  }

  // Compute the post-write state (current + patch) for precondition checks.
  const projected = {
    accountRoutingMode: patch.accountRoutingMode ?? settingsRow.accountRoutingMode,
    sharedLiveTradingEnabled: patch.sharedLiveTradingEnabled ?? settingsRow.sharedLiveTradingEnabled,
    masterBridgeLiveEnabled: patch.masterBridgeLiveEnabled ?? settingsRow.masterBridgeLiveEnabled,
    platformMode: patch.platformMode ?? settingsRow.platformMode,
    liveEnabled: patch.liveEnabled ?? settingsRow.liveEnabled,
    emergencyKillSwitch: patch.emergencyKillSwitch ?? settingsRow.emergencyKillSwitch,
    platformMasterBridgeConnectionId: settingsRow.platformMasterBridgeConnectionId,
  };

  // Refuse to activate shared-live unless a pinned master bridge exists.
  const wantsSharedOn =
    projected.accountRoutingMode === "SHARED_MASTER_MT5" ||
    projected.sharedLiveTradingEnabled === true ||
    projected.masterBridgeLiveEnabled === true;
  if (wantsSharedOn && projected.platformMasterBridgeConnectionId == null) {
    res.status(409).json({
      ok: false,
      error: "MASTER_BRIDGE_NOT_PINNED",
      detail:
        "Pin a master bridge first via POST /api/admin/master-bridge/snapshot (the operator must attach EA v1.27 to the LIVE master MT5 chart).",
    });
    return;
  }

  // FOOTGUN GUARD: any of (platformMode=LIVE, liveEnabled=true) MUST happen against a fully shared-mode posture — routing
  // SHARED_MASTER_MT5 + both shared flags on + bridge pinned. Otherwise the
  // legacy per-user Phase B dispatch surface could be reached unintentionally.
  const touchingLiveControls =
    body.platformMode === "LIVE" ||
    body.liveEnabled === true;
  if (touchingLiveControls) {
    const sharedPostureOk =
      projected.accountRoutingMode === "SHARED_MASTER_MT5" &&
      projected.sharedLiveTradingEnabled === true &&
      projected.masterBridgeLiveEnabled === true &&
      projected.platformMasterBridgeConnectionId != null;
    if (!sharedPostureOk) {
      res.status(409).json({
        ok: false,
        error: "SHARED_POSTURE_REQUIRED_FOR_LIVE_CONTROLS",
        detail:
          "platformMode=LIVE and liveEnabled=true may only be applied while accountRoutingMode=SHARED_MASTER_MT5, sharedLiveTradingEnabled=true, masterBridgeLiveEnabled=true, and a master bridge is pinned. Switch shared posture on first in earlier steps.",
        projected,
      });
      return;
    }
  }

  const before = {
    accountRoutingMode: settingsRow.accountRoutingMode,
    sharedLiveTradingEnabled: settingsRow.sharedLiveTradingEnabled,
    masterBridgeLiveEnabled: settingsRow.masterBridgeLiveEnabled,
    platformMode: settingsRow.platformMode,
    liveEnabled: settingsRow.liveEnabled,
    emergencyKillSwitch: settingsRow.emergencyKillSwitch,
    sharedLiveConnectionId: settingsRow.sharedLiveConnectionId,
  };

  // ATOMIC: settings update + audit insert in a single DB transaction.
  // Either both happen or neither — no silent state mutation without trail.
  const after = await db.transaction(async (tx) => {
    await tx
      .update(globalTradingSettingsTable)
      .set(patch)
      .where(eq(globalTradingSettingsTable.id, settingsRow.id));
    const post = (await tx.select().from(globalTradingSettingsTable).limit(1))[0]!;
    await writeAuditOn(tx, {
      adminId: admin.id,
      adminRole: admin.role,
      action: "ADMIN_ACTIVATED_LIVE_SHARED_STEP",
      before,
      after: {
        accountRoutingMode: post.accountRoutingMode,
        sharedLiveTradingEnabled: post.sharedLiveTradingEnabled,
        masterBridgeLiveEnabled: post.masterBridgeLiveEnabled,
        platformMode: post.platformMode,
        liveEnabled: post.liveEnabled,
        emergencyKillSwitch: post.emergencyKillSwitch,
        sharedLiveConnectionId: post.sharedLiveConnectionId,
      },
    });
    return post;
  });

  res.json({
    ok: true,
    before,
    after: {
      accountRoutingMode: after.accountRoutingMode,
      sharedLiveTradingEnabled: after.sharedLiveTradingEnabled,
      masterBridgeLiveEnabled: after.masterBridgeLiveEnabled,
      platformMode: after.platformMode,
      liveEnabled: after.liveEnabled,
      emergencyKillSwitch: after.emergencyKillSwitch,
      sharedLiveConnectionId: after.sharedLiveConnectionId,
    },
    reminder:
      "Server-side env switch ARX_LIVE_BROKER_EXECUTION_ENABLED must also be set to 'true' for the Phase B 16-gate evaluator to consider PASS. The default remains deny.",
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/live-shared/kill-switch
// Operator-confirmed kill switch engage.
// ─────────────────────────────────────────────────────────────────────────────
router.post("/admin/live-shared/kill-switch", async (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.confirm !== true && body.confirmationPhrase !== KILL_SWITCH_CONFIRM_PHRASE) {
    res.status(400).json({
      ok: false,
      error: "CONFIRMATION_REQUIRED",
      detail: "Send { confirm: true } from the switch-based UI.",
    });
    return;
  }
  const reason = typeof body.reason === "string" && body.reason.length > 0 ? body.reason : "ADMIN_INITIATED";
  const settingsRow = (await db.select().from(globalTradingSettingsTable).limit(1))[0];
  if (!settingsRow) {
    res.status(500).json({ ok: false, error: "SETTINGS_ROW_MISSING" });
    return;
  }
  // ATOMIC: kill-switch flip + audit insert in a single transaction.
  await db.transaction(async (tx) => {
    // The one engage writer (every settings row, reason/time/actor), inside
    // this transaction; the shared posture below is this handler's own write.
    await engagePlatformStop({ reason, actorUserId: admin.id, source: "admin_live_shared_kill_switch" }, tx);
    await tx
      .update(globalTradingSettingsTable)
      .set({
        sharedLiveTradingEnabled: false,
        masterBridgeLiveEnabled: false,
        updatedAt: new Date(),
      })
      .where(eq(globalTradingSettingsTable.id, settingsRow.id));
    await writeAuditOn(tx, {
      adminId: admin.id,
      adminRole: admin.role,
      action: "ADMIN_ENGAGED_LIVE_SHARED_KILL_SWITCH",
      before: {
        emergencyKillSwitch: settingsRow.emergencyKillSwitch,
        sharedLiveTradingEnabled: settingsRow.sharedLiveTradingEnabled,
        masterBridgeLiveEnabled: settingsRow.masterBridgeLiveEnabled,
      },
      after: {
        emergencyKillSwitch: true,
        sharedLiveTradingEnabled: false,
        masterBridgeLiveEnabled: false,
        killSwitchReason: reason,
      },
    });
  });
  res.json({ ok: true, killSwitchEngaged: true, reason });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/live-shared/arm-live-execution
// Admin-only. Flips `liveBrokerExecutionArmed=true` ONLY when every pre-arm
// safety check passes (server-side re-validation) + typed confirmation phrase
// + exact account/broker/server confirmation. Writes a full before/after
// audit row capturing who/old/new/bridge/account/broker/server/reason.
// Emergency kill switch always blocks; if engaged, returns 409.
// ─────────────────────────────────────────────────────────────────────────────
router.post("/admin/live-shared/arm-live-execution", async (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (body.confirm !== true && body.confirmationPhrase !== ACTIVATION_CONFIRM_PHRASE) {
    res.status(400).json({
      ok: false, error: "CONFIRMATION_REQUIRED",
      detail: "Send { confirm: true } from the switch-based UI.",
    });
    return;
  }

  const settingsRow = (await db.select().from(globalTradingSettingsTable).limit(1))[0] ?? null;
  if (!settingsRow) { res.status(500).json({ ok: false, error: "SETTINGS_ROW_MISSING" }); return; }
  // The switch preconditions come from the one switch authority (strictest
  // row wins); the raw row above is only the write target and audit snapshot.
  const sw = await readPlatformSwitches();
  // Both install-wide stops (the platform emergency stop and the safety-core
  // kill switch), as dispatch reads them; unreadable counts as engaged.
  const stop = await platformStopWith(sw);

  // A stop trumps everything: never arm live while either stop is engaged.
  if (stop.engaged) {
    res.status(409).json({
      ok: false, error: "KILL_SWITCH_ACTIVE",
      detail: `${stop.reason ?? "A platform stop is engaged."} Release it before arming live execution.`,
      platformStopSources: stop.sources,
    });
    return;
  }

  // Detect freshest live bridge and validate the confirmation triple.
  const detector = await detectCurrentConnectedBridge();
  if (!detector.ok) {
    res.status(409).json({
      ok: false, error: "NO_LIVE_BRIDGE_DETECTED",
      detail: detector.primaryReason,
    });
    return;
  }
  const detected = {
    account: String(detector.bridge.accountNumber ?? "").trim(),
    broker: String(detector.bridge.brokerName ?? "").trim(),
    server: String(detector.bridge.serverName ?? "").trim(),
  };
  const confirmed = {
    account: typeof body.accountConfirm === "string" ? body.accountConfirm.trim() : "",
    broker: typeof body.brokerConfirm === "string" ? body.brokerConfirm.trim() : "",
    server: typeof body.serverConfirm === "string" ? body.serverConfirm.trim() : "",
  };
  const mismatches: string[] = [];
  if (!detected.account || confirmed.account !== detected.account) mismatches.push(`account expected="${detected.account}" got="${confirmed.account}"`);
  if (!detected.broker || confirmed.broker !== detected.broker) mismatches.push(`broker expected="${detected.broker}" got="${confirmed.broker}"`);
  if (!detected.server || confirmed.server !== detected.server) mismatches.push(`server expected="${detected.server}" got="${confirmed.server}"`);
  if (mismatches.length > 0) {
    res.status(400).json({
      ok: false, error: "BRIDGE_IDENTITY_MISMATCH",
      detail: "All three identity fields must match the detected live bridge exactly (after trimming).",
      mismatches,
      expected: detected,
    });
    return;
  }

  // Pre-arm gate re-validation: every condition the UI checklist enforces
  // must also be true at the server before we flip the flag. This list MUST
  // stay in sync with `useChecklist()` in live-shared-activation.tsx — both
  // sides answer the same question, and divergence is the kind of bug that
  // gets people in trouble in live trading.
  const fresh = isHeartbeatAgeSecondsFresh(detector.bridge.heartbeatAgeSec);
  const eaOk =
    detector.bridge.eaVersion != null &&
    detector.bridge.eaVersion >= MIN_LIVE_EA_VERSION;
  const liveAcct = detector.bridge.accountType === "live" || detector.bridge.accountType === "real";
  const eaIn = detector.bridge.eaInputs ?? {};
  // Re-load the approved users so we can re-check approval + caps server-side.
  // Mirrors the checklist's `approved_users` + `user_limits` IDs.
  const approvedRows = await db
    .select({
      approved: userMasterLiveAccessTable.approvedForMasterLive,
      maxLot: userMasterLiveAccessTable.maxLot,
    })
    .from(userMasterLiveAccessTable);
  const approvedCount = approvedRows.filter((r) => r.approved === true).length;
  const approvedWithCaps = approvedRows.filter(
    (r) => r.approved === true && r.maxLot != null,
  ).length;
  const pinnedId = settingsRow.platformMasterBridgeConnectionId;
  const preArm: Array<{ id: string; ok: boolean }> = [
    {
      id: "bridge_pinned",
      ok: pinnedId != null && pinnedId === detector.bridge.bridgeId,
    },
    { id: "ea_on_live_chart", ok: liveAcct },
    { id: "heartbeat", ok: fresh },
    { id: "ea_version", ok: eaOk },
    { id: "read_only_off", ok: eaIn.readOnlyMode === false },
    { id: "enable_live_execution", ok: eaIn.enableLiveExecution === true },
    { id: "terminal_connected", ok: eaIn.terminalConnected === true },
    { id: "algo_trading_allowed", ok: eaIn.algoTradingAllowed === true },
    { id: "routing_shared", ok: settingsRow.accountRoutingMode === "SHARED_MASTER_MT5" },
    { id: "master_bridge_mode_live", ok: settingsRow.masterBridgeLiveEnabled === true },
    { id: "shared_live_enabled", ok: settingsRow.sharedLiveTradingEnabled === true },
    { id: "platform_mode_live", ok: sw.platformMode === "LIVE" },
    { id: "live_enabled", ok: sw.venueEnabled.LIVE },
    { id: "kill_released", ok: sw.readable && stop.readable && !stop.engaged },
    { id: "approved_users", ok: approvedCount > 0 },
    { id: "user_limits", ok: approvedWithCaps > 0 && approvedWithCaps === approvedCount },
  ];
  const failed = preArm.filter((c) => !c.ok).map((c) => c.id);
  if (failed.length > 0) {
    res.status(409).json({
      ok: false, error: "PRE_ARM_CHECKS_FAILED",
      failedChecks: failed,
    });
    return;
  }

  const reason = typeof body.reason === "string" && body.reason.length > 0 ? body.reason : "ADMIN_ARMED_VIA_COCKPIT";
  const before = {
    liveBrokerExecutionArmed: settingsRow.liveBrokerExecutionArmed,
    liveBrokerExecutionArmedAt: settingsRow.liveBrokerExecutionArmedAt,
    liveBrokerExecutionArmedBy: settingsRow.liveBrokerExecutionArmedBy,
    liveBrokerExecutionArmedBridgeId: settingsRow.liveBrokerExecutionArmedBridgeId,
  };
  const armedAt = new Date();
  await db.transaction(async (tx) => {
    await tx.update(globalTradingSettingsTable).set({
      liveBrokerExecutionArmed: true,
      liveBrokerExecutionArmedAt: armedAt,
      liveBrokerExecutionArmedBy: admin.id,
      liveBrokerExecutionArmedBridgeId: detector.bridge.bridgeId,
      updatedAt: armedAt,
    }).where(eq(globalTradingSettingsTable.id, settingsRow.id));
    await writeAuditOn(tx, {
      adminId: admin.id,
      adminRole: admin.role,
      action: "ADMIN_ARMED_LIVE_BROKER_EXECUTION",
      before,
      after: {
        liveBrokerExecutionArmed: true,
        liveBrokerExecutionArmedAt: armedAt.toISOString(),
        liveBrokerExecutionArmedBy: admin.id,
        liveBrokerExecutionArmedBridgeId: detector.bridge.bridgeId,
        bridgeAccountNumber: detected.account,
        bridgeBroker: detected.broker,
        bridgeServer: detected.server,
        reason,
      },
    });
  });
  res.json({
    ok: true, armed: true,
    armedAt: armedAt.toISOString(),
    armedBy: admin.id,
    armedBridgeId: detector.bridge.bridgeId,
    reason,
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/admin/live-shared/disarm-live-execution
// Admin-only. Immediately flips `liveBrokerExecutionArmed=false`. No
// pre-arm gates required — disarm always succeeds (it's a fail-closed
// action). Writes a full audit row.
// ─────────────────────────────────────────────────────────────────────────────
router.post("/admin/live-shared/disarm-live-execution", async (req, res) => {
  const admin = requireAdmin(req, res);
  if (!admin) return;
  const body = (req.body ?? {}) as Record<string, unknown>;
  const reason = typeof body.reason === "string" && body.reason.length > 0 ? body.reason : "ADMIN_DISARMED";
  const settingsRow = (await db.select().from(globalTradingSettingsTable).limit(1))[0] ?? null;
  if (!settingsRow) { res.status(500).json({ ok: false, error: "SETTINGS_ROW_MISSING" }); return; }
  const before = {
    liveBrokerExecutionArmed: settingsRow.liveBrokerExecutionArmed,
    liveBrokerExecutionArmedAt: settingsRow.liveBrokerExecutionArmedAt,
    liveBrokerExecutionArmedBy: settingsRow.liveBrokerExecutionArmedBy,
    liveBrokerExecutionArmedBridgeId: settingsRow.liveBrokerExecutionArmedBridgeId,
  };
  await db.transaction(async (tx) => {
    await tx.update(globalTradingSettingsTable).set({
      liveBrokerExecutionArmed: false,
      liveBrokerExecutionArmedAt: null,
      liveBrokerExecutionArmedBy: null,
      liveBrokerExecutionArmedBridgeId: null,
      updatedAt: new Date(),
    }).where(eq(globalTradingSettingsTable.id, settingsRow.id));
    await writeAuditOn(tx, {
      adminId: admin.id,
      adminRole: admin.role,
      action: "ADMIN_DISARMED_LIVE_BROKER_EXECUTION",
      before,
      after: { liveBrokerExecutionArmed: false, reason },
    });
  });
  res.json({ ok: true, disarmed: true, reason });
});

export default router;
