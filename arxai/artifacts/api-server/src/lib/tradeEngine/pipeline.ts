// Trade Engine — the one execution pipeline (Tier 1). LIVE, DEMO and PAPER
// are MODES of it, not separate execution paths.
//
//   submitTrade({ mode, intent: OPEN | CLOSE | MODIFY, ... })
//
//   LIVE  OPEN          → liveCommandPipeline createLiveDraft → confirm → dispatch
//                         (per-user arming, kill switch, the Risk Governor and
//                         the dispatch gates; Phase B is the only live writer)
//   DEMO  OPEN          → demoCommandQueue createDraftCommand → confirm →
//                         dispatch (the Risk Governor runs when consumed)
//   LIVE/DEMO CLOSE,
//   MODIFY              → lib/positions/governedOps on the trader's own
//                         ARX-governed position (opened outside ARX → refused)
//   PAPER OPEN / CLOSE /
//   MODIFY              → lib/tradeEngine/paperVenue (paper simulator book,
//                         the Risk Governor with venue PAPER)
//
// Staged contract (LIVE / DEMO): for flows that draft now and confirm or
// dispatch later (often from a separate request), or that must hold a lock
// or write attribution between the steps:
//
//   draftTrade({ mode: "LIVE", kind: "ENTRY" }, input) → createLiveDraft
//   draftTrade({ mode: "LIVE", kind: "OPS" }, input)   → createLiveOpsDraft
//                                                         (close / modify a ticket)
//   draftTrade({ mode: "DEMO" }, input)                → createDraftCommand
//   confirmTrade({ mode }, args)   → confirmLiveCommand | confirmCommand
//   dispatchTrade({ mode }, args)  → dispatchLiveCommand | dispatchApprovedCommand
//
// Each staged call passes the caller's input object to the venue queue
// unchanged and returns the queue's own result unchanged (same type, same
// refusal reasons), so a producer moved onto it behaves exactly as before.
//
// One-click LIVE channel (the instant-trade router):
//
//   submitInstantTrade(args) → lib/live/instantTrade.ts executeInstant
//
// executeInstant keeps all of its own gates (Eleanor authorization, one-click
// settings, rate limit, symbol cooldown, per-user lock, audit rows) and
// reaches Phase B through the staged contract above. Arguments and result
// pass through unchanged. Every producer (missions, self-trade agents, the
// one-click route, the assistant, the Position Guardian exit door) calls
// this, never executeInstant.
//
// Caller-priced PAPER fills (Build EE autopilot and monitor, operator QA
// fixture) and venue settlement:
//
//   fillPaperTrade({ mode: "PAPER", intent: "OPEN" }, args)  → openPaperFill
//   fillPaperTrade({ mode: "PAPER", intent: "CLOSE" }, args) → closePaperFill
//   settlePaperTrade(args)  → settlePaperOrder (stop / target hit, forced result)
//   voidPaperTrade(orderId) → voidPaperOrder (idempotency-race rollback)
//
// These pass through unchanged as well: the Risk Governor runs inside the
// venue (venue PAPER, OPEN / CLOSE) and its full decision (rule detail,
// audit id) is returned as-is, which Build EE writes into its rejection rows.
//
// Common routing is centralized here; internal transports enforce their gates: each mode delegates to the
// governed path that already existed, and every refusal is returned as-is.
// It never writes a table itself. scripts/src/ci/check-trade-engine-single-
// pipeline.ts fails on any runtime file that calls a venue queue directly
// without being a listed producer.

import type { GovernedPosition } from "../positions/governedOps.js";
import type { PaperOrderRow, PaperQuote } from "./paperVenue.js";
import type { IntentOrigin } from "../riskGovernor/preTrade.js";
import type * as LiveQueue from "../live/liveCommandPipeline.js";
import type * as DemoQueue from "../mt5/demoCommandQueue.js";
import type * as Instant from "../live/instantTrade.js";
import type * as PaperVenue from "./paperVenue.js";
import { demoPendingFields } from "../mt5/demoPendingOrder.js";

export const TRADE_MODES = ["LIVE", "DEMO", "PAPER"] as const;
export type TradeMode = (typeof TRADE_MODES)[number];
export type BrokerMode = Exclude<TradeMode, "PAPER">;
export type TradeIntent = "OPEN" | "CLOSE" | "MODIFY";
export type Side = "BUY" | "SELL";

/** A broker position: a ticket to resolve (optionally a partial size), or one already resolved by governedOps. */
export type BrokerTarget = { ticket: string; lots?: number | null } | { position: GovernedPosition };

