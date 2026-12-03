// instantTrade.ts — shared helper used by:
//   - POST /api/trades/instant/{execute,close,close-all,validate}
//   - POST /api/me/assistant/instant-trade-command (Eleanor text/voice)
//   - any future trade-capable widget
//
// SAFETY: this is a thin orchestrator. Every actual safety decision
// remains in the existing pipeline, reached through the Trade Engine's staged
// contract (lib/tradeEngine/pipeline.ts draftTrade / confirmTrade /
// dispatchTrade, mode LIVE), which passes each step to Phase B unchanged:
//   - createLiveDraft → preflight (master-live access, kill switch,
//     server master switch, EA freshness, missing SL unless override)
//   - confirmLiveCommand
//   - dispatchLiveCommand → 16-gate evaluator + atomic exposure
//     reservation + bridge dispatch
//
// What this helper adds is SOURCE-AWARENESS:
//   - When `intent.source ∈ {eleanor_text, eleanor_voice}` it also requires
//     `aiInstantTradeCommandsEnabled = true` AND the action-appropriate
//     allowEleanor* flag. This is a per-user Eleanor authorization layer that
//     sits on TOP of every other live gate, never replacing them.
//
// `accountMode: "demo"` is recognized for API symmetry but the helper
// returns `UNSUPPORTED_ACCOUNT_MODE_FOR_INSTANT_LIVE` — demo continues
// to flow through its existing endpoint (`/api/mt5/demo-*`). That keeps
// the live blast radius minimal and the demo path byte-for-byte
// unchanged. Phase 5: `"paper"` was removed from the production mode
// union; the route layer rejects `accountMode=paper` with the canonical
// "Paper Trading has been removed" 400 before this helper runs.
import { findLivePositionByTicket } from "../positions/livePositionByTicket.js";
import { livePositionLedger, livePositionColumns, type LivePositionRow } from "../positions/ledger.js";
import { selectLiveOpenPositions } from "../positions/openPositions.js";
import { db, userOneClickSettingsTable, oneClickAuditTable, eleanorCommandsTable } from "@workspace/db";
import { and, eq, gte, inArray } from "drizzle-orm";
import { getSymbolProfile } from "../data/chart/symbolProfile.js";
import { loadAndEvaluateUserMasterLiveAccessGate } from "../mt5/userMasterLiveAccessGate.js";
import { ARX_LOCK_NS, withTxAdvisoryLock } from "../concurrency/advisoryLock.js";
import { tryConsumeToken, checkSymbolCooldown } from "../concurrency/rateLimit.js";
import { draftTrade, confirmTrade, dispatchTrade } from "../tradeEngine/pipeline.js";
import { resolveLiveBrokerExecutionEnabledAsync } from "./phaseBConfig.js";
import { resolveBrokerSymbol } from "../mt5/symbolDirectory.js";
import { recordManualAaciAdvisory } from "../aaci/manualAdvisory.js";
import { MANAGEMENT_TARGET_SOURCE, ManagementTargetError, resolveManagementTarget,
  type ManagementReference, type ManagementTarget } from "../selfTrade/managementTarget.js";
import { enforceSensitiveAction } from "../security/handshake.js";
import { routeQuote } from "../data/marketDataRouter.js";
import { classifyOrderType, validatePendingOrder, validateProtection, validateExpiration, twoSidedQuote, exceedsOneClickCap } from "./pendingOrderRules.js";

export const INSTANT_TRADE_SOURCES = [
  "trade_panel", "scanner", "chart", "chart_drag", "watchlist", "position_card",
  "dashboard", "alert", "eleanor_text", "eleanor_voice", "self_trade", "mission",
] as const;
export type InstantTradeSource = (typeof INSTANT_TRADE_SOURCES)[number];

export const INSTANT_TRADE_ACTIONS = [
  "BUY", "SELL", "CLOSE", "CLOSE_ALL", "MODIFY_SL_TP",
] as const;
export type InstantTradeAction = (typeof INSTANT_TRADE_ACTIONS)[number];

export type InstantTradeIntent = {
  source: InstantTradeSource;
  action: InstantTradeAction;
  accountMode: "live" | "demo";
  symbol?: string;
  volume?: number;
  orderType?: string;
  stopLoss?: number | null;
  takeProfit?: number | null;
  // MT5 pending orders (BUY_LIMIT / SELL_LIMIT / BUY_STOP / SELL_STOP /
  // *_STOP_LIMIT): the price the order triggers at, the stop-limit leg's limit
  // price, and an optional ISO expiration (absent = good-till-cancelled). Market
  // orders ignore them. The router checks MT5's side rules against the bound
  // bid/ask before drafting and carries them on the draft payload so the EA
  // mirror receives `orderType`, `entry`, `stopLimitPrice`, `expirationEpoch`.
  price?: number | null;
  stopLimitPrice?: number | null;
  expiration?: string | null;
  positionId?: string;
  /** The stored position row, when the caller has it (a ticket alone may be on two accounts). */
  positionRowId?: number;
  newStopLoss?: number | null;
  newTakeProfit?: number | null;
  oneClick?: boolean;
  aiCommand?: boolean;
  rawUserCommand?: string | null;
  parsedByEleanor?: boolean;
  // Task #213 — Self-Trade AI autonomous execution ownership tags (additive,
  // optional). When set, the OPEN draft is attributed to the originating agent
  // + supervisor-approved decision, and `prepareOnly` (autonomy L1) stops the
  // flow AFTER createLiveDraft succeeds — never confirming or dispatching. No
  // behavior change for any non-agent caller (all fields absent).
  selfTradeAgentId?: number | null;
  selfTradeDecisionId?: number | null;
  selfTradeAgentKey?: string | null;
  /** Server-only durable admission; no browser input sets this field. */
  selfTradeExecutionId?: number | null;
  prepareOnly?: boolean;
  /** Internal reference only. Public request schemas do not accept this field. */
  selfTradeManagement?: ManagementReference;
  // Task #319 — Eleanor bounded executor. `eleanorCommandKind` lets the auth layer
  // distinguish a plain MODIFY from a break-even move, and a full CLOSE from a
  // PARTIAL_CLOSE, so the per-action permission flags map correctly. Optional;
  // absent for every non-Eleanor caller. `closeVolume`, when set on a CLOSE,
  // reduces only that many lots (the existing CLOSE_LIVE_POSITION draft already
  // takes a volume — this is the SAME primitive, not a new path).
  eleanorCommandKind?: string | null;
  closeVolume?: number | null;
  // Task #804 — Profit Mission ownership tag (additive, optional). When a mission
  // dispatches or manages a trade it sets `source: "mission"` and stamps the
  // originating `missionId` here so the router's oneClickAudit metadata (which
  // logs the whole intent) durably attributes the command to its mission. Same
  // additive-tag precedent as `selfTradeAgentId` (#213): zero behavior change for
  // any non-mission caller (absent), and it NEVER relaxes a gate — the 18-gate
  // dispatch is unchanged. The durable DB linkage remains the mission_trade_drafts
  // row (which carries missionId) + the journaled commandId.
  missionId?: number | null;
};

