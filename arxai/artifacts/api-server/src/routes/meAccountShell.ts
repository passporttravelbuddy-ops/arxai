// Phase Account-Shell — Unified per-user "My Account" view.
//
// Single aggregator endpoint that joins existing per-user data into a
// uniform shape across all 3 routing modes (Demo / Personal MT5 /
// Shared Master MT5). NO schema changes — every field is computed
// from tables that already exist.
//
// SAFETY:
//   * Every query scopes by req.authUser.id. Cross-user reads are
//     structurally impossible.
//   * Never returns master broker credentials, bridge tokens, IPs,
//     account numbers, or any other user's data.
//   * NOT shown to normal users: full shared-master global balance.
//     They see ONLY their own assigned allocation slice + personal P/L.
//   * Pure read. No execution. No queue inserts. No live broker call.

import { getUserPrimaryConnection } from "../lib/brokerHub/connections.js";
import { Router } from "express";
import { db } from "@workspace/db";
import {
  virtualTradingAccountsTable,
  sharedTradeAttributionTable,
  userMasterLiveAccessTable,
  paperTradesTable,
  userTradingPermissionsTable,
  userSlotAllocationTable,
} from "@workspace/db/schema";
import { and, asc, eq, isNull } from "drizzle-orm";
import {
  loadPlatformSettings,
  platformStopWith,
  platformStopForVenue,
  type PlatformStop,
  type PlatformStopSource,
} from "../lib/safety/platformSwitches.js";
import { requireUser } from "../lib/auth/middleware.js";
import { getEffectiveTradingGovernance } from "../lib/governance/effectiveGovernance.js";
import { buildInvestorLiveBalanceSnapshot } from "../lib/live/investorLiveBalance.js";
import { loadStoredLimitRows } from "../lib/riskGovernor/limitSettings.js";
import { effectiveLimitViews, type EffectiveLimitView } from "../lib/riskGovernor/limitLayers.js";

const router = Router();