export interface BrokerOpen {
  mode: BrokerMode; intent: "OPEN"; userId: number;
  symbol: string; side: Side; lots: number;
  /** A pending order's type (e.g. BUY_LIMIT) and price; omitted → market order.
   *  `stopLimitPrice`: the limit leg of a *_STOP_LIMIT order. `expirationEpoch`:
   *  UTC seconds for ORDER_TIME_SPECIFIED (omitted → GTC). */
  pending?: { orderType: string; price: number; stopLimitPrice?: number | null; expirationEpoch?: number | null } | null;
  /** LIVE only: the venue order type for a market order (defaults from side). */
  orderType?: string | null;
  stopLoss: number | null; takeProfit: number | null;
  sourcePage: string;
}
export interface BrokerClose { mode: BrokerMode; intent: "CLOSE"; userId: number; target: BrokerTarget; sourcePage: string }
export interface BrokerModify {
  mode: BrokerMode; intent: "MODIFY"; userId: number; target: BrokerTarget;
  /** The full new protection: null removes (the Risk Governor decides whether it may). */
  stopLoss: number | null; takeProfit: number | null;
  sourcePage: string;
}

export interface PaperOpen {
  mode: "PAPER"; intent: "OPEN"; userId: number;
  paperAccountId: number; symbol: string; side: Side; lots: number;
  orderType: "MARKET" | "LIMIT"; entryPrice: number | null;
  stopLoss: number; takeProfit: number;
  strategyId?: string | null; tradePlanId?: number | null; decisionId?: number | null;
  sourcePage: string;
  /** Governor intent origin (omitted → manual). */
  origin?: IntentOrigin;
  /** A real market quote with provenance: the order fills at it (owner decision 13). */
  quote?: PaperQuote | null;
  /** Retry-safe idempotency key: one order per (user, key). */
  clientRequestKey?: string | null;
  /** The caller's own in-flight row, excluded from the governor's duplicate scan. */
  intentRef?: string;
}
export interface PaperClose { mode: "PAPER"; intent: "CLOSE"; userId: number; orderId: number; sourcePage: string }
export interface PaperModify {
  mode: "PAPER"; intent: "MODIFY"; userId: number; orderId: number;
  /** An omitted field keeps the order's current value. */
  stopLoss?: number | null; takeProfit?: number | null;
  sourcePage: string;
}

export type TradeRequest = BrokerOpen | BrokerClose | BrokerModify | PaperOpen | PaperClose | PaperModify;

export type TradeResult =
  | { ok: true; mode: TradeMode; intent: TradeIntent; commandId: string | null; sent: boolean;
      /** The broker position the op acted on (CLOSE / MODIFY on LIVE or DEMO). */
      position?: GovernedPosition; paperOrder?: PaperOrderRow | null;
      /** PAPER: the request key had already booked this order (nothing new was booked). */
      replayed?: boolean }
  | { ok: false; mode: TradeMode; intent: TradeIntent; commandId: string | null; reason: string;
      /** PAPER Risk Governor refusals and geometry refusals carry their detail. */
      detail?: { primaryReason?: string | null; blockedBy?: string[]; auditEventId?: number | null; entryPrice?: number } };

/** The one entry: dispatch a trade request to its mode's governed path. */
export async function submitTrade(req: TradeRequest): Promise<TradeResult> {
  if (!(TRADE_MODES as readonly string[]).includes(req.mode)) {
    return { ok: false, mode: req.mode, intent: req.intent, commandId: null, reason: "UNKNOWN_TRADE_MODE" };
  }
  if (req.mode === "PAPER") return submitPaper(req);
  switch (req.intent) {
    case "OPEN": return req.mode === "DEMO" ? openDemo(req) : openLive(req);
    case "CLOSE":
    case "MODIFY": return submitPositionOp(req);
  }
}

// ── Staged contract (LIVE / DEMO) ─────────────────────────────────────────
type LiveEntryDraftInput = Parameters<typeof LiveQueue.createLiveDraft>[0];
type LiveOpsDraftInput = Parameters<typeof LiveQueue.createLiveOpsDraft>[0];
type DemoDraftInput = Parameters<typeof DemoQueue.createDraftCommand>[0];
type LiveStepArgs = Parameters<typeof LiveQueue.confirmLiveCommand>[0];
type DemoConfirmArgs = Parameters<typeof DemoQueue.confirmCommand>[0];
type DemoDispatchArgs = Parameters<typeof DemoQueue.dispatchApprovedCommand>[0];