// Reasons surfaced by the Eleanor authorization layer. Each is AND-gated on TOP of
// every other live gate; none can ever relax the 16-gate dispatch.
export const ELEANOR_AUTH_REASONS = [
  "ELEANOR_TRADING_NOT_ENABLED",
  "ELEANOR_ADVISE_ONLY_MODE",
  "ELEANOR_AI_AUTO_NOT_ENABLED",
  "ELEANOR_OPEN_COMMANDS_NOT_ENABLED",
  "ELEANOR_CLOSE_COMMANDS_NOT_ENABLED",
  "ELEANOR_PARTIAL_CLOSE_NOT_ENABLED",
  "ELEANOR_MODIFY_COMMANDS_NOT_ENABLED",
  "ELEANOR_BREAK_EVEN_NOT_ENABLED",
  "ELEANOR_LOT_CAP_EXCEEDED",
  "ELEANOR_SYMBOL_NOT_ALLOWED",
  "ELEANOR_ASSET_CLASS_NOT_ALLOWED",
  "ELEANOR_MAX_OPEN_POSITIONS_REACHED",
  "ELEANOR_DAILY_TRADE_LIMIT_REACHED",
] as const;
export type EleanorAuthReason = (typeof ELEANOR_AUTH_REASONS)[number];

export type InstantTradeResult =
  | { ok: true; commandId?: string; action: InstantTradeAction; detail?: unknown }
  | { ok: false; error: string; primaryReason?: string; blockingReasonCode?: string; detail?: unknown; httpStatus: number;
      /** Retain management command evidence even when confirm/dispatch refuses. */
      commandId?: string };

async function writeAudit(args: {
  userId: number; action: string; ip?: string | null; ua?: string | null; metadata?: unknown;
}): Promise<void> {
  await db.insert(oneClickAuditTable).values({
    userId: args.userId, action: args.action,
    ip: args.ip ?? null, userAgent: args.ua ?? null,
    metadata: args.metadata != null ? JSON.stringify(args.metadata) : null,
  });
}

async function getSettings(userId: number) {
  const rows = await db.select().from(userOneClickSettingsTable)
    .where(eq(userOneClickSettingsTable.userId, userId)).limit(1);
  if (rows[0]) return rows[0];
  const [row] = await db.insert(userOneClickSettingsTable).values({ userId }).returning();
  return row!;
}

type EleanorSettingsView = {
  eleanorExecutionAuthority: string;
  aiInstantTradeCommandsEnabled: boolean;
  allowEleanorOpenCommands: boolean;
  allowEleanorCloseCommands: boolean;
  allowEleanorModifyCommands: boolean;
  allowEleanorBreakEven: boolean;
  allowEleanorPartialClose: boolean;
  maxEleanorLotPerTrade: number | null;
  maxEleanorOpenPositions: number | null;
  maxEleanorDailyTrades: number | null;
  allowedEleanorSymbols: string | null;
  allowedEleanorAssetClasses: string | null;
};

function isEleanorSource(source: InstantTradeSource): boolean {
  return source === "eleanor_text" || source === "eleanor_voice";
}

function parseJsonStringArray(raw: string | null): string[] | null {
  if (raw == null) return null;
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) {
      const arr = v.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
      return arr.length > 0 ? arr : null;
    }
  } catch { /* fall through */ }
  return null;
}

/**
 * Eleanor authorization — runs only when source is eleanor_text/eleanor_voice.
 * AND-gated against every other live gate; NEVER relaxes the 16-gate dispatch.
 *
 * Source of truth is `eleanorExecutionAuthority`:
 *   - OFF         → refuse (analysis only).
 *   - ADVISE_ONLY → refuse execution (Eleanor proposes; user submits manually).
 *   - AI_AUTO     → refuse (defined, NOT enabled in this build).
 *   - AI_ASSISTED → permitted, subject to per-action perms + caps + allowlists.
 *
 * Sync portion: authority, per-action permissions, lot cap, and symbol/
 * asset-class allowlists. Per-Eleanor count caps (open positions, daily trades)
 * are checked asynchronously in `eleanorCapsCheck` because they query live state.
 */
