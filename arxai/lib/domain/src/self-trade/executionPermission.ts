// Self-Trade AI — autonomous execution permission (Autonomous Live Execution,
// Task #213). PURE / deterministic. This decides WHETHER a supervisor-APPROVED
// decision may proceed to live execution, and at what action level, BEFORE the
// api-server touches the real executeInstant → 16-gate Phase B pipeline.
//
// SAFETY (inviolable):
// - This module NEVER places, modifies, or closes an order. It only computes a
//   verdict. The real order still rides the existing pipeline + all 16 gates.
// - Default-deny: anything not explicitly permitted resolves to BLOCK/LOG_ONLY.
// - This is an ADDITIONAL pre-gate layered ON TOP of the 16 gates — never a
//   replacement for any of them. A PERMIT here only means "the executor may
//   attempt"; the pipeline can still refuse.

import { resolveSession } from "../signal-intelligence/sessionIntelligence.js";
import type { TradingSession } from "../signal-intelligence/signalIntelligence.types.js";
import type {
  GovernorContext,
  HandshakeReadinessContext,
  QuotaContext,
  SelfTradeDecisionOutcome,
  TradeThesis,
} from "./selfTradeDecision.types.js";

export type ExecutionPermissionAction =
  | "EXECUTE"       // L2+ live entry through the existing pipeline
  | "PREPARE_ONLY"  // L1: stage a draft only (human confirm still required)
  | "LOG_ONLY"      // L0 / SHADOW: record the intent, never dispatch
  | "BLOCK";        // a hard pre-condition failed

export interface ExecutionPermissionInput {
  // Agent state.
  agentStatus: string;          // self_trade_agents.status (ACTIVE required)
  agentMode: string;            // SHADOW | LIVE
  autonomyLevel: number;        // 0..4

  // Decision.
  outcome: SelfTradeDecisionOutcome;
  thesis: TradeThesis | null;
  setupExpiresAt: string | null;

  // Funding / risk context.
  funded: boolean;              // allocatedFunds > 0
  quota: QuotaContext;
  governor: GovernorContext;
  handshake: HandshakeReadinessContext;
  killEngaged: boolean;

  // Concurrency.
  openPositionsCount: number;
  maxConcurrentPositions: number;

  /** Today's agent P/L in account currency; null when part of it is not known. Omitted: not checked. */
  dailyPnlUsd?: number | null;
  /** The agent's daily loss cap; 0 or less = no cap. */
  maxDailyLossUsd?: number;
  /** P/L of the last 7 days; null when part of it is not known. Omitted: not checked. */
  weeklyPnlUsd?: number | null;
  /** The agent's weekly loss cap; 0 or less = no cap. */
  maxWeeklyLossUsd?: number;

  /** The agent's own permissions. Omitted: not checked. */
  permissions?: AgentPermissions;

  // Execution identity.
  executingUserId: number | null;
  hasMasterLiveAccess: boolean;

  /** Epoch ms; injected for deterministic evaluation. */
  now: number;
}

export interface AgentPermissions {
  symbol: string;
  setupType: string | null;
  /** Stored jsonb: anything but a list of names is unreadable and refuses. */
  allowedSymbols: unknown;    // empty = none (the decision engine reads it the same way)
  allowedSessions: unknown;   // empty = any
  allowedStrategies: unknown; // empty = any
  newsTradingPermission: string;
}

// The settings' session names and the clock's. A name not listed here never matches.
const SESSIONS_BY_NAME: Record<string, readonly TradingSession[]> = {
  LONDON: ["LONDON", "LONDON_NY_OVERLAP"],
  NEWYORK: ["NEW_YORK", "LONDON_NY_OVERLAP"],
  NEW_YORK: ["NEW_YORK", "LONDON_NY_OVERLAP"],
  NY: ["NEW_YORK", "LONDON_NY_OVERLAP"],
  ASIA: ["TOKYO", "SYDNEY"],
  TOKYO: ["TOKYO"],
  SYDNEY: ["SYDNEY"],
  LONDON_NY_OVERLAP: ["LONDON_NY_OVERLAP"],
  OFF_HOURS: ["OFF_HOURS"],
};

function nameList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((v) => typeof v === "string") ? value.map((v) => v.trim().toUpperCase()) : null;
}