export type AccountShellResponse = {
  ok: true;
  userId: number;
  // Mode + status
  accountMode: "DEMO" | "PERSONAL_MT5" | "SHARED_MASTER_MT5";
  // Per-user trading mode literally as set by the operator. Spec mapping:
  //   PAPER ≡ SIMULATED. Defaults to DISABLED for new users.
  tradingMode: "DISABLED" | "SIMULATED" | "DEMO" | "LIVE";
  tradingModeLabel: string;
  tradingModeUpdatedAt: string | null;
  previousTradingMode: string | null;
  approvalStatus:
    | "NOT_REQUIRED"
    | "NOT_APPROVED"
    | "APPROVED"
    | "SUSPENDED"
    | "RISK_LOCKED"
    | "DISABLED";
  // Platform-mode + shared-master approval status. Consumed by the account-
  // mode precedence resolver (computeAccountModePrecedence) and left exactly
  // as it was. It does NOT look at this user's own trading mode or an
  // allocation freeze, so it is not what the user-facing badge shows.
  tradingStatus: "ACTIVE" | "WAITING_APPROVAL" | "PAUSED" | "RESTRICTED" | "NEEDS_REVIEW";
  // What the My Account badge shows: tradingStatus, overridden by this
  // user's own trading mode (DISABLED → RESTRICTED), the platform emergency
  // stop when it halts this user's orders (demo / live → PAUSED), an
  // operator allocation freeze (→ PAUSED) and, for a live shared-master
  // user, a master-live status that is not APPROVED (PENDING_REQUEST →
  // WAITING_APPROVAL, DENIED / REVOKED → PAUSED) or no allocation assigned
  // (→ PAUSED). Display only; the order paths
  // enforce these themselves. The reason names only the checks that ran.
  accountTradingStatus: "ACTIVE" | "WAITING_APPROVAL" | "PAUSED" | "RESTRICTED" | "NEEDS_REVIEW";
  accountTradingStatusReason: string;
  // Money view — user's own slice only.
  allocation: {
    // Legacy: with no user_slot_allocation row but virtual accounts present
    // this is the running balance (P&L included), not an assignment. Use
    // totalAllocation to tell whether an operator assigned anything.
    assignedStartingBalance: number | null;
    // null = not available: the user has neither an allocation row nor a
    // virtual trading account, so this view has no balance to report.
    currentBalance: number | null;
    // Balance marked to market: currentBalance + the floating P/L of open
    // positions from the canonical live snapshot. null when that floating
    // P/L is not read for this user or not current (equityNote says which)
    // — never the balance repeated as if nothing were open.
    equity: number | null;
    equityNote: string;
    // Always null: nothing records margin for this view (the virtual
    // account's margin column is only ever seeded at 0).
    marginUsed: number | null;
    /** Where currentBalance comes from; null = no source (figures are null). */
    balanceSource: "user_slot_allocation" | "virtual_trading_accounts" | null;
    /** Plain English: the source of the balance, or why there is none. */
    balanceNote: string;
    marginNote: string;
    // T004: split allocation from user_slot_allocation (the authoritative
    // admin-allocated number). manualAllocation + aiSleeveAllocation
    // <= totalAllocation. All null when user has no allocation row.
    totalAllocation: number | null;
    manualAllocation: number | null;
    aiSleeveAllocation: number | null;
    aiSleeveEnabled: boolean;
    aiAutoTradingEnabled: boolean;
    aiStrategyMode: string | null;
    currency: string;
    // Always null: capacity is the allocation less margin, and margin is not
    // measured (see availableCapacityNote).
    availableCapacity: number | null;
    /** Plain English: why availableCapacity is not shown. */
    availableCapacityNote: string;
    allocationPending: boolean;
    frozen: boolean;
    freezeMessage: string | null;
  };
  pnl: {
    // Floating P/L of open positions, read from the canonical live snapshot
    // for live shared-master positions only. null = not measured / not
    // current (openPnlNote says which). Never realized P/L, never a journal sum.
    openPnl: number | null;
    openPnlSource: "live_shared_positions" | null;
    openPnlNote: string;
    // Closed P/L and today's trade counts. null = not measured: this view has
    // no ledger for closed trades (performance_daily, the table it used to
    // read, has no writer), so it reports them as unknown rather than 0.
    closedPnlToday: number | null;
    closedPnlWeek: number | null;
    closedPnlTotal: number | null;
    tradesToday: number | null;
    winsToday: number | null;
    lossesToday: number | null;
    closedMeasured: boolean;
    /** Plain-English reason when closedMeasured is false, else null. */
    closedNote: string | null;
  };
  risk: {
    availableRiskAmount: number | null;
    // null when there is no daily-loss cap, or when today's closed P/L is not
    // measured (then dailyLossRemainingNote says so) — never the whole cap.
    dailyLossRemaining: number | null;
    dailyLossRemainingNote: string | null;
    // Lots open, from the ledger named by openExposureSource; null = not
    // measured (positions on a personal MT5 account are not read here).
    openExposureLots: number | null;
    openExposureSource: "shared_trade_attribution" | "paper_trades" | null;
    openExposureNote: string;
    maxLotSize: number | null;
    maxOpenTrades: number | null;
    maxDailyLossAmount: number | null;
    maxExposurePerSymbolLots: number | null;
    allowedSymbols: string[] | null; // null = all symbols allowed
    requireStopLoss: boolean;
    // Owner decision 8 (additive). The numbers above are the limits in force:
    // the stricter of this account lane's cap and what the Risk Governor
    // enforces on every order. `preference` is the trader's saved value
    // (what the settings pages edit); `limits` explains each Risk Governor
    // limit and why an override applies.
    preference: {
      maxLotSize: number | null;
      maxOpenTrades: number | null;
      maxDailyLossAmount: number | null;
      maxRiskPerTradePercent: number | null;
      requireStopLoss: boolean | null;
    };
    limits: Record<string, EffectiveLimitView>;
  };
  // For UI banners. Never leaks other users' data.
  notes: {
    needsReviewItems: number;
    sharedMasterAccountAssigned: boolean;
  };
  // Task #430 — canonical mark-to-market live balance. Single source of truth
  // shared with Dashboard, Open Trades, Admin table, Eleanor, risk engine, and the
  // SSE stream. floatingPnL is null when unavailable (never faked to 0).
  live: {
    source: "live_shared" | "demo" | "paper" | "unknown";
    allocatedBalance: number;
    realizedPnL: number;
    floatingPnL: number | null;
    liveEquity: number;
    marginUsed: number;
    freeMargin: number;
    availableBalance: number;
    openTradeCount: number;
    freshness: {
      status: "fresh" | "stale" | "unavailable";
      lastUpdatedAt: string | null;
      ageMs: number | null;
    };
  };
};

/** Loss left under the daily cap; null when there is no cap or today's closed P/L is unknown. */
function remainingDailyLoss(cap: number | null, closedPnlToday: number | null): number | null {
  if (cap == null || closedPnlToday == null) return null;
  return Math.max(0, cap - Math.max(0, -closedPnlToday));
}