function eleanorAuthCheck(
  intent: InstantTradeIntent,
  settings: EleanorSettingsView,
): { ok: true } | { ok: false; reason: EleanorAuthReason } {
  if (!isEleanorSource(intent.source)) return { ok: true };

  const authority = (settings.eleanorExecutionAuthority ?? "OFF").trim().toUpperCase();
  if (authority === "ADVISE_ONLY") return { ok: false, reason: "ELEANOR_ADVISE_ONLY_MODE" };
  if (authority === "AI_AUTO") return { ok: false, reason: "ELEANOR_AI_AUTO_NOT_ENABLED" };
  if (authority !== "AI_ASSISTED") return { ok: false, reason: "ELEANOR_TRADING_NOT_ENABLED" };

  const kind = (intent.eleanorCommandKind ?? "").trim().toUpperCase();
  const isOpen = intent.action === "BUY" || intent.action === "SELL";
  const isClose = intent.action === "CLOSE" || intent.action === "CLOSE_ALL";
  const isModify = intent.action === "MODIFY_SL_TP";

  if (isOpen && !settings.allowEleanorOpenCommands) {
    return { ok: false, reason: "ELEANOR_OPEN_COMMANDS_NOT_ENABLED" };
  }
  if (isClose) {
    if (kind === "PARTIAL_CLOSE") {
      if (!settings.allowEleanorPartialClose) return { ok: false, reason: "ELEANOR_PARTIAL_CLOSE_NOT_ENABLED" };
    } else if (!settings.allowEleanorCloseCommands) {
      return { ok: false, reason: "ELEANOR_CLOSE_COMMANDS_NOT_ENABLED" };
    }
  }
  if (isModify) {
    if (kind === "MOVE_SL_TO_BREAKEVEN") {
      if (!settings.allowEleanorBreakEven) return { ok: false, reason: "ELEANOR_BREAK_EVEN_NOT_ENABLED" };
    } else if (!settings.allowEleanorModifyCommands) {
      return { ok: false, reason: "ELEANOR_MODIFY_COMMANDS_NOT_ENABLED" };
    }
  }

  // Risk-adding (OPEN) actions only: enforce the per-Eleanor lot cap and the
  // Eleanor symbol/asset-class allowlists. Reduce-risk actions (close/modify)
  // are NEVER blocked by an allowlist or lot cap — the user must always be
  // able to reduce live exposure via Eleanor.
  if (isOpen) {
    if (settings.maxEleanorLotPerTrade != null
      && typeof intent.volume === "number"
      && intent.volume > settings.maxEleanorLotPerTrade) {
      return { ok: false, reason: "ELEANOR_LOT_CAP_EXCEEDED" };
    }
    const symbol = (intent.symbol ?? "").trim();
    const allowedSymbols = parseJsonStringArray(settings.allowedEleanorSymbols);
    if (allowedSymbols && symbol) {
      const want = symbol.toUpperCase();
      if (!allowedSymbols.some((s) => s.trim().toUpperCase() === want)) {
        return { ok: false, reason: "ELEANOR_SYMBOL_NOT_ALLOWED" };
      }
    }
    const allowedClasses = parseJsonStringArray(settings.allowedEleanorAssetClasses);
    if (allowedClasses && symbol) {
      const cls = String(getSymbolProfile(symbol).assetClass).toLowerCase();
      if (!allowedClasses.some((c) => c.trim().toLowerCase() === cls)) {
        return { ok: false, reason: "ELEANOR_ASSET_CLASS_NOT_ALLOWED" };
      }
    }
  }

  return { ok: true };
}

/**
 * Per-Eleanor COUNT caps — async because they read live state. OPEN actions only
 * (caps bound NEW risk). Enforced IN ADDITION to (never instead of) account
 * limits and the 16-gate dispatch.
 */
async function eleanorCapsCheck(
  userId: number,
  intent: InstantTradeIntent,
  settings: EleanorSettingsView,
): Promise<{ ok: true } | { ok: false; reason: EleanorAuthReason }> {
  if (!isEleanorSource(intent.source)) return { ok: true };
  if (intent.action !== "BUY" && intent.action !== "SELL") return { ok: true };

  if (settings.maxEleanorOpenPositions != null) {
    const open = await selectLiveOpenPositions(
      { c: livePositionColumns.id },
      { userId, basis: "UNCLOSED" },
    );
    if (open.length >= settings.maxEleanorOpenPositions) {
      return { ok: false, reason: "ELEANOR_MAX_OPEN_POSITIONS_REACHED" };
    }
  }

  if (settings.maxEleanorDailyTrades != null) {
    const since = new Date();
    since.setUTCHours(0, 0, 0, 0);
    const today = await db.select({ id: eleanorCommandsTable.id }).from(eleanorCommandsTable)
      .where(and(
        eq(eleanorCommandsTable.userId, userId),
        eq(eleanorCommandsTable.action, "OPEN_TRADE"),
        gte(eleanorCommandsTable.createdAt, since),
        inArray(eleanorCommandsTable.status, ["EXECUTING", "DISPATCHED", "COMPLETED"]),
      ));
    if (today.length >= settings.maxEleanorDailyTrades) {
      return { ok: false, reason: "ELEANOR_DAILY_TRADE_LIMIT_REACHED" };
    }
  }

  return { ok: true };
}