/** Which staged venue step a request is for. */
export type StagedDraftStage = { mode: "LIVE"; kind: "ENTRY" | "OPS" } | { mode: "DEMO" };
export type StagedStepStage = { mode: BrokerMode };

const unknownStage = () => ({ ok: false as const, reason: "UNKNOWN_TRADE_MODE" });

/**
 * Staged draft: LIVE ENTRY → createLiveDraft, LIVE OPS → createLiveOpsDraft,
 * DEMO → createDraftCommand. Input and result pass through unchanged.
 */
export function draftTrade(stage: { mode: "LIVE"; kind: "ENTRY" }, input: LiveEntryDraftInput): ReturnType<typeof LiveQueue.createLiveDraft>;
export function draftTrade(stage: { mode: "LIVE"; kind: "OPS" }, input: LiveOpsDraftInput): ReturnType<typeof LiveQueue.createLiveOpsDraft>;
export function draftTrade(stage: { mode: "DEMO" }, input: DemoDraftInput): ReturnType<typeof DemoQueue.createDraftCommand>;
export async function draftTrade(stage: StagedDraftStage, input: unknown): Promise<unknown> {
  if (stage.mode === "LIVE") {
    const live = await import("../live/liveCommandPipeline.js");
    if (stage.kind === "ENTRY") return live.createLiveDraft(input as LiveEntryDraftInput);
    if (stage.kind === "OPS") return live.createLiveOpsDraft(input as LiveOpsDraftInput);
    return unknownStage();
  }
  if (stage.mode === "DEMO") {
    const queue = await import("../mt5/demoCommandQueue.js");
    return queue.createDraftCommand(input as DemoDraftInput);
  }
  return unknownStage();
}

/** Staged confirm: LIVE → confirmLiveCommand, DEMO → confirmCommand. */
export function confirmTrade(stage: { mode: "LIVE" }, args: LiveStepArgs): ReturnType<typeof LiveQueue.confirmLiveCommand>;
export function confirmTrade(stage: { mode: "DEMO" }, args: DemoConfirmArgs): ReturnType<typeof DemoQueue.confirmCommand>;
export async function confirmTrade(stage: StagedStepStage, args: LiveStepArgs | DemoConfirmArgs): Promise<unknown> {
  if (stage.mode === "LIVE") {
    const live = await import("../live/liveCommandPipeline.js");
    return live.confirmLiveCommand(args as LiveStepArgs);
  }
  if (stage.mode === "DEMO") {
    const queue = await import("../mt5/demoCommandQueue.js");
    return queue.confirmCommand(args as DemoConfirmArgs);
  }
  return unknownStage();
}

/**
 * Staged dispatch: LIVE → dispatchLiveCommand (every Phase B gate),
 * DEMO → dispatchApprovedCommand (per-user demo gate, Risk Governor at consume).
 */
export function dispatchTrade(stage: { mode: "LIVE" }, args: LiveStepArgs): ReturnType<typeof LiveQueue.dispatchLiveCommand>;
export function dispatchTrade(stage: { mode: "DEMO" }, args: DemoDispatchArgs): ReturnType<typeof DemoQueue.dispatchApprovedCommand>;
export async function dispatchTrade(stage: StagedStepStage, args: LiveStepArgs | DemoDispatchArgs): Promise<unknown> {
  if (stage.mode === "LIVE") {
    const live = await import("../live/liveCommandPipeline.js");
    return live.dispatchLiveCommand(args as LiveStepArgs);
  }
  if (stage.mode === "DEMO") {
    const queue = await import("../mt5/demoCommandQueue.js");
    return queue.dispatchApprovedCommand(args as DemoDispatchArgs);
  }
  return unknownStage();
}

// ── LIVE one-click channel (instant-trade router) ─────────────────────────
type InstantArgs = Parameters<typeof Instant.executeInstant>[0];

/**
 * One-click LIVE: delegates to executeInstant with the same arguments and
 * returns its result unchanged. Loaded lazily: instantTrade imports this
 * module's staged contract, so a static import here would be a cycle.
 */
export async function submitInstantTrade(args: InstantArgs): ReturnType<typeof Instant.executeInstant> {
  const instant = await import("../live/instantTrade.js");
  return instant.executeInstant(args);
}

// ── PAPER caller-priced fills and venue settlement ────────────────────────
type PaperFillCloseArgs = Parameters<typeof PaperVenue.closePaperFill>[0];
export type PaperFillStage = { mode: "PAPER"; intent: "OPEN" | "CLOSE" };