// Exported so Eleanor (the assistant) can call it directly without an HTTP
// round-trip. Same per-user scoping; same shape; never returns other
// users' data or master credentials.
export async function computeAccountShell(
  userId: number,
  opts: { skipInvestorSnapshot?: boolean } = {},
): Promise<AccountShellResponse> {
    // 1) Routing + trading mode — STRICTLY READ-ONLY. We intentionally do
    //    NOT call getEnvelope() here because its getGlobalSettings() helper
    //    seeds a fail-closed row on first read (a write-on-read side effect).
    //    A user-facing GET must never mutate state, so we SELECT both
    //    singletons directly. Missing rows fall back to safe defaults.
    //    The platform mode comes from the one switch authority, which never
    //    seeds (ifMissing defaults to fail_closed → OFF).
    const [platform, permRows, mt5Conn, allocRows] = await Promise.all([
      loadPlatformSettings(),
      db.select({
        accountRoutingOverride: userTradingPermissionsTable.accountRoutingOverride,
        tradingMode: userTradingPermissionsTable.tradingMode,
        previousTradingMode: userTradingPermissionsTable.previousTradingMode,
        tradingModeUpdatedAt: userTradingPermissionsTable.tradingModeUpdatedAt,
      })
        .from(userTradingPermissionsTable)
        .where(eq(userTradingPermissionsTable.userId, userId))
        .limit(1),
      getUserPrimaryConnection(userId),
      // T004: user_slot_allocation is the authoritative source for the
      // admin-allocated amount (total / manual / AI sleeve). Read-only;
      // never returned to other users; freeze reason is sanitized below.
      db.select({
        allocatedFunds: userSlotAllocationTable.allocatedFunds,
        manualAllocatedFunds: userSlotAllocationTable.manualAllocatedFunds,
        aiAllocatedFunds: userSlotAllocationTable.aiAllocatedFunds,
        accountCurrency: userSlotAllocationTable.accountCurrency,
        aiAutoTradingEnabled: userSlotAllocationTable.aiAutoTradingEnabled,
        aiStrategyMode: userSlotAllocationTable.aiStrategyMode,
        allocationStatus: userSlotAllocationTable.allocationStatus,
        tradingFrozen: userSlotAllocationTable.tradingFrozen,
        aiTradingFrozen: userSlotAllocationTable.aiTradingFrozen,
      })
        .from(userSlotAllocationTable)
        .where(eq(userSlotAllocationTable.userId, userId))
        .limit(1),
    ]);
    const globalRoutingMode: "USER_OWNED_MT5" | "SHARED_MASTER_MT5" =
      platform.config?.accountRoutingMode === "SHARED_MASTER_MT5" ? "SHARED_MASTER_MT5" : "USER_OWNED_MT5";
    const override = String(permRows[0]?.accountRoutingOverride ?? "inherit").toLowerCase();
    const routingMode: "USER_OWNED_MT5" | "SHARED_MASTER_MT5" =
      override === "user_owned_mt5" ? "USER_OWNED_MT5"
        : override === "shared_master_mt5" ? "SHARED_MASTER_MT5"
        : globalRoutingMode;
    const platformMode = platform.switches.platformMode;
    const mt5AccountType = String(mt5Conn?.accountType ?? "").toLowerCase();
    const tradingMode: "DISABLED" | "SIMULATED" | "DEMO" | "LIVE" =
      platformMode === "LIVE" ? "LIVE"
        : platformMode === "DEMO" ? "DEMO"
        : platformMode === "SIMULATED" ? "SIMULATED"
        : "DISABLED";
    const accountMode: AccountShellResponse["accountMode"] =
      routingMode === "SHARED_MASTER_MT5"
        ? "SHARED_MASTER_MT5"
        : (mt5AccountType === "live" || mt5AccountType === "real") && tradingMode === "LIVE"
          ? "PERSONAL_MT5"
          : "DEMO";

    // 2) Virtual account slice (SHARED_MASTER_MT5 only).
    const vAccounts = await db
      .select({
        virtualBalance: virtualTradingAccountsTable.virtualBalance,
        virtualEquity: virtualTradingAccountsTable.virtualEquity,
        virtualMarginUsed: virtualTradingAccountsTable.virtualMarginUsed,
        virtualPnl: virtualTradingAccountsTable.virtualPnl,
        status: virtualTradingAccountsTable.status,
        sharedMasterAccountId: virtualTradingAccountsTable.sharedMasterAccountId,
      })
      .from(virtualTradingAccountsTable)
      .where(eq(virtualTradingAccountsTable.userId, userId));

    const shellBalance = vAccounts.reduce((s, a) => s + Number(a.virtualBalance || 0), 0);
    // virtualPnl is realized P/L booked from closed trades (virtualPnlSync).
    const allocatedRealizedPnl = vAccounts.reduce((s, a) => s + Number(a.virtualPnl || 0), 0);
    const sharedMasterAssigned = vAccounts.some(
      (a) => a.sharedMasterAccountId != null && String(a.status ?? "").toLowerCase() === "active"
    );

    // T004: user_slot_allocation is the authoritative source for the
    // admin-allocated split. Prefer the allocation row over the shell
    // sum so /my-account never reports $0 just because the shell-sync
    // helper failed to fire (the root cause this phase fixes). The
    // shell row continues to carry virtualPnl from closed trades; we
    // layer it on top of the authoritative allocation.
    const allocRow = allocRows[0] ?? null;
    const hasAlloc = allocRow != null;
    const totalAlloc = hasAlloc ? Number(allocRow!.allocatedFunds || 0) : 0;
    const splitManualRaw = hasAlloc ? Number(allocRow!.manualAllocatedFunds || 0) : 0;
    const splitAiRaw = hasAlloc ? Number(allocRow!.aiAllocatedFunds || 0) : 0;
    // If admin set only the total without explicitly splitting, treat the
    // whole thing as manual (matches /api/me/allocation behaviour).
    const splitSum = splitManualRaw + splitAiRaw;
    const manualAlloc = splitSum === 0 && totalAlloc > 0 ? totalAlloc : splitManualRaw;
    const aiAlloc = splitSum === 0 && totalAlloc > 0 ? 0 : splitAiRaw;
    const aiAutoTradingEnabled = Boolean(allocRow?.aiAutoTradingEnabled);
    const aiSleeveEnabled = aiAutoTradingEnabled || aiAlloc > 0;
    const allocCurrency = (allocRow?.accountCurrency ?? "USD") || "USD";
    const allocFrozen = Boolean(
      allocRow?.allocationStatus === "frozen" ||
        allocRow?.tradingFrozen ||
        allocRow?.aiTradingFrozen
    );
    // Sanitized user-facing copy — never the raw operator note.
    const allocFreezeMessage =
      allocRow?.allocationStatus === "frozen"
        ? "Your live account has been paused by an operator. Contact support for assistance."
        : allocRow?.tradingFrozen
          ? "Trading has been temporarily paused on your account. You can still view your balance and trade history."
          : allocRow?.aiTradingFrozen
            ? "AI trading has been paused on your account."
            : null;

    const round2 = (n: number): number => Math.round(n * 100) / 100;
    // currentBalance: when an allocation exists, principal = totalAlloc
    // and the only live delta is virtualPnl from closed trades. This
    // makes the user view correct even if the legacy shell sync hasn't
    // run yet for this user (T004 backfill case). Falls back to the
    // shell-summed balance for non-allocated users.
    // No allocation row and no virtual account: no balance was observed for
    // this lane (personal MT5, demo, paper), so it is null — never $0.
    const balanceSource: AccountShellResponse["allocation"]["balanceSource"] = hasAlloc
      ? "user_slot_allocation"
      : vAccounts.length > 0 ? "virtual_trading_accounts" : null;
    const allocatedBalance: number | null = hasAlloc
      ? round2(totalAlloc + allocatedRealizedPnl)
      : balanceSource != null ? shellBalance : null;
    const balanceNote = balanceSource === "user_slot_allocation"
      ? "From the allocation your operator assigned you, plus the realized P/L booked to it."
      : balanceSource === "virtual_trading_accounts"
        ? "From your shared-master virtual account ledger."
        : "Not available: no shared-account allocation or virtual account is recorded for you, so this card has no balance to show.";
    const marginNote = "Not measured: no margin figure is recorded for your account in this view.";
    // Capacity would be the allocation less the margin in use. Margin is not
    // measured (virtual_margin_used is only ever seeded at 0), so capacity
    // cannot be worked out: null, never the allocation shown as if no margin
    // were in use.
    const availableCapacity: number | null = null;
    const availableCapacityNote = hasAlloc
      ? "Not measured: no margin figure is recorded for your account, so the capacity left after margin cannot be worked out."
      : "Not available: no allocation is assigned to you.";

    // 3) Master live access (hard limits + approval).
    const [mla] = await db
      .select()
      .from(userMasterLiveAccessTable)
      .where(eq(userMasterLiveAccessTable.userId, userId))
      .limit(1);

    // 4) The trader's saved limits and the limits the Risk Governor enforces
    //    (owner decision 8: status views show the enforced value).
    const storedLimits = await loadStoredLimitRows(userId);
    const rs = storedLimits.userSettings;
    const { limits: L, views: limitViews } = effectiveLimitViews(storedLimits);

    // 5) Performance — closed P/L today / week / total + counts. NOT
    //    MEASURED here. This used to read performance_daily, but nothing in
    //    the app writes that table, so every user saw $0 and 0 trades. Until a
    //    real closed-trade ledger feeds this view, the figures are unknown.
    const closedPnlToday: number | null = null;
    const closedMeasured = false;
    const closedNote =
      "Not measured: this card has no source for your closed trades yet, so today's P/L, " +
      "closed P/L and trade counts are not shown.";

    // 6) Open exposure (per-user). SHARED_MASTER_MT5: open attributions.
    //    Personal live MT5: not read here (null). Otherwise: open entries of
    //    the paper journal (paper_trades), labelled as such. Open P/L is read
    //    from the canonical live snapshot below, never from these rows.
    let openExposureLots: number | null = null;
    let openExposureSource: AccountShellResponse["risk"]["openExposureSource"] = null;
    let openExposureNote = "Not measured: positions on your own MT5 account are not read here.";
    if (routingMode === "SHARED_MASTER_MT5") {
      const openAtts = await db
        .select({
          lotSize: sharedTradeAttributionTable.lotSize,
        })
        .from(sharedTradeAttributionTable)
        .where(
          and(
            eq(sharedTradeAttributionTable.userId, userId),
            isNull(sharedTradeAttributionTable.closedAt)
          )
        );
      openExposureLots = openAtts.reduce((s, r) => s + Number(r.lotSize || 0), 0);
      openExposureSource = "shared_trade_attribution";
      openExposureNote = "Lots of your open trades on the shared master account.";
    } else if (accountMode !== "PERSONAL_MT5") {
      const openPapers = await db
        .select({
          lotSize: paperTradesTable.lotSize,
        })
        .from(paperTradesTable)
        .where(
          and(
            eq(paperTradesTable.userId, userId),
            eq(paperTradesTable.status, "open")
          )
        );
      openExposureLots = openPapers.reduce((s, r) => s + Number(r.lotSize || 0), 0);
      openExposureSource = "paper_trades";
      openExposureNote = "Lots of the open entries in your trade journal, not positions read from a broker.";
    }

    // 7) Approval + trading status.
    const approvalStatus: AccountShellResponse["approvalStatus"] =
      accountMode === "SHARED_MASTER_MT5"
        ? ((mla?.masterLiveStatus as AccountShellResponse["approvalStatus"]) ?? "NOT_APPROVED")
        : accountMode === "PERSONAL_MT5"
          ? "APPROVED"
          : "NOT_REQUIRED";

    const tradingStatus: AccountShellResponse["tradingStatus"] =
      tradingMode === "DISABLED"
        ? "RESTRICTED"
        : approvalStatus === "NOT_APPROVED" && accountMode === "SHARED_MASTER_MT5"
          ? "WAITING_APPROVAL"
          : approvalStatus === "SUSPENDED" || approvalStatus === "DISABLED"
            ? "PAUSED"
            : approvalStatus === "RISK_LOCKED"
              ? "RESTRICTED"
              : "ACTIVE";

    // 8) Risk view — this account lane's hard limits (master live access).
    //    The trader's own saved values no longer stand in here: the Risk
    //    Governor's enforced value is merged in below (strictest wins).
    const maxLotSize = mla?.maxLot != null ? Number(mla.maxLot) : null;
    const maxOpenTrades = mla?.maxOpenPositions != null ? Number(mla.maxOpenPositions) : null;
    const maxDailyLossAmount = mla?.dailyLossLimitUsd != null ? Number(mla.dailyLossLimitUsd) : null;
    const maxExposurePerSymbolLots = mla?.maxExposurePerSymbolLots != null
      ? Number(mla.maxExposurePerSymbolLots)
      : null;
    // allowed_symbols: jsonb default '[]'. Empty array means "no
    // restriction" today by convention; non-empty means whitelist.
    const allowedSymbolsRaw = (mla?.allowedSymbols ?? []) as unknown;
    const allowedSymbols = Array.isArray(allowedSymbolsRaw) && allowedSymbolsRaw.length > 0
      ? (allowedSymbolsRaw as string[])
      : null;

    // T019 — single source of truth. For owner/admin (privileged), app-added
    // risk restrictions are governance-driven (default OFF), so the shell must
    // report the *effective* requirement, not the raw stored protective flags.
    // Normal users keep the protective logic above unchanged.
    const gov = await getEffectiveTradingGovernance(userId, accountMode);
    // T019 — "governance currently active" requires BOTH privileged role AND
    // Owner Live Control Mode ON. isPrivileged alone stays true for owner/admin
    // even when control mode is OFF (so the Admin panel stays reachable), so we
    // must combine the two here or a control-OFF owner/admin would wrongly read
    // governance values instead of the protective fallback.
    const govActive = gov.isPrivileged && gov.ownerLiveControlMode;
    // Owner decision 8: what is shown is what applies. The Risk Governor
    // enforces L on every order, whatever the lane, so each number is the
    // stricter of the lane's cap and L (null = no limit from either).
    const strictest = (...vs: Array<number | null | undefined>): number | null => {
      const ok = vs.filter((v): v is number => v != null && Number.isFinite(v) && v > 0);
      return ok.length ? Math.min(...ok) : null;
    };
    const effMaxLotSize = strictest(govActive ? gov.maxLotPerTrade : maxLotSize, L.maxLotSize);
    const effMaxOpenTrades = strictest(govActive ? gov.maxOpenPositions : maxOpenTrades, L.discipline.maxOpenTrades);
    const effMaxDailyLossAmount = strictest(govActive ? gov.maxDailyLossUsd : maxDailyLossAmount, L.maxDailyLossAmount);
    const effAllowedSymbols = govActive ? gov.allowedSymbols : allowedSymbols;
    const effRequireStopLoss = (govActive
      ? gov.requireStopLoss
      : (mla?.requireStopLoss ?? false)) || L.requireStopLoss;

    // The loss left today needs today's closed P/L. When that is not
    // measured the remainder is unknown — showing the whole cap would
    // overstate it for anyone who has lost money today.
    const dailyLossRemaining = remainingDailyLoss(effMaxDailyLossAmount, closedPnlToday);
    const dailyLossRemainingNote = effMaxDailyLossAmount != null && dailyLossRemaining == null
      ? "Not measured: today's closed P/L is not available here, so the loss left under your daily limit cannot be worked out."
      : null;
    // Best-effort available risk: per-trade % of current balance, if known.
    // Never fabricate capital. When no real allocated balance is known we
    // cannot compute a dollar risk amount, so report it as unknown (null) —
    // rendered as "—" — rather than deriving it from a placeholder balance.
    const baseBalance = allocatedBalance != null && allocatedBalance > 0 ? allocatedBalance : null;
    const availableRiskAmount = baseBalance != null
      ? strictest((L.maxRiskPerTradePercent / 100) * baseBalance, L.maxRiskPerTradeAmount)
      : null;

    const perUserTradingMode = (() => {
      const raw = String(permRows[0]?.tradingMode ?? "DISABLED").toUpperCase();
      return (raw === "SIMULATED" || raw === "DEMO" || raw === "LIVE") ? raw : "DISABLED";
    })() as "DISABLED" | "SIMULATED" | "DEMO" | "LIVE";
    // The user-facing status. A per-user DISABLED mode is refused by the
    // order guards (USER_TRADING_DISABLED) and an allocation freeze by the
    // live pipeline, so ACTIVE must not be shown over either.
    const fullFreeze = allocRow?.allocationStatus === "frozen" || Boolean(allocRow?.tradingFrozen);
    // Both install-wide stops, read once through the platform-stop authority
    // (platformStopWith, never throws; unreadable = engaged). The platform
    // emergency stop halts new demo and live orders on every account but not
    // the paper simulator; the safety-core kill switch halts every venue
    // (platformStopForVenue). The Risk Governor enforces both on every order;
    // here they are only reported, so ACTIVE is not shown while one halts this
    // user's orders. tradingStatus (the mode resolver's input) is unchanged.
    const stop = await platformStopWith(platform.switches);
    const userStop = platformStopForVenue(stop,
      perUserTradingMode === "SIMULATED" ? "PAPER" : perUserTradingMode === "DEMO" ? "DEMO" : "LIVE");
    const stopHaltsUser = userStop.engaged;
    const STOP_NAMES: Record<PlatformStopSource, string> = {
      platform_emergency_stop: "The platform emergency stop",
      safety_core_kill_switch: "The safety-core kill switch",
    };
    const describeStop = (st: PlatformStop, src: PlatformStopSource): string => {
      const detail = st.detail[src] ?? null;
      if (detail === "state unreadable" || detail === "settings missing") {
        return `${STOP_NAMES[src]} could not be read, so it is treated as engaged`;
      }
      const at = st.engagedAt?.[src] ?? null;
      return `${STOP_NAMES[src]} is engaged` + (detail ? ` (${detail})` : "") +
        (at ? ` since ${new Date(at).toISOString()}` : "");
    };
    // An allocation is an operator's row assigning more than 0. The live
    // pipeline refuses every entry without one (allocationGate:
    // USER_ALLOCATION_NOT_ASSIGNED), so a shared-master user in LIVE mode with
    // none is not shown ACTIVE. Demo and paper orders have no allocation gate.
    const allocationAssigned = hasAlloc && totalAlloc > 0;
    const sharedMaster = accountMode === "SHARED_MASTER_MT5";
    const liveAllocationMissing = sharedMaster && perUserTradingMode === "LIVE" && !allocationAssigned;
    // Stored master-live statuses that tradingStatus leaves at ACTIVE but the
    // master-live access gate refuses (PENDING_REQUEST, DENIED, REVOKED, or
    // anything else not APPROVED): say what is true, and do not show a live
    // shared-master user ACTIVE. Display only; tradingStatus is unchanged.
    const sharedApprovalNotGranted = sharedMaster && tradingStatus === "ACTIVE" && approvalStatus !== "APPROVED";
    const sharedApprovalLine = !sharedApprovalNotGranted
      ? null
      : String(approvalStatus) === "PENDING_REQUEST"
        ? "Your request for shared-master live access is waiting for operator review: live orders on the shared master account are refused until an operator approves it."
        : String(approvalStatus) === "DENIED"
          ? "Your request for shared-master live access was denied: live orders on the shared master account are refused."
          : String(approvalStatus) === "REVOKED"
            ? "Your shared-master live access was revoked: live orders on the shared master account are refused."
            : `Your shared-master live access is not approved (status ${String(approvalStatus)}): live orders on the shared master account are refused.`;
    const liveApprovalMissing = sharedApprovalNotGranted && perUserTradingMode === "LIVE";
    const accountTradingStatus: AccountShellResponse["accountTradingStatus"] =
      tradingStatus !== "ACTIVE" ? tradingStatus
        : perUserTradingMode === "DISABLED" ? "RESTRICTED"
        : stopHaltsUser ? "PAUSED"
        : fullFreeze ? "PAUSED"
        : liveApprovalMissing ? (String(approvalStatus) === "PENDING_REQUEST" ? "WAITING_APPROVAL" : "PAUSED")
        : liveAllocationMissing ? "PAUSED"
        : "ACTIVE";
    const accountTradingStatusReason = (() => {
      // Unreadable settings fail closed to platform mode OFF: say they were
      // not read, not that an operator switched trading off.
      if (tradingMode === "DISABLED" && platform.switches.readable === false) {
        return "The platform trading settings could not be read, so trading is treated as switched off until they can be.";
      }
      if (tradingMode === "DISABLED") return "Trading is switched off for the whole platform.";
      if (tradingStatus === "WAITING_APPROVAL") return "Your shared-master access is waiting for operator approval.";
      if (tradingStatus === "PAUSED") return `Your shared-master access is ${String(approvalStatus).toLowerCase()}.`;
      if (tradingStatus === "RESTRICTED") return "Your shared-master access is risk-locked.";
      if (perUserTradingMode === "DISABLED") return "Your operator has not enabled trading on your account.";
      if (stopHaltsUser) {
        const what = userStop.sources.includes("safety_core_kill_switch")
          ? "no new orders are accepted on any account, paper included, until it is released."
          : "new demo and live orders are halted on every account until an operator releases it.";
        return `${userStop.sources.map((src) => describeStop(userStop, src)).join("; ")}: ${what}`;
      }
      if (fullFreeze) return allocFreezeMessage ?? "Trading has been paused on your account by an operator.";
      if (liveApprovalMissing) return sharedApprovalLine!;
      const noAllocationLine = "No allocation is assigned to you yet: live orders on the shared master account are refused until an operator assigns one.";
      if (liveAllocationMissing) return noAllocationLine;
      // Name only the checks that ran and passed: shared-master approval
      // only when it is APPROVED. The allocation is not one of them: this
      // status only sees that one is assigned and not frozen. Its headroom
      // (assigned less reserved risk and open floating loss) is checked by
      // the live allocation gate on each order (USER_ALLOCATION_EXHAUSTED).
      const checked = ["the platform mode", "your trading mode"];
      if (sharedMaster && approvalStatus === "APPROVED") checked.push("your shared-master approval");
      const allocationLine = allocationAssigned
        ? "An allocation is assigned to you and is not frozen; the room left in it after reserved risk and open losses is checked on each live order and is not part of this status."
        : null;
      const checkedList = checked.length > 1
        ? `${checked.slice(0, -1).join(", ")} and ${checked[checked.length - 1]}`
        : checked[0]!;
      const allowLine = `${checkedList.charAt(0).toUpperCase()}${checkedList.slice(1)} allow trading.`;
      // Not halting this user: released, or the emergency stop on a paper account.
      const stopLine = stop.sources.includes("platform_emergency_stop")
        ? `${describeStop(stop, "platform_emergency_stop")}: it halts new demo and live orders, not paper (simulated) trades. The safety-core kill switch is released.`
        : "The platform emergency stop and the safety-core kill switch are released.";
      return [
        allowLine,
        ...(sharedApprovalLine ? [sharedApprovalLine] : []),
        ...(allocationLine ? [allocationLine] : []),
        ...(sharedMaster && !allocationAssigned ? [noAllocationLine] : []),
        stopLine,
        "Your own kill switch and risk limits are checked on every order and are not part of this status.",
      ].join(" ");
    })();
    const tradingModeLabel = (() => {
      switch (perUserTradingMode) {
        case "SIMULATED": return "Paper Mode — simulated only.";
        case "DEMO": return "Demo Mode — no real-money order.";
        case "LIVE": return "Live Mode — real account risk. Review before confirming.";
        default: return "Your operator has not enabled trading.";
      }
    })();

    // Task #430 — canonical mark-to-market snapshot. Single source of truth so
    // /my-account, Dashboard, Open Trades, admin, Eleanor and risk never drift.
    //
    // Cycle-break: buildInvestorLiveBalanceSnapshot → getUserModeScope →
    // computeAccountShell. getUserModeScope only reads tradingMode/tradingStatus/
    // notes from this shell (never `live`), so when it calls us it passes
    // skipInvestorSnapshot to avoid the otherwise-infinite mutual recursion.
    const inv = opts.skipInvestorSnapshot
      ? null
      : await buildInvestorLiveBalanceSnapshot(userId);

    // Open P/L = floating P/L of open positions. The only per-user source is
    // the canonical snapshot, which reads positions for live shared-master
    // users only. virtualPnl (realized closes) and paper_trades.pnl (null
    // until a journal entry closes) are not open P/L and are not used.
    const liveShared = inv != null && inv.source === "live_shared" && routingMode === "SHARED_MASTER_MT5";
    const openPnl: number | null = liveShared && inv!.freshness.status === "fresh" ? inv!.floatingPnL : null;
    const openPnlSource: AccountShellResponse["pnl"]["openPnlSource"] = liveShared ? "live_shared_positions" : null;
    const openPnlNote = !liveShared
      ? "Not measured: floating P/L is only read for live positions on the shared master account, not for your account here."
      : inv!.freshness.status !== "fresh"
        ? "Not current: the live position feed is not fresh, so open P/L is not shown here. Live balance above shows the last reported value and its age."
        : inv!.floatingPnL == null
          ? "Not available: your open positions have not reported floating P/L yet."
          : "Floating P/L of your open positions on the shared master account.";

    // Equity = balance + floating P/L. Nothing else marks this view to
    // market (virtual_equity is only moved with the balance), so without a
    // current floating P/L there is no equity figure to show.
    const allocatedEquity: number | null =
      allocatedBalance != null && openPnl != null ? round2(allocatedBalance + openPnl) : null;
    const equityNote = allocatedBalance == null
      ? "Not available: there is no balance to mark to market."
      : allocatedEquity != null
        ? "My Balance plus the floating P/L of your open positions."
        : !liveShared
          ? "Not marked to market: floating P/L of open positions is not read for your account here, so equity is not shown."
          : inv!.freshness.status !== "fresh"
            ? "Not current: the live position feed is not fresh, so equity is not shown here."
            : "Not available: your open positions have not reported floating P/L yet.";

    const response: AccountShellResponse = {
      ok: true,
      userId,
      accountMode,
      tradingMode: perUserTradingMode,
      tradingModeLabel,
      tradingModeUpdatedAt: permRows[0]?.tradingModeUpdatedAt
        ? new Date(permRows[0].tradingModeUpdatedAt).toISOString() : null,
      previousTradingMode: permRows[0]?.previousTradingMode ?? null,
      approvalStatus,
      tradingStatus,
      accountTradingStatus,
      accountTradingStatusReason,
      allocation: {
        assignedStartingBalance: hasAlloc
          ? round2(totalAlloc)
          : (vAccounts.length > 0 ? allocatedBalance : null),
        currentBalance: allocatedBalance,
        equity: allocatedEquity,
        equityNote,
        marginUsed: null,
        balanceSource,
        balanceNote,
        marginNote,
        totalAllocation: hasAlloc ? round2(totalAlloc) : null,
        manualAllocation: hasAlloc ? round2(manualAlloc) : null,
        aiSleeveAllocation: hasAlloc ? round2(aiAlloc) : null,
        aiSleeveEnabled,
        aiAutoTradingEnabled,
        aiStrategyMode: allocRow?.aiStrategyMode ?? null,
        currency: allocCurrency,
        availableCapacity,
        availableCapacityNote,
        allocationPending: sharedMasterAssigned && (!hasAlloc || totalAlloc === 0),
        frozen: allocFrozen,
        freezeMessage: allocFreezeMessage,
      },
      pnl: {
        openPnl,
        openPnlSource,
        openPnlNote,
        closedPnlToday,
        closedPnlWeek: null,
        closedPnlTotal: null,
        tradesToday: null,
        winsToday: null,
        lossesToday: null,
        closedMeasured,
        closedNote,
      },
      risk: {
        availableRiskAmount,
        dailyLossRemaining,
        dailyLossRemainingNote,
        openExposureLots,
        openExposureSource,
        openExposureNote,
        maxLotSize: effMaxLotSize,
        maxOpenTrades: effMaxOpenTrades,
        maxDailyLossAmount: effMaxDailyLossAmount,
        maxExposurePerSymbolLots,
        allowedSymbols: effAllowedSymbols,
        requireStopLoss: effRequireStopLoss,
        preference: {
          maxLotSize: rs?.maxPositionSize != null ? Number(rs.maxPositionSize) : null,
          maxOpenTrades: rs?.maxOpenTrades != null ? Number(rs.maxOpenTrades) : null,
          maxDailyLossAmount: rs?.maxDailyLossAmount != null ? Number(rs.maxDailyLossAmount) : null,
          maxRiskPerTradePercent: rs?.maxRiskPerTradePercent != null ? Number(rs.maxRiskPerTradePercent) : null,
          requireStopLoss: rs?.requireStopLoss ?? null,
        },
        limits: limitViews,
      },
      notes: {
        needsReviewItems: 0, // surfaced to admins only; users see 0
        sharedMasterAccountAssigned: sharedMasterAssigned,
      },
      live: inv
        ? {
            source: inv.source,
            allocatedBalance: inv.allocatedBalance,
            realizedPnL: inv.realizedPnL,
            floatingPnL: inv.floatingPnL,
            liveEquity: inv.liveEquity,
            marginUsed: inv.marginUsed,
            freeMargin: inv.freeMargin,
            availableBalance: inv.availableBalance,
            openTradeCount: inv.openTradeCount,
            freshness: inv.freshness,
          }
        : {
            // Cycle-break path (skipInvestorSnapshot): the caller
            // (getUserModeScope) discards `live`; surface honest unavailable
            // defaults rather than fabricating any balance.
            source: "unknown",
            allocatedBalance: 0,
            realizedPnL: 0,
            floatingPnL: null,
            liveEquity: 0,
            marginUsed: 0,
            freeMargin: 0,
            availableBalance: 0,
            openTradeCount: 0,
            freshness: { status: "unavailable", lastUpdatedAt: null, ageMs: null },
          },
    };

    return response;
}

// ── GET /api/me/account-shell ──────────────────────────────────────────────
router.get("/me/account-shell", requireUser, async (req, res) => {
  const userId = req.authUser!.id;
  try {
    const response = await computeAccountShell(userId);
    res.json(response);
  } catch (e) {
    req.log.warn({ err: (e as Error).message }, "me_account_shell_failed");
    res.status(500).json({ ok: false, error: "ACCOUNT_SHELL_UNAVAILABLE" });
  }
});

export default router;