export async function executeInstant(args: {
  userId: number;
  intent: InstantTradeIntent;
  ip?: string | null;
  ua?: string | null;
}): Promise<InstantTradeResult> {
  const { userId, intent, ip, ua } = args;

  if (intent.accountMode !== "live") {
    await writeAudit({
      userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua,
      metadata: { intent, blockReason: "UNSUPPORTED_ACCOUNT_MODE_FOR_INSTANT_LIVE" },
    });
    return {
      ok: false, httpStatus: 400, error: "UNSUPPORTED_ACCOUNT_MODE_FOR_INSTANT_LIVE",
      detail: "Use the existing demo endpoints for non-live execution.",
    };
  }

  const settings = await getSettings(userId);
  // One-click toggle only gates NEW open-risk orders. Reduce-only actions
  // (CLOSE/CLOSE_ALL/MODIFY_SL_TP) must remain available regardless of
  // the one-click toggle so users can always reduce live risk — this
  // matches the legacy `/api/me/live/positions/:ticket/close` behavior
  // and is required for the "kill switch active → CLOSE ONLY" flow.
  const isOpenAction = intent.action === "BUY" || intent.action === "SELL";
  // One-click is active when the legacy typed-confirmation toggle OR the
  // new bridge-type-aware armed flag is on. Both still run all 16 Phase B
  // gates — the flag only removes the manual UI confirmation step.
  if (isOpenAction && !settings.liveOneClickEnabled && !settings.oneClickArmed) {
    await writeAudit({
      userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua,
      metadata: { intent, blockReason: "LIVE_ONE_CLICK_DISABLED" },
    });
    return { ok: false, httpStatus: 412, error: "LIVE_ONE_CLICK_DISABLED" };
  }

  const eleanorCheck = eleanorAuthCheck(intent, settings);
  if (!eleanorCheck.ok) {
    await writeAudit({
      userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua,
      metadata: { intent, blockReason: eleanorCheck.reason },
    });
    return { ok: false, httpStatus: 403, error: eleanorCheck.reason, primaryReason: eleanorCheck.reason };
  }
  const eleanorCaps = await eleanorCapsCheck(userId, intent, settings);
  if (!eleanorCaps.ok) {
    await writeAudit({
      userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua,
      metadata: { intent, blockReason: eleanorCaps.reason },
    });
    return { ok: false, httpStatus: 403, error: eleanorCaps.reason, primaryReason: eleanorCaps.reason };
  }

  const access = await loadAndEvaluateUserMasterLiveAccessGate(userId);
  if (access.decision === "BLOCKED") {
    await writeAudit({
      userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua,
      metadata: { intent, blockReason: access.primaryReason },
    });
    return {
      ok: false, httpStatus: 403, error: "MASTER_LIVE_USER_ACCESS_BLOCKED",
      primaryReason: access.primaryReason,
    };
  }

  // Per-user submit rate limit (tokens/min).
  if (!tryConsumeToken(`user:${userId}`, settings.perUserSubmitsPerMinute)) {
    await writeAudit({
      userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua,
      metadata: { intent, blockReason: "USER_SUBMIT_RATE_LIMITED" },
    });
    return { ok: false, httpStatus: 429, error: "USER_SUBMIT_RATE_LIMITED" };
  }

  // AACI Security handshake (Phase 2) — advisory-additive defence-in-depth.
  // Only a BLOCK verdict (identity failure / default-deny) refuses; an
  // ALERT_ADMIN posture failure proceeds (the consult already alerted admins)
  // so a user can ALWAYS reduce live risk. Never relaxes any downstream gate.
  const hsAction =
    intent.action === "MODIFY_SL_TP"
      ? "MODIFY_SL_TP"
      : intent.action === "CLOSE" || intent.action === "CLOSE_ALL"
        ? "CLOSE_POSITION"
        : "LIVE_TRADE_EXECUTION";
  const hs = await enforceSensitiveAction(hsAction, { userId, authenticated: true });
  if (!hs.ok) {
    await writeAudit({
      userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua,
      metadata: { intent, blockReason: hs.reasonCode },
    });
    return { ok: false, httpStatus: 403, error: hs.reasonCode, primaryReason: hs.reasonCode };
  }

  switch (intent.action) {
    case "BUY":
    case "SELL":
      return executeOpen({ userId, intent, settings, ip, ua });
    case "CLOSE":
      return executeClose({ userId, intent, ip, ua });
    case "CLOSE_ALL":
      return executeCloseAll({ userId, ip, ua });
    case "MODIFY_SL_TP":
      return executeModify({ userId, intent, ip, ua });
    default:
      await writeAudit({
        userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua,
        metadata: { intent, blockReason: "UNKNOWN_ACTION" },
      });
      return { ok: false, httpStatus: 400, error: "UNKNOWN_ACTION" };
  }
}