/**
 * Caller-priced PAPER fill: OPEN → openPaperFill, CLOSE → closePaperFill.
 * The venue runs the Risk Governor (venue PAPER) before it books; input and
 * result (including the governor's decision on a refusal) pass through unchanged.
 */
export function fillPaperTrade(stage: { mode: "PAPER"; intent: "OPEN" }, args: PaperVenue.PaperFillOpenArgs): ReturnType<typeof PaperVenue.openPaperFill>;
export function fillPaperTrade(stage: { mode: "PAPER"; intent: "CLOSE" }, args: PaperFillCloseArgs): ReturnType<typeof PaperVenue.closePaperFill>;
export async function fillPaperTrade(stage: PaperFillStage, args: PaperVenue.PaperFillOpenArgs | PaperFillCloseArgs): Promise<unknown> {
  if (stage.mode === "PAPER") {
    const venue = await import("./paperVenue.js");
    if (stage.intent === "OPEN") return venue.openPaperFill(args as PaperVenue.PaperFillOpenArgs);
    if (stage.intent === "CLOSE") return venue.closePaperFill(args as PaperFillCloseArgs);
  }
  return unknownStage();
}

/** The venue's own exit fill of an order the governor already allowed (settlePaperOrder). */
export async function settlePaperTrade(args: Parameters<typeof PaperVenue.settlePaperOrder>[0]): Promise<boolean> {
  const venue = await import("./paperVenue.js");
  return venue.settlePaperOrder(args);
}

/** Roll back an order booked a moment ago that lost an idempotency race (voidPaperOrder). */
export async function voidPaperTrade(orderId: number): Promise<void> {
  const venue = await import("./paperVenue.js");
  return venue.voidPaperOrder(orderId);
}

// ── DEMO ──────────────────────────────────────────────────────────────────
async function openDemo(r: BrokerOpen): Promise<TradeResult> {
  const fail = (commandId: string | null, reason: string): TradeResult =>
    ({ ok: false, mode: "DEMO", intent: "OPEN", commandId, reason });
  const queue = await import("../mt5/demoCommandQueue.js");
  const draft = await queue.createDraftCommand({
    userId: r.userId, commandType: r.pending ? "PLACE_PENDING_ORDER" : "PLACE_MARKET_ORDER",
    payload: {
      symbol: r.symbol, side: r.side, lotSize: r.lots, stopLoss: r.stopLoss, takeProfit: r.takeProfit,
      sourcePage: r.sourcePage,
      // EA v1.32 reads orderType / entry (fallback price) / stopLimitPrice /
      // expirationEpoch — the same keys the live mirror sends v154.
      ...(r.pending ? demoPendingFields(r.pending) : {}),
    },
  });
  if (!draft.ok || !draft.command) return fail(null, draft.reason ?? "DRAFT_REFUSED");
  const commandId = draft.command.commandId;
  const confirmed = await queue.confirmCommand({ userId: r.userId, commandId });
  if (!confirmed.ok) return fail(commandId, confirmed.reason ?? "CONFIRM_REFUSED");
  if (confirmed.command?.status === "SENT_TO_MT5_DEMO") return { ok: true, mode: "DEMO", intent: "OPEN", commandId, sent: true };
  const sent = await queue.dispatchApprovedCommand({ userId: r.userId, commandId });
  return sent.ok && sent.command?.status === "SENT_TO_MT5_DEMO"
    ? { ok: true, mode: "DEMO", intent: "OPEN", commandId, sent: true }
    : fail(commandId, sent.reason ?? sent.command?.status ?? "DISPATCH_REFUSED");
}

// ── LIVE ──────────────────────────────────────────────────────────────────
async function openLive(r: BrokerOpen): Promise<TradeResult> {
  const fail = (commandId: string | null, reason: string): TradeResult =>
    ({ ok: false, mode: "LIVE", intent: "OPEN", commandId, reason });
  const pipe = await import("../live/liveCommandPipeline.js");
  const draft = await pipe.createLiveDraft({
    userId: r.userId,
    commandType: r.pending ? "PLACE_LIVE_PENDING_ORDER" : "PLACE_LIVE_MARKET_ORDER",
    symbol: r.symbol, side: r.side,
    orderType: r.pending?.orderType ?? r.orderType ?? (r.side === "SELL" ? "MARKET_SELL" : "MARKET_BUY"),
    requestedVolume: r.lots,
    stopLoss: r.stopLoss, takeProfit: r.takeProfit,
    sourcePage: r.sourcePage,
    // The live bridge mirror (buildBridgedMt5CommandPayload) forwards price /
    // entry / stopLimitPrice / expirationEpoch to v154 HandlePlacePending.
    payload: r.pending ? demoPendingFields(r.pending) : {},
  });
  if (!draft.ok) return fail(null, draft.reason);
  const commandId = draft.command.commandId;
  const confirmed = await pipe.confirmLiveCommand({ userId: r.userId, commandId });
  if (!confirmed.ok) return fail(commandId, confirmed.reason);
  const sent = await pipe.dispatchLiveCommand({ userId: r.userId, commandId });
  const status = (sent as { command?: { status?: string } }).command?.status ?? null;
  return sent.ok && status !== "LIVE_BLOCKED"
    ? { ok: true, mode: "LIVE", intent: "OPEN", commandId, sent: true }
    : fail(commandId, (sent as { reason?: string }).reason ?? status ?? "DISPATCH_REFUSED");
}