/** Why the agent's own permissions refuse this entry, or null. */
function permissionRefusal(p: AgentPermissions, newsRisk: string | undefined, now: number): [string, string] | null {
  const symbols = nameList(p.allowedSymbols), sessions = nameList(p.allowedSessions), strategies = nameList(p.allowedStrategies);
  if (!symbols || !sessions || !strategies) return ["AGENT_SETTINGS_UNREADABLE", "The agent's allowed symbols, sessions or strategies cannot be read."];
  if (!symbols.includes(p.symbol.trim().toUpperCase())) return ["SYMBOL_NOT_ALLOWED", `${p.symbol} is not in the agent's allowed symbols.`];
  if (strategies.length > 0 && !strategies.includes((p.setupType ?? "").trim().toUpperCase())) {
    return ["STRATEGY_NOT_ALLOWED", `Setup ${p.setupType ?? "(none)"} is not in the agent's allowed strategies.`];
  }
  if (sessions.length > 0) {
    const session = resolveSession(now);
    if (!sessions.some((name) => SESSIONS_BY_NAME[name]?.includes(session))) {
      return ["SESSION_NOT_ALLOWED", `The ${session} session is not in the agent's allowed sessions.`];
    }
  }
  // CAUTION keeps the pipeline's own answer (smaller size on high risk, wait on
  // critical). Any other value but ALLOW refuses around high-risk news.
  if (p.newsTradingPermission !== "ALLOW" && p.newsTradingPermission !== "CAUTION"
    && !["none", "low", "medium"].includes(newsRisk ?? "")) {
    return ["NEWS_BLOCKED", `News risk is ${newsRisk ?? "unknown"} and the agent may not trade news.`];
  }
  return null;
}

export interface ExecutionPermissionVerdict {
  permitted: boolean;
  action: ExecutionPermissionAction;
  autonomyLevel: number;
  /** Machine-readable hard-block code (null when not blocked). */
  blockCode: string | null;
  /** Human-readable reasons (ordered; first is decisive when blocked). */
  reasons: string[];
}

const APPROVED_OUTCOMES: ReadonlySet<SelfTradeDecisionOutcome> = new Set([
  "APPROVED",
  "APPROVED_REDUCED",
  "PREPARE_ONLY",
]);