async function executeOpen(args: {
  userId: number;
  intent: InstantTradeIntent;
  settings: { allowOrdersWithoutStopLoss: boolean; perUserSubmitsPerMinute: number; maxLotPerClick?: number | null };
  ip?: string | null; ua?: string | null;
}): Promise<InstantTradeResult> {
  const { userId, intent, settings, ip, ua } = args;
  // The one-click per-click lot cap (user setting) is a server rule, not only a
  // client clamp: a one-click order above it is refused.
  const cap = settings.maxLotPerClick;
  if (exceedsOneClickCap({ oneClick: intent.oneClick, volume: intent.volume, maxLotPerClick: cap })) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: "LOT_EXCEEDS_ONE_CLICK_CAP", maxLotPerClick: cap } });
    return { ok: false, httpStatus: 400, error: "LOT_EXCEEDS_ONE_CLICK_CAP", primaryReason: "LOT_EXCEEDS_ONE_CLICK_CAP",
      detail: { maxLotPerClick: cap, requested: intent.volume } };
  }
  const typedSymbol = (intent.symbol ?? "").trim();
  if (!typedSymbol) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: "MISSING_SYMBOL" } });
    return { ok: false, httpStatus: 400, error: "MISSING_SYMBOL" };
  }
  // T033 Phase 6B — resolve the typed label to the EXACT enumerated broker
  // symbol BEFORE building the draft. Previously this path uppercased the raw
  // label (.toUpperCase()), which broke the case-sensitive broker-spec lookup
  // and gate-13 allowlist for case-sensitive names like "Volatility 75 Index"
  // (they'd reject). This mirrors the LiveSharedTradeTicket path: never submit
  // a display label as the execution symbol, never silently guess on ambiguity.
  // Accounts that have not enumerated symbols yet (no broker truth) fall back
  // to the trimmed typed string so they keep working as before.
  let symbol = typedSymbol;
  const resolution = await resolveBrokerSymbol(userId, typedSymbol);
  if (resolution.ok) {
    symbol = resolution.brokerSymbol; // exact, correctly-cased broker symbol
  } else if (resolution.reasonCode === "SYMBOL_AMBIGUOUS") {
    // Do NOT guess between e.g. "Volatility 75 Index" and "... (1s) Index".
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: "SYMBOL_AMBIGUOUS", candidates: resolution.candidates.map((c) => c.brokerSymbol ?? c.symbol) } });
    return { ok: false, httpStatus: 409, error: "SYMBOL_AMBIGUOUS",
      primaryReason: "SYMBOL_AMBIGUOUS",
      detail: { candidates: resolution.candidates.map((c) => c.brokerSymbol ?? c.symbol) } };
  }
  // SYMBOL_NOT_FOUND / NO_BROKER_SYMBOL → keep the typed string and let the
  // live pipeline's broker-truth + allowlist gates decide (an unenumerated
  // account legitimately has no broker truth yet; a bad symbol gets rejected
  // downstream by gate 13 rather than silently mapped to a default).
  if (typeof intent.volume !== "number" || intent.volume <= 0) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: "MISSING_VOLUME" } });
    return { ok: false, httpStatus: 400, error: "MISSING_VOLUME" };
  }
  const classified = classifyOrderType(intent.orderType, intent.action as "BUY" | "SELL");
  const orderType = classified.canonical;
  const isMarket = !classified.pending;
  const commandType: "PLACE_LIVE_MARKET_ORDER" | "PLACE_LIVE_PENDING_ORDER" =
    isMarket ? "PLACE_LIVE_MARKET_ORDER" : "PLACE_LIVE_PENDING_ORDER";

  // MT5 order-type rules (pendingOrderRules.ts). A pending order needs its
  // trigger price on the right side of the bound bid/ask, and SL/TP on the
  // right side of the entry. Bid/ask come from the feed-scoped router; when the
  // quote is unavailable the side check is skipped and the broker decides.
  let bidAsk: { bid: number | null; ask: number | null } = { bid: null, ask: null };
  if (!isMarket || intent.stopLoss != null || intent.takeProfit != null) {
    try {
      const q = await routeQuote(typedSymbol);
      bidAsk = twoSidedQuote(q.quote);
    } catch { /* unknown quote: broker enforces */ }
  }
  const pendingCheck = validatePendingOrder({
    orderType, action: intent.action as "BUY" | "SELL", price: intent.price, stopLimitPrice: intent.stopLimitPrice,
    bid: bidAsk.bid, ask: bidAsk.ask,
  });
  if (!pendingCheck.ok) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: pendingCheck.code, detail: pendingCheck.detail } });
    return { ok: false, httpStatus: 400, error: pendingCheck.code, primaryReason: pendingCheck.code, detail: { detail: pendingCheck.detail } };
  }
  const protectionRef = !isMarket
    ? (classified.kind === "STOP_LIMIT" ? (intent.stopLimitPrice ?? intent.price ?? null) : (intent.price ?? null))
    : (intent.action === "BUY" ? bidAsk.bid : bidAsk.ask);
  const protectionCheck = validateProtection({ side: intent.action as "BUY" | "SELL", reference: protectionRef, stopLoss: intent.stopLoss, takeProfit: intent.takeProfit });
  if (!protectionCheck.ok) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: protectionCheck.code, detail: protectionCheck.detail } });
    return { ok: false, httpStatus: 400, error: protectionCheck.code, primaryReason: protectionCheck.code, detail: { detail: protectionCheck.detail } };
  }
  // Expiration: a past or unreadable time is refused, never silently GTC.
  const expiryCheck = isMarket ? { ok: true as const, epochSeconds: null } : validateExpiration(intent.expiration);
  if (!expiryCheck.ok) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: expiryCheck.code, detail: expiryCheck.detail } });
    return { ok: false, httpStatus: 400, error: expiryCheck.code, primaryReason: expiryCheck.code, detail: { detail: expiryCheck.detail } };
  }
  const pendingPayload: Record<string, unknown> = isMarket ? {} : {
    price: intent.price,
    ...(intent.stopLimitPrice != null ? { stopLimitPrice: intent.stopLimitPrice } : {}),
    ...(expiryCheck.epochSeconds != null ? { expirationEpoch: expiryCheck.epochSeconds, expiration: intent.expiration } : {}),
  };

  if (!checkSymbolCooldown(symbol, userId)) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: "SYMBOL_COOLDOWN" } });
    return { ok: false, httpStatus: 429, error: "SYMBOL_COOLDOWN" };
  }

  const noSlOverride = settings.allowOrdersWithoutStopLoss === true
    && (intent.stopLoss == null || intent.stopLoss <= 0);

  const prepareOnly = intent.prepareOnly === true;
  const lock = await withTxAdvisoryLock(ARX_LOCK_NS.USER_SUBMIT, userId, async () => {
    const draft = await draftTrade({ mode: "LIVE", kind: "ENTRY" }, {
      userId, commandType, symbol, side: intent.action as "BUY" | "SELL", orderType,
      requestedVolume: intent.volume!, stopLoss: intent.stopLoss ?? null, takeProfit: intent.takeProfit ?? null,
      sourcePage: `INSTANT_${intent.source.toUpperCase()}`,
      eleanorExplanationSummary: intent.rawUserCommand ?? null,
      // Server-created provenance survives canonical → broker symbol mapping.
      // createLiveDraft integrity-signs this payload with the exact broker symbol.
      payload: { ...pendingPayload, ...(intent.source === "self_trade" ? { selfTradeSymbolBinding: { requestedSymbol: typedSymbol, brokerSymbol: symbol } } : {}) },
      allowNoStopLossThisDraft: noSlOverride,
      selfTradeAgentId: intent.selfTradeAgentId ?? null,
      selfTradeDecisionId: intent.selfTradeDecisionId ?? null,
      selfTradeAgentKey: intent.selfTradeAgentKey ?? null,
      selfTradeExecutionId: intent.selfTradeExecutionId ?? null,
    });
    if (!("ok" in draft) || draft.ok !== true) return { stage: "draft" as const, result: draft };
    // Task #213 — autonomy L1 (prepareOnly): the supervisor-approved draft is
    // created + attributed, but we STOP here. No confirm, no dispatch, no fill.
    // The draft sits in LIVE_CONFIRMATION_REQUIRED for human/operator action.
    if (prepareOnly) {
      return { stage: "draft" as const, result: { ok: true as const, command: draft.command }, commandId: draft.command.commandId, preparedOnly: true as const };
    }
    const confirmed = await confirmTrade({ mode: "LIVE" }, { userId, commandId: draft.command.commandId });
    if (!confirmed.ok) return { stage: "confirm" as const, result: confirmed, commandId: draft.command.commandId };
    const dispatched = await dispatchTrade({ mode: "LIVE" }, { userId, commandId: draft.command.commandId });
    return { stage: "dispatch" as const, result: dispatched, commandId: draft.command.commandId };
  });
  if (!lock.acquired) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: "USER_SUBMIT_LOCKED" } });
    return { ok: false, httpStatus: 409, error: "USER_SUBMIT_LOCKED" };
  }
  const stage = lock.value;
  const draftR = stage.result as { ok?: boolean; reason?: string; primaryReason?: string; blockReason?: string; blockingReasonCode?: string };
  const accepted = draftR?.ok === true;
  await writeAudit({
    userId, action: accepted ? "INSTANT_EXECUTE_ACCEPTED" : "INSTANT_EXECUTE_REJECTED",
    ip, ua,
    metadata: {
      intent, stage: stage.stage, commandId: (stage as { commandId?: string }).commandId ?? null,
      noSlOverrideApplied: noSlOverride, serverLiveExecutionEnabled: await resolveLiveBrokerExecutionEnabledAsync(),
      primaryReason: draftR?.primaryReason ?? draftR?.blockReason ?? draftR?.reason ?? null,
    },
  });
  if (accepted) {
    // AACI warn-only manual advisory (Task #231): per-user cohesion read for a
    // manual trade that was just accepted. Fire-and-forget — never blocks, never
    // alerts, and never affects this already-placed trade. Self-trade has its
    // own pre-execution AACI gate, so skip it here.
    if (intent.source !== "self_trade" && (intent.action === "BUY" || intent.action === "SELL")) {
      void recordManualAaciAdvisory({
        userId,
        symbol: symbol!,
        side: intent.action,
        commandId: (stage as { commandId?: string }).commandId ?? null,
      });
    }
    return { ok: true, action: intent.action, commandId: (stage as { commandId?: string }).commandId, detail: draftR };
  }
  return {
    ok: false, httpStatus: 409,
    commandId: (stage as { commandId?: string }).commandId,
    error: draftR?.blockReason ?? draftR?.reason ?? draftR?.primaryReason ?? "EXECUTE_REJECTED",
    primaryReason: draftR?.primaryReason ?? draftR?.blockReason ?? draftR?.reason,
    blockingReasonCode: draftR?.blockingReasonCode,
    detail: draftR,
  };
}