// ── LIVE / DEMO position operations ───────────────────────────────────────
async function submitPositionOp(r: BrokerClose | BrokerModify): Promise<TradeResult> {
  const fail = (reason: string, commandId: string | null = null): TradeResult =>
    ({ ok: false, mode: r.mode, intent: r.intent, commandId, reason });
  const ops = await import("../positions/governedOps.js");
  const pos = "position" in r.target
    ? r.target.position
    : await ops.findGovernedPosition(r.userId, r.target.ticket, r.target.lots ?? null, { venue: r.mode });
  if (!pos) return fail("NOT_AN_ARX_GOVERNED_POSITION");
  if (pos.venue !== r.mode) return fail(`POSITION_IS_${pos.venue}`);
  const op = r.intent === "CLOSE"
    ? await ops.submitGovernedClose(r.userId, pos, r.sourcePage)
    : await ops.submitGovernedModify(r.userId, pos, r.stopLoss, r.takeProfit, r.sourcePage);
  return op.ok
    ? { ok: true, mode: r.mode, intent: r.intent, commandId: op.commandId, sent: true, position: pos }
    : fail(op.reason ?? "REFUSED", op.commandId);
}

// ── PAPER ─────────────────────────────────────────────────────────────────
async function submitPaper(r: PaperOpen | PaperClose | PaperModify): Promise<TradeResult> {
  const venue = await import("./paperVenue.js");
  const res = r.intent === "OPEN"
    ? await venue.openPaperOrder({
      userId: r.userId, paperAccountId: r.paperAccountId, symbol: r.symbol, side: r.side,
      orderType: r.orderType, lots: r.lots, entryPrice: r.entryPrice,
      stopLoss: r.stopLoss, takeProfit: r.takeProfit,
      strategyId: r.strategyId ?? null, tradePlanId: r.tradePlanId ?? null, decisionId: r.decisionId ?? null,
      caller: r.sourcePage,
      ...(r.origin ? { origin: r.origin } : {}),
      ...(r.quote ? { quote: r.quote } : {}),
      ...(r.clientRequestKey ? { clientRequestKey: r.clientRequestKey } : {}),
      ...(r.intentRef ? { intentRef: r.intentRef } : {}),
    })
    : r.intent === "MODIFY"
      ? await venue.modifyPaperOrder({ userId: r.userId, orderId: r.orderId, stopLoss: r.stopLoss, takeProfit: r.takeProfit, caller: r.sourcePage })
      : await venue.closePaperOrder({ userId: r.userId, orderId: r.orderId, caller: r.sourcePage });
  if (res.ok) {
    return { ok: true, mode: "PAPER", intent: r.intent, commandId: null, sent: false, paperOrder: res.order,
      ...(res.replayed ? { replayed: true } : {}) };
  }
  const detail = res.reason === "RISK_GOVERNOR_BLOCK"
    ? { primaryReason: res.primaryReason, blockedBy: res.blockedBy, auditEventId: res.auditEventId }
    : (res.reason === "INVALID_SLTP_GEOMETRY" || res.reason === "LIMIT_PRICE_NOT_REACHED") && res.entryPrice !== undefined ? { entryPrice: res.entryPrice } : undefined;
  return { ok: false, mode: "PAPER", intent: r.intent, commandId: null, reason: res.reason, ...(detail ? { detail } : {}) };
}


/** Legacy mirrored DEMO positions close through the engine, never a route-owned mailbox writer. */
export async function closeLegacyDemoTrade(args: { userId: number; cardId: string }) {
  const venue = await import("./legacyDemoClose.js");
  return venue.queueLegacyDemoClose(args);
}