export function evaluateExecutionPermission(
  input: ExecutionPermissionInput,
): ExecutionPermissionVerdict {
  const reasons: string[] = [];
  const block = (code: string, reason: string): ExecutionPermissionVerdict => {
    reasons.unshift(reason);
    return {
      permitted: false,
      action: "BLOCK",
      autonomyLevel: input.autonomyLevel,
      blockCode: code,
      reasons,
    };
  };

  // ── Hard pre-conditions (priority order; first failure is decisive) ────────
  if (input.killEngaged) {
    return block("KILL_SWITCH_ENGAGED", "A kill switch is engaged for this scope.");
  }
  if (input.agentStatus !== "ACTIVE") {
    return block("AGENT_NOT_ACTIVE", `Agent is ${input.agentStatus}, not ACTIVE.`);
  }
  if (!input.funded) {
    return block("AGENT_UNFUNDED", "Agent has no allocated capital.");
  }
  if (!APPROVED_OUTCOMES.has(input.outcome)) {
    return block("OUTCOME_NOT_APPROVED", `Decision outcome ${input.outcome} is not executable.`);
  }
  if (input.governor.status === "LOCKED") {
    return block("GOVERNOR_LOCKED", "Risk Governor is LOCKED.");
  }
  if (input.governor.hardBlocks.length > 0) {
    return block("GOVERNOR_HARD_BLOCK", `Governor hard block: ${input.governor.hardBlocks.join(", ")}.`);
  }
  if (input.handshake.blocked.length > 0) {
    return block("HANDSHAKE_BLOCKED", `Handshake blocked: ${input.handshake.blocked.join(", ")}.`);
  }
  if (isExpired(input.setupExpiresAt, input.now)) {
    return block("SETUP_EXPIRED", "The setup window has expired.");
  }
  if (input.quota.hardCapReached) {
    return block("QUOTA_HARD_CAP", "Daily trade hard cap reached.");
  }
  if (
    input.maxConcurrentPositions > 0 &&
    input.openPositionsCount >= input.maxConcurrentPositions
  ) {
    return block(
      "MAX_CONCURRENT_POSITIONS",
      `Max concurrent positions reached (${input.openPositionsCount}/${input.maxConcurrentPositions}).`,
    );
  }
  // The daily loss cap stops new entries. Managing and closing never pass here.
  const lossCap = input.maxDailyLossUsd ?? 0;
  if (input.dailyPnlUsd !== undefined && lossCap > 0) {
    if (input.dailyPnlUsd === null || !Number.isFinite(input.dailyPnlUsd)) {
      return block("DAILY_PNL_UNKNOWN", "Today's profit or loss is not fully known, so the agent's daily loss cap cannot be checked.");
    }
    if (input.dailyPnlUsd <= -lossCap) {
      return block("DAILY_LOSS_CAP", `The agent's daily loss cap is reached (${input.dailyPnlUsd} of -${lossCap}).`);
    }
  }
  const weekCap = input.maxWeeklyLossUsd ?? 0;
  if (input.weeklyPnlUsd !== undefined && weekCap > 0) {
    if (input.weeklyPnlUsd === null || !Number.isFinite(input.weeklyPnlUsd)) {
      return block("WEEKLY_PNL_UNKNOWN", "The last 7 days' profit or loss is not fully known, so the agent's weekly loss cap cannot be checked.");
    }
    if (input.weeklyPnlUsd <= -weekCap) {
      return block("WEEKLY_LOSS_CAP", `The agent's weekly loss cap is reached (${input.weeklyPnlUsd} of -${weekCap}).`);
    }
  }
  if (input.permissions) {
    const refusal = permissionRefusal(input.permissions, input.thesis?.newsRisk, input.now);
    if (refusal) return block(...refusal);
  }
  if (input.thesis == null) {
    return block("NO_THESIS", "No trade thesis (no protective stop / no edge).");
  }

  // ── Action resolution (mode + autonomy + outcome) ──────────────────────────
  // SHADOW agents never reach the live pipeline regardless of autonomy.
  if (input.agentMode !== "LIVE") {
    reasons.push("Agent is in SHADOW mode — logged only, never dispatched.");
    return {
      permitted: false,
      action: "LOG_ONLY",
      autonomyLevel: input.autonomyLevel,
      blockCode: null,
      reasons,
    };
  }

  // L0: log-only. L1: prepare a draft (no dispatch). L2+: execute.
  if (input.autonomyLevel <= 0) {
    reasons.push("Autonomy L0 — suggestion only, never dispatched.");
    return {
      permitted: false,
      action: "LOG_ONLY",
      autonomyLevel: input.autonomyLevel,
      blockCode: null,
      reasons,
    };
  }

  // Anything that actually stages/dispatches an order needs a real executing
  // user with master-live access. The pipeline re-checks this; we pre-check so
  // the failure is honest and attributed here rather than surfacing as a raw
  // pipeline block.
  if (input.executingUserId == null) {
    return block("NO_EXECUTING_USER", "No executing user resolved for this agent.");
  }
  if (!input.hasMasterLiveAccess) {
    return block(
      "NO_MASTER_LIVE_ACCESS",
      "Executing user lacks master-live access (approval + toggle + disclosure).",
    );
  }

  // L1 always stops at a staged draft, even on a fully APPROVED decision.
  // PREPARE_ONLY outcomes also stop at a draft regardless of autonomy level.
  if (input.autonomyLevel === 1 || input.outcome === "PREPARE_ONLY") {
    reasons.push(
      input.autonomyLevel === 1
        ? "Autonomy L1 — draft staged for human confirmation."
        : "Decision is PREPARE_ONLY — draft staged for human confirmation.",
    );
    return {
      permitted: true,
      action: "PREPARE_ONLY",
      autonomyLevel: input.autonomyLevel,
      blockCode: null,
      reasons,
    };
  }

  reasons.push("Permitted for autonomous live execution.");
  return {
    permitted: true,
    action: "EXECUTE",
    autonomyLevel: input.autonomyLevel,
    blockCode: null,
    reasons,
  };
}

function isExpired(setupExpiresAt: string | null, now: number): boolean {
  if (!setupExpiresAt) return false;
  const t = Date.parse(setupExpiresAt);
  if (Number.isNaN(t)) return false;
  return now > t;
}