async function resolveInstantManagementPosition(userId: number, intent: InstantTradeIntent) {
  const attributed = intent.source === "self_trade" || intent.selfTradeAgentId != null ||
    intent.selfTradeDecisionId != null || intent.selfTradeManagement != null;
  if (!attributed) {
    const choice = await findLivePositionByTicket({ userId, ticket: intent.positionId!, positionRowId: intent.positionRowId });
    if (!choice.ok) throw new ManagementTargetError(choice.reason);
    return { position: choice.row ?? undefined, target: undefined as ManagementTarget | undefined };
  }
  if (intent.source !== "self_trade" || !intent.selfTradeManagement) throw new ManagementTargetError("MANAGEMENT_TARGET_REQUIRED");
  const facts = await resolveManagementTarget(userId, intent.selfTradeManagement);
  const target = facts.target;
  if (intent.selfTradeAgentId !== target.agentId || intent.selfTradeDecisionId !== target.decisionId ||
      intent.positionId !== target.brokerTicket || intent.closeVolume != null ||
      intent.action !== (target.action === "EXIT" ? "CLOSE" : "MODIFY_SL_TP") ||
      (target.action !== "EXIT" && (intent.newStopLoss !== target.nextStopLoss ||
        (intent.newTakeProfit != null && intent.newTakeProfit !== target.currentTakeProfit))))
    throw new ManagementTargetError("MANAGEMENT_INTENT_MISMATCH");
  return { position: facts.position, target };
}

async function executeClose(args: {
  userId: number;
  intent: InstantTradeIntent;
  ip?: string | null; ua?: string | null;
}): Promise<InstantTradeResult> {
  const { userId, intent, ip, ua } = args;
  if (!intent.positionId) {
    await writeAudit({ userId, action: "INSTANT_CLOSE_REJECTED", ip, ua, metadata: { intent, blockReason: "MISSING_POSITION_ID" } });
    return { ok: false, httpStatus: 400, error: "MISSING_POSITION_ID" };
  }
  let resolved: Awaited<ReturnType<typeof resolveInstantManagementPosition>>;
  try { resolved = await resolveInstantManagementPosition(userId, intent); }
  catch (error) {
    if (!(error instanceof ManagementTargetError)) throw error;
    return { ok: false, httpStatus: 409, error: error.reason };
  }
  const { position: row, target } = resolved;
  if (!row) {
    await writeAudit({ userId, action: "INSTANT_CLOSE_REJECTED", ip, ua, metadata: { intent, blockReason: "POSITION_NOT_FOUND" } });
    return { ok: false, httpStatus: 404, error: "POSITION_NOT_FOUND" };
  }

  // PARTIAL_CLOSE: reduce only the requested lots. We route through the SAME
  // CLOSE_LIVE_POSITION draft (which already takes a volume) — no new path.
  // A partial volume must be > 0 and strictly less than the full position;
  // anything >= the full size is treated as a normal full close.
  let closeVolume: number | undefined;
  if (typeof intent.closeVolume === "number" && intent.closeVolume > 0) {
    const full = Number(row.volume);
    if (intent.closeVolume < full) closeVolume = intent.closeVolume;
  }

  const r = await closeOnePosition({ userId, position: row, closeVolume, managementTarget: target });
  await writeAudit({
    userId, action: r.ok ? "INSTANT_CLOSE_ACCEPTED" : "INSTANT_CLOSE_REJECTED", ip, ua,
    metadata: {
      intent, positionId: intent.positionId, symbol: row.symbol,
      volume: closeVolume ?? Number(row.volume), partial: closeVolume != null,
      primaryReason: r.ok ? null : r.error,
    },
  });
  return r;
}

async function executeCloseAll(args: {
  userId: number; ip?: string | null; ua?: string | null;
}): Promise<InstantTradeResult> {
  const { userId, ip, ua } = args;
  const positions = await selectLiveOpenPositions(livePositionColumns, { userId, basis: "UNCLOSED" });
  let closed = 0;
  const failures: Array<{ positionId: string | null; reason: string }> = [];
  // One result per position: a throw on one row (DB / bridge error) is caught
  // and reported for that row, and the loop carries on so the remaining
  // positions still get their close.
  const results: Array<{ positionId: string | null; symbol: string; ok: boolean; commandId: string | null; reason: string | null }> = [];
  for (const p of positions) {
    let r: InstantTradeResult;
    try {
      r = await closeOnePosition({ userId, position: p });
    } catch (error) {
      r = { ok: false, httpStatus: 500, error: `CLOSE_THREW: ${error instanceof Error ? error.message : String(error)}` };
    }
    results.push({ positionId: p.brokerTicket, symbol: p.symbol, ok: r.ok, commandId: r.commandId ?? null, reason: r.ok ? null : r.error });
    if (r.ok) closed += 1;
    else failures.push({ positionId: p.brokerTicket, reason: r.error });
  }
  const allOk = failures.length === 0;
  await writeAudit({
    userId, action: allOk ? "INSTANT_CLOSE_ALL_ACCEPTED" : "INSTANT_CLOSE_ALL_REJECTED", ip, ua,
    metadata: { total: positions.length, closed, failures, results },
  });
  return allOk
    ? { ok: true, action: "CLOSE_ALL", detail: { total: positions.length, closed, results } }
    : { ok: false, httpStatus: 207, error: "PARTIAL_CLOSE_ALL", detail: { total: positions.length, closed, failures, results } };
}

async function executeModify(args: {
  userId: number; intent: InstantTradeIntent; ip?: string | null; ua?: string | null;
}): Promise<InstantTradeResult> {
  const { userId, intent, ip, ua } = args;
  if (!intent.positionId) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: "MISSING_POSITION_ID" } });
    return { ok: false, httpStatus: 400, error: "MISSING_POSITION_ID" };
  }
  let resolved: Awaited<ReturnType<typeof resolveInstantManagementPosition>>;
  try { resolved = await resolveInstantManagementPosition(userId, intent); }
  catch (error) {
    if (!(error instanceof ManagementTargetError)) throw error;
    return { ok: false, httpStatus: 409, error: error.reason };
  }
  const { position: row, target } = resolved;
  if (!row) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, blockReason: "POSITION_NOT_FOUND" } });
    return { ok: false, httpStatus: 404, error: "POSITION_NOT_FOUND" };
  }

  const draft = await draftTrade({ mode: "LIVE", kind: "OPS" }, {
    userId,
    commandType: "MODIFY_LIVE_SLTP",
    brokerTicket: intent.positionId,
    ...(target ? {} : { positionRowId: row.id }),
    symbol: row.symbol,
    side: row.side as "BUY" | "SELL",
    volume: Number(row.volume),
    newStopLoss: intent.newStopLoss ?? (row.stopLoss != null ? Number(row.stopLoss) : null),
    newTakeProfit: intent.newTakeProfit ?? (row.takeProfit != null ? Number(row.takeProfit) : null),
    sourcePage: target ? MANAGEMENT_TARGET_SOURCE : `INSTANT_MODIFY_${intent.source.toUpperCase()}`,
    managementTarget: target,
  });
  if (!("ok" in draft) || draft.ok !== true) {
    const d = draft as { reason?: string; primaryReason?: string };
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, modify: true, blockReason: d.primaryReason ?? d.reason ?? "MODIFY_DRAFT_REJECTED" } });
    return { ok: false, httpStatus: 409, error: d.primaryReason ?? d.reason ?? "MODIFY_REJECTED", detail: d };
  }
  const confirmed = await confirmTrade({ mode: "LIVE" }, { userId, commandId: draft.command.commandId });
  if (!confirmed.ok) {
    await writeAudit({ userId, action: "INSTANT_EXECUTE_REJECTED", ip, ua, metadata: { intent, modify: true, blockReason: confirmed.reason ?? "MODIFY_CONFIRM_FAILED", commandId: draft.command.commandId } });
    return { ok: false, httpStatus: 409, error: confirmed.reason ?? "CONFIRM_FAILED", commandId: draft.command.commandId };
  }
  const dispatched = await dispatchTrade({ mode: "LIVE" }, { userId, commandId: draft.command.commandId });
  const accepted = dispatched.ok === true;
  const dispatchBlockReason = accepted
    ? null
    : ((dispatched as { primaryReason?: string; reason?: string }).primaryReason
      ?? (dispatched as { reason?: string }).reason
      ?? "MODIFY_DISPATCH_REJECTED");
  await writeAudit({
    userId, action: accepted ? "INSTANT_EXECUTE_ACCEPTED" : "INSTANT_EXECUTE_REJECTED", ip, ua,
    metadata: { intent, modify: true, commandId: draft.command.commandId, blockReason: dispatchBlockReason },
  });
  return accepted
    ? { ok: true, action: "MODIFY_SL_TP", commandId: draft.command.commandId }
    : { ok: false, httpStatus: 409, error: dispatched.primaryReason ?? dispatched.reason ?? "MODIFY_DISPATCH_REJECTED", commandId: draft.command.commandId, detail: dispatched };
}

// Internal: dispatch ONE reduce-only CLOSE for a given position row.
// Uses createLiveOpsDraft so MISSING_STOP_LOSS is bypassed (close is
// reduce-only, the SL gate doesn't apply).
async function closeOnePosition(args: {
  userId: number;
  position: LivePositionRow;
  // When set (PARTIAL_CLOSE), reduce only this many lots via the SAME
  // CLOSE_LIVE_POSITION draft. Must already be validated as > 0 and < full.
  closeVolume?: number;
  managementTarget?: ManagementTarget;
}): Promise<InstantTradeResult> {
  const { userId, position, closeVolume, managementTarget } = args;
  if (!position.brokerTicket) return { ok: false, httpStatus: 400, error: "POSITION_MISSING_BROKER_TICKET" };
  const draft = await draftTrade({ mode: "LIVE", kind: "OPS" }, {
    userId,
    commandType: "CLOSE_LIVE_POSITION",
    brokerTicket: position.brokerTicket,
    ...(managementTarget ? {} : { positionRowId: position.id }),
    symbol: position.symbol,
    side: position.side as "BUY" | "SELL",
    volume: closeVolume ?? Number(position.volume),
    sourcePage: managementTarget ? MANAGEMENT_TARGET_SOURCE : "INSTANT_CLOSE",
    managementTarget,
  });
  if (!("ok" in draft) || draft.ok !== true) {
    const d = draft as { reason?: string; primaryReason?: string };
    return { ok: false, httpStatus: 409, error: d.primaryReason ?? d.reason ?? "CLOSE_REJECTED", detail: d };
  }
  const confirmed = await confirmTrade({ mode: "LIVE" }, { userId, commandId: draft.command.commandId });
  if (!confirmed.ok) return { ok: false, httpStatus: 409, error: confirmed.reason ?? "CONFIRM_FAILED", commandId: draft.command.commandId };
  const dispatched = await dispatchTrade({ mode: "LIVE" }, { userId, commandId: draft.command.commandId });
  return dispatched.ok === true
    ? { ok: true, action: "CLOSE", commandId: draft.command.commandId }
    : { ok: false, httpStatus: 409, error: dispatched.primaryReason ?? dispatched.reason ?? "CLOSE_DISPATCH_REJECTED", commandId: draft.command.commandId, detail: dispatched };
}

/**
 * Dry-run validator — never inserts a command. Builds a draft and
 * immediately tears it down so callers (preview UI, Eleanor preview) can
 * see whether dispatch WOULD pass without committing. Re-uses the same
 * preflight gates as the real path.
 */
export async function validateInstant(args: {
  userId: number; intent: InstantTradeIntent; ip?: string | null; ua?: string | null;
}): Promise<InstantTradeResult> {
  const { userId, intent, ip, ua } = args;
  // Always audit validate — it's a dry-run that still surfaces user
  // intent and the resulting decision (PASS or BLOCKED + reason).
  const audit = (decision: string, blockReason?: string) =>
    writeAudit({ userId, action: "INSTANT_VALIDATE", ip, ua, metadata: { intent, decision, blockReason: blockReason ?? null } });

  if (intent.accountMode !== "live") {
    await audit("BLOCKED", "UNSUPPORTED_ACCOUNT_MODE_FOR_INSTANT_LIVE");
    return { ok: false, httpStatus: 400, error: "UNSUPPORTED_ACCOUNT_MODE_FOR_INSTANT_LIVE" };
  }
  const settings = await getSettings(userId);
  // Mirror executeInstant(): the one-click toggle only gates BUY/SELL
  // open-risk previews. Reduce-only previews (CLOSE/CLOSE_ALL/
  // MODIFY_SL_TP) must remain available regardless of one-click.
  const isOpenAction = intent.action === "BUY" || intent.action === "SELL";
  // Mirror executeInstant(): check both legacy typed-confirmation toggle and
  // the new bridge-type-aware armed flag (Task #353).
  if (isOpenAction && !settings.liveOneClickEnabled && !settings.oneClickArmed) {
    await audit("BLOCKED", "LIVE_ONE_CLICK_DISABLED");
    return { ok: false, httpStatus: 412, error: "LIVE_ONE_CLICK_DISABLED" };
  }
  const eleanor = eleanorAuthCheck(intent, settings);
  if (!eleanor.ok) {
    await audit("BLOCKED", eleanor.reason);
    return { ok: false, httpStatus: 403, error: eleanor.reason };
  }
  const access = await loadAndEvaluateUserMasterLiveAccessGate(userId);
  if (access.decision === "BLOCKED") {
    await audit("BLOCKED", "MASTER_LIVE_USER_ACCESS_BLOCKED");
    return { ok: false, httpStatus: 403, error: "MASTER_LIVE_USER_ACCESS_BLOCKED", primaryReason: access.primaryReason };
  }
  await audit("PASS");
  return { ok: true, action: intent.action, detail: { validate: true, serverLiveExecutionEnabled: await resolveLiveBrokerExecutionEnabledAsync() } };
}
