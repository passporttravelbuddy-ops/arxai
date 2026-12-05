// Pre-trade Risk Governor — context loading, enforcement and audit.
//
// `enforcePreTradeRisk(intent)` is the call every order path makes before it
// writes an order row or queues a broker command. It:
//   1. resolves the user's effective limits (strictest stored value wins),
//   2. loads the facts for the venue (paper ledger, or the user's MT5 bridge),
//      letting the caller supply facts it already holds (the quote it will
//      fill at, its own in-flight rows) so the check and the fill agree,
//   3. evaluates all 13 rules (./preTrade.ts, pure),
//   4. writes one user_risk_events row per evaluation (pass or block) so
//      every decision has an audit trail, unless `preview` is set.
//
// Any failure while loading facts BLOCKS the intent (fail-closed). The
// function never places, queues or modifies an order itself.
//
// The one exception to a block is a written trader override on a PAPER
// venue, and only when rule 13 (the trader's own discipline settings) is the
// sole rule that blocked and the trader's settings allow overrides. The 12
// exposure rules and the stop switches can never be overridden.

import { aiEntryPolicyReason, paperEntryPolicyReason } from "../safety/entryPolicy.js";
import { readPaperEntryPosture } from "../safety/platformSwitches.js";
import { classifyHeartbeatAgeMs, MT5_CLOSE_HEARTBEAT_ALLOWANCE_MS, heartbeatAllowsRiskReducingClose } from "../brokerHub/freshness.js";
import { livePositionLedger, livePositionColumns } from "../positions/ledger.js";
import { loadDemoCloses } from "./demoCloses.js";
import { demoPendingExpired } from "../mt5/demoPendingOrder.js";
import { pendingOrderGoneAtBroker } from "../brokerHub/pendingOrderSweep.js";
import { listMyLivePendingOrders, type LivePendingOrderView } from "../live/livePendingOrders.js";
import { EPISTEMIC_STATUSES } from "../live/unknownClassifier.js";
import { readOpenPositions, RISK_COUNT_BASIS } from "../positions/openPositions.js";
import { db } from "@workspace/db";
import {
  tradesTable,
  tradeActionRequestsTable,
  arxLiveCommandsTable,
  mt5DemoCommandsTable,
  arxSymbolSpecsTable,
  virtualTradingAccountsTable,
  userEquityPeaksTable,
  sharedTradeAttributionTable,
} from "@workspace/db/schema";
import { and, desc, eq, gte, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { getConnection, getUserActiveConnection } from "../brokerHub/connections.js";
import { logRiskEvent } from "./riskEvents.js";
import { loadEffectiveLimits } from "./limitSettings.js";
import {
  readActivePaperAccount, readOpenPaperOrders, readPaperOrdersOpenedSince, sumPaperRealizedSince,
  readPaperCloses, countPaperOpenedSinceStillOpen,
} from "../tradeEngine/paperBookReader.js";
import { decideContractSize, resolveQuoteToAccountFx, type ResolvedContractSize } from "../mt5/contractSize.js";
import { routeQuote } from "../data/marketDataRouter.js";
import { readMt5Quote } from "../data/providers/mt5Provider.js";
import { PAPER_ACCOUNT_CURRENCY, paperRiskTotals, resolvePaperContract } from "../paperExecution/paperPnl.js";
import { paperModelEquity, paperRiskEquity, valueOpenPaperPositions, type PaperRiskEquity } from "../paperExecution/paperOpenRisk.js";
import { loadTradingHalt, loadBrokerControlHalt } from "../safety/tradingHalt.js";
import { brokerReadAdapter } from "../brokerHub/readAdapters.js";
import { isAllocationBlown } from "../live/allocationBlown.js";
import {
  evaluatePreTradeRisk,
  RISK_RULE_IDS,
  type AccountSnapshotFacts,
  type EffectiveLimits,
  type InstrumentModel,
  type PaperEquityBases,
  type RiskAccount,
  type RiskContext,
  type RiskDecision,
  type RiskInFlight,
  type RiskPosition,
  type RiskQuote,
  type TradeIntent,
  type BrokerStatus,
  type TradingActivity,
  summarizeActivity,
  tradingDayStart,
  TRADING_HALT,
} from "./preTrade.js";

export * from "./preTrade.js";

/**
 * The paper risk model: Δprice × lots × 100, quoted 1:1 in USD
 * (paperExecution/paperPnl.ts PAPER_LEDGER_MODEL_CONTRACT_SIZE). Every paper
 * order was priced at it before the paper venue sized P&L at the instrument's
 * contract size, and the venue still counts a loss it cannot size at it. The
 * governor never prices a paper order below it (paperInstrumentModel).
 */
export const PAPER_LEDGER_INSTRUMENT: InstrumentModel = {
  contractSize: 100, quoteToAccountFx: 1, volumeStep: 0.01, minVolume: 0.01, maxVolume: null,
  source: "paper_ledger_model",
};

/**
 * Instrument model the governor prices a paper order with. The paper venue
 * books P&L at the instrument's contract size (paperPnl.resolvePaperContract:
 * the owner's broker spec, else the FX standard lot for a fiat pair) converted
 * to USD, so a 50-pip stop on 5 lots of EURUSD books −2,500, not the −2.50 the
 * paper risk model reads. The governor prices loss at stop, notional and
 * margin at the larger of the two per-lot money values, so it never prices an
 * order below what the venue books, nor below the paper risk model it used
 * before contract sizing. A symbol whose contract size or USD rate is unknown
 * uses the paper risk model, the figure the venue counts its loss at.
 * Volume step and limits stay the paper model's.
 */
export function paperInstrumentModel(symbol: string, contract: ResolvedContractSize, price: number | null): InstrumentModel {
  if (contract.contractSize == null) return PAPER_LEDGER_INSTRUMENT;
  const fx = resolveQuoteToAccountFx({
    symbol, profitCurrency: contract.profitCurrency, accountCurrency: PAPER_ACCOUNT_CURRENCY, closePrice: price ?? Number.NaN,
  });
  if (fx.factor == null) return PAPER_LEDGER_INSTRUMENT;
  const sized = contract.contractSize * fx.factor;
  const model = PAPER_LEDGER_INSTRUMENT.contractSize! * PAPER_LEDGER_INSTRUMENT.quoteToAccountFx!;
  if (!Number.isFinite(sized) || !(sized > model)) return PAPER_LEDGER_INSTRUMENT;
  return {
    ...PAPER_LEDGER_INSTRUMENT,
    contractSize: contract.contractSize, quoteToAccountFx: fx.factor,
    source: `paper_contract:${contract.source ?? "unknown"}`,
  };
}
/** Paper accounts carry no leverage column; margin is modelled at 1:100. */
export const PAPER_ACCOUNT_LEVERAGE = 100;

// EA heartbeat budget: the shared heartbeat policy (owner decision 17).
// Fresh below 15 s; 15–60 s the bridge is degraded (closing still allowed);
// 60 s or older is labelled disconnected. A separate close-only allowance
// preserves the historical inclusive 120s boundary for connected transports.

const IN_FLIGHT_ACTION_STATUSES = ["confirmed", "guard_checking", "queued", "sent_to_mt5"];
const LIVE_TERMINAL = ["LIVE_FILLED", "LIVE_REJECTED", "LIVE_FAILED", "LIVE_BLOCKED", "LIVE_CANCELLED", "LIVE_CLOSED", "LIVE_EXPIRED"];
// PLACED_DEMO: a pending order resting at the broker. Not a position, but it
// can fill at any moment, so it counts as pending exposure (never as filled).
const DEMO_IN_FLIGHT = ["USER_CONFIRMATION_REQUIRED", "DEMO_APPROVED", "SENT_TO_MT5_DEMO", "PLACED_DEMO"];

// A command already handed to the bridge is in flight until the broker
// answers, and so is one whose outcome is unknown (LIVE_UNKNOWN /
// LIVE_RECONCILIATION_REQUIRED: it may have executed) until the reconciler
// settles it, as the exposure reservation already holds it. An unsent draft
// only counts while it could still be confirmed.
const UNSENT_DRAFT_WINDOW_MS = 30 * 60_000;
function isLiveQueueRow(status: string, createdAt: Date, now: Date): boolean {
  if (status.startsWith("SENT_TO_MT5") || status === "PLACED_DEMO") return true;
  if ((EPISTEMIC_STATUSES as readonly string[]).includes(status)) return true;
  return now.getTime() - createdAt.getTime() <= UNSENT_DRAFT_WINDOW_MS;
}

/**
 * LIVE pending orders working at the broker, as pending exposure. A Buy/Sell
 * Limit, Stop or Stop Limit the broker accepted is recorded LIVE_ACKNOWLEDGED
 * (older rows LIVE_FILLED) with its order ticket. It is not a position, but it
 * can fill at any moment, so like DEMO's PLACED_DEMO it counts as pending
 * exposure past the unsent-draft window, however old it is. A placement whose
 * outcome is unknown is counted from the command queue above instead. The
 * list (live/livePendingOrders.ts) leaves out orders that filled into a
 * position (counted as positions), expired, or were cancelled. Rows already
 * counted from the command queue are not counted twice.
 */
export function restingLivePendingInFlight(
  working: ReadonlyArray<Pick<LivePendingOrderView, "commandId" | "symbol" | "side" | "volume" | "placedAt">>,
  counted: ReadonlySet<string>,
  now: Date,
): RiskInFlight[] {
  const out: RiskInFlight[] = [];
  for (const o of working) {
    const ref = `live_command:${o.commandId}`;
    if (counted.has(ref) || !(o.volume > 0)) continue;
    const at = o.placedAt ? new Date(o.placedAt) : now;
    out.push({ ref, symbol: o.symbol, side: o.side, lots: o.volume, at: Number.isFinite(at.getTime()) ? at : now, kind: "pending" });
  }
  return out;
}

export interface RiskFacts {
  now?: Date;
  account?: RiskAccount | null;
  /** Defaults to the loaded snapshot, or none when `account` is supplied. */
  accountSnapshot?: AccountSnapshotFacts | null;
  instruments?: Record<string, InstrumentModel>;
  quote?: RiskQuote | null;
  positions?: RiskPosition[];
  /** Added to the in-flight rows the loader finds. */
  extraInFlight?: RiskInFlight[];
  /**
   * Replaces the loaded in-flight rows entirely. For a book ARX keeps outside
   * the paper/broker tables (the simulator OMS), whose own orders are the only
   * ones that can duplicate or conflict.
   */
  inFlight?: RiskInFlight[];
  broker?: RiskContext["broker"];
  daily?: RiskContext["daily"];
  halt?: RiskContext["halt"];
  equityPeak?: RiskContext["equityPeak"];
  /** Defaults to the loaded paper account's bases, or none when `account` is supplied. */
  paperEquityBases?: PaperEquityBases | null;
  activity?: TradingActivity | null;
  market?: RiskContext["market"];
  venueRules?: RiskContext["venueRules"];
  allocation?: RiskContext["allocation"];
}

export interface EnforceOptions {
  /** Evaluate and return the decision without writing the audit row. */
  preview?: boolean;
  facts?: RiskFacts;
  /** PAPER venue: the paper account the order will book against. */
  paperAccountId?: number | null;
  /** DEMO/LIVE venue: the bridge the command will route to (defaults to the user's own). */
  connectionId?: number | null;
  /** Shared-master routing: equity and margin come from the user's virtual allocation. */
  virtualAccountId?: number | null;
  /** Free-form context copied into the audit row (route, command id …). */
  auditContext?: Record<string, unknown>;
  /** PAPER only: the trader's written override of a block raised by rule 13 alone. */
  override?: { reason: string } | null;
  /** The entry carries an AI decision id whatever its origin label (AI-entry hold). */
  generatedEntry?: boolean;
}

export interface EnforceResult extends RiskDecision {
  allowed: boolean;
  auditEventId: number | null;
  limits: EffectiveLimits | null;
  /** Set when a trader override let a discipline-only block through. */
  override?: { reason: string; rule: "trading_discipline" } | null;
}

/** True when `override` may pass this decision (see the header). */
export function overrideApplies(
  intent: TradeIntent,
  decision: RiskDecision,
  limits: EffectiveLimits | null,
  override: { reason: string } | null | undefined,
): boolean {
  return !!override && override.reason.trim().length >= 5
    && intent.venue === "PAPER"
    && decision.decision === "BLOCK"
    && !!limits?.discipline.allowOverrideInPaperMode
    && decision.blockedBy.length === 1 && decision.blockedBy[0] === "trading_discipline";
}

const ACTIVITY_CLOSES = 50;

/** The governor's trading day (preTrade.tradingDayStart, owner decision 9). */
const startOfTodayUtc = tradingDayStart;

/**
 * The governor's own trading-activity facts for a venue (rule 13: trades on
 * the trading day, weekly P/L, losing streak, cooldown), from the same
 * ledger the governor decides on. For views and advisory checks that show or
 * apply the daily-trade limit (owner decision 9), so they count what the
 * governor counts. null = the facts could not be read. Read-only.
 */
export async function loadTradingActivity(
  userId: number,
  venue: TradeIntent["venue"],
  opts: { now?: Date; paperAccountId?: number | null; connectionId?: number | null } = {},
): Promise<TradingActivity | null> {
  const now = opts.now ?? new Date();
  const intent: TradeIntent = { userId, venue, origin: "system", action: "OPEN", symbol: "", side: null, lots: null };
  try {
    const loaded = venue === "PAPER"
      ? await loadPaperFacts(intent, { paperAccountId: opts.paperAccountId ?? null }, now)
      : await loadBrokerFacts(intent, { connectionId: opts.connectionId ?? null }, now, null);
    // No active paper account = no paper book to count (not an unreadable one).
    if (venue === "PAPER" && loaded.account == null) return summarizeActivity([], 0, now, "paper_orders:no_active_account");
    return loaded.activity ?? null;
  } catch {
    return null;
  }
}

// The limit-settings rows are read in ./limitSettings.ts (the one reader).
export { loadStoredLimitRows, loadEffectiveLimits } from "./limitSettings.js";

/**
 * Pending OPEN intents from the Trade Action Center, shared by every venue.
 * Same 5-minute window as the guard chain's own duplicate check: the action
 * queue parks commands as BLOCKED, so an old "queued" row is not in flight.
 */
const ACTION_IN_FLIGHT_WINDOW_MS = 5 * 60_000;
async function loadActionInFlight(userId: number, venue: TradeIntent["venue"], now: Date): Promise<RiskInFlight[]> {
  const mode = venue === "PAPER" ? "SIMULATED" : venue;
  const rows = await db.select().from(tradeActionRequestsTable).where(and(
    eq(tradeActionRequestsTable.userId, userId),
    gte(tradeActionRequestsTable.createdAt, new Date(now.getTime() - ACTION_IN_FLIGHT_WINDOW_MS)),
    eq(tradeActionRequestsTable.actionType, "OPEN"),
    eq(tradeActionRequestsTable.requestedMode, mode),
    inArray(tradeActionRequestsTable.status, IN_FLIGHT_ACTION_STATUSES),
  ));
  return rows.filter((r) => (r.side === "BUY" || r.side === "SELL") && r.lotSize != null).map((r) => ({
    ref: `trade_action:${r.id}`, symbol: r.symbol, side: r.side as "BUY" | "SELL",
    lots: r.lotSize!, at: r.createdAt, kind: "pending" as const,
  }));
}

// The booked figures ride along with the paper risk count (for the refusals
// and the risk overview's note) only when they differ by at least half a
// cent: the two totals are summed from float columns, so equal figures can
// differ in the last digits. The risk figures themselves are never rounded up.
const DISCLOSE_DIFFERENCE = 0.005;

// PAPER facts come from the paper book's read side (owner decision 7):
// paper_orders of the active paper account, never paper_trades (the journal)
// or trades (legacy / DEMO).
async function loadPaperFacts(intent: TradeIntent, opts: EnforceOptions, now: Date, quote: RiskQuote | null = null): Promise<Omit<RiskContext, "limits" | "now">> {
  const acct = await readActivePaperAccount(intent.userId, opts.paperAccountId);

  let positions: RiskPosition[] = [];
  const inFlight: RiskInFlight[] = [];
  let realized: number | null = 0;
  // The stored balance and equity add up each close's booked P&L. The risk
  // count takes the lower of two full totals over the same closes, the booked
  // total and the total at the paper risk model (move × lots × 100;
  // paperPnl.paperRiskTotals), never a sum of per-close figures. So the
  // equity every cap is checked against is the booked equity lowered by
  // min(0, model total − booked total) over every settled order on the
  // account: never above the booked equity, never above the equity the same
  // closes gave when every close was counted at the model, and equal to one
  // of them (it cannot drift below both). Today's total is taken the same way
  // (sumPaperRealizedSince), with today's booked total carried alongside.
  // Open positions: each at the lower of its sized and its ×100 value at the
  // price the paper venue marks it at, and never above the floating P&L the
  // account stores (paperExecution/paperOpenRisk.ts). Read-only: nothing here
  // settles an order, so preview mode reads the same figure.
  let risk: PaperRiskEquity | null = null;
  let todayBooked: number | null = null;
  // Every settled order on the account, newest close first.
  let allCloses: Awaited<ReturnType<typeof readPaperCloses>> = [];
  // The drawdown rule's two full bases (booked, and the paper risk model).
  let paperEquityBases: PaperEquityBases | null = null;
  let atiOwnedPaperBook = false;
  if (acct) {
    const book = { account: acct.id };
    const open = await readOpenPaperOrders(book);
    positions = open.map((o) => ({
      symbol: o.symbol, side: o.direction as "BUY" | "SELL", lots: o.lotSize,
      entryPrice: o.entryPrice, stopLoss: o.stopLoss,
    }));
    const since = new Date(now.getTime() - 60 * 60_000);
    const recent = await readPaperOrdersOpenedSince(book, since);
    for (const o of recent) {
      inFlight.push({ ref: `paper_order:${o.id}`, symbol: o.symbol, side: o.direction as "BUY" | "SELL",
        lots: o.lotSize, at: o.openedAt, kind: "filled" });
    }
    realized = await sumPaperRealizedSince(book, startOfTodayUtc(now));
    const dayStart = startOfTodayUtc(now).getTime();
    const closes = allCloses = await readPaperCloses(book);
    atiOwnedPaperBook = intent.action === "OPEN" && opts.paperAccountId === acct.id && acct.userId === intent.userId && open.every((order) => order.userId === intent.userId) &&
      recent.every((order) => order.userId === intent.userId) && closes.every((order) => order.userId === intent.userId);
    const today = paperRiskTotals(closes.filter((c) => c.closedAt.getTime() >= dayStart));
    if (today.risk < today.booked - DISCLOSE_DIFFERENCE) todayBooked = today.booked;
    const openValue = await valueOpenPaperPositions(open, {
      now, userId: intent.userId,
      quote: quote && intent.symbol ? { symbol: intent.symbol, bid: quote.bid, ask: quote.ask, source: quote.source } : null,
    });
    risk = paperRiskEquity(acct, closes, openValue);
    // The drawdown rule measures each full basis against a peak on the same
    // basis: the booked equity against the peak recorded from it, and the
    // equity at the paper risk model against the highest equity at that
    // model, read from the same closes (never stored). The booked equity
    // counts open positions at the venue's mark now, as the risk count does:
    // the stored equity is only as new as the account's last revaluation
    // (markToMarket), and nothing revalues it before the governor runs. It
    // takes the lower of the stored floating P&L and the open positions'
    // sized P&L at the mark, so it is never above the stored equity.
    // The stored balance is just as old: the Build EE monitor, the
    // autopilot's opens and closes and the EE manual close settle orders
    // without a revaluation. So the booked equity is the lower of that figure
    // and the balance read from the closes (the starting balance plus every
    // settled close's booked P&L, the account owner's orders only, as
    // markToMarket derives the stored balance) plus the open positions' sized
    // P&L at the mark. Each figure is whole on its own basis (a close settled
    // since the revaluation is in the second only, its stored floating P&L in
    // the first only), so nothing is counted twice, and the lower one is
    // never above the stored equity. A difference within the stored
    // column's float precision is not a close the account has not stored.
    const model = paperModelEquity(acct, closes, openValue, now);
    const storedFloating = acct.equity - acct.currentBalance;
    const openAtMarkLower = openValue.sized < storedFloating;
    const storedBasis = acct.currentBalance + Math.min(storedFloating, openValue.sized);
    const ownCloses = closes.filter((c) => (acct.userId == null ? c.userId == null : c.userId === acct.userId));
    const closesBalance = acct.startingBalance + paperRiskTotals(ownCloses).booked;
    const closesBasis = closesBalance + openValue.sized;
    const fromCloses = closesBasis < storedBasis - DISCLOSE_DIFFERENCE - Math.abs(acct.currentBalance) * 2 ** -23;
    paperEquityBases = {
      bookedEquity: fromCloses ? closesBasis : storedBasis,
      storedEquity: acct.equity, storedAt: acct.updatedAt ?? null,
      bookedBalance: fromCloses ? closesBalance : acct.currentBalance,
      ...(fromCloses ? { storedBalance: acct.currentBalance } : {}),
      bookedOpenValuedAtStop: fromCloses || openAtMarkLower ? [...openValue.valuedAtStop] : [],
      modelEquity: model.equity, modelPeakEquity: model.peakEquity, modelPeakAt: model.peakAt,
      modelOpenValuedAtStop: model.openValuedAtStop,
      source: `paper_account:${acct.id}`,
    };
  }
  inFlight.push(...await loadActionInFlight(intent.userId, "PAPER", now));
  const riskEquity = risk ? risk.equity : null;
  const account: RiskAccount | null = acct ? {
    equity: riskEquity, freeMargin: riskEquity! - acct.marginUsed,
    leverage: PAPER_ACCOUNT_LEVERAGE, currency: "USD", source: `paper_account:${acct.id}`,
    ...(riskEquity! < acct.equity - DISCLOSE_DIFFERENCE ? { bookedEquity: acct.equity } : {}),
  } : null;
  const floatingLower = risk != null && risk.floating < risk.bookedFloating - DISCLOSE_DIFFERENCE;

  let activity: TradingActivity | null = null;
  if (acct) {
    try {
      const book = { account: acct.id };
      const recentCloses = await readPaperCloses(book, { limit: ACTIVITY_CLOSES });
      const openedToday = positions.length ? await countPaperOpenedSinceStillOpen(book, startOfTodayUtc(now)) : 0;
      // The losing streak, the cooldown and the last-hour checks read the
      // newest closes' signs (pnl). Today's trade count and the week's P/L
      // cover every close in their window, from the full close list read
      // above: the week's P/L is the lower of the week's booked and model
      // totals. As on DEMO and LIVE (loadBrokerFacts), the week's P/L counted
      // is the lower of that whole-week risk count and the risk count of the
      // newest ACTIVITY_CLOSES closes within the week (they differ only when
      // more than ACTIVITY_CLOSES closed in the week and the older ones net
      // positive), so the weekly cap never counts less loss than the newest
      // closes show; both figures are carried so the refusal can name them.
      const summary = summarizeActivity(recentCloses.map((c) => ({ closedAt: c.closedAt, pnl: c.pnl })),
        openedToday, now, `paper_orders:account:${acct.id}`);
      const dayStart = startOfTodayUtc(now).getTime();
      const weekStart = now.getTime() - 7 * 86_400_000;
      const weekCloses = allCloses.filter((c) => c.closedAt.getTime() >= weekStart);
      const week = paperRiskTotals(weekCloses);
      const newestInWeek = recentCloses.filter((c) => c.closedAt.getTime() >= weekStart);
      const newest = paperRiskTotals(newestInWeek);
      const newestLower = newestInWeek.length > 0 && newest.risk < week.risk - 0.005;
      const counted = newestLower ? newest : week;
      activity = {
        ...summary,
        tradesToday: openedToday + allCloses.filter((c) => c.closedAt.getTime() >= dayStart).length,
        weekRealizedPnl: Number(counted.risk.toFixed(2)),
        ...(counted.risk < counted.booked - DISCLOSE_DIFFERENCE ? { bookedWeekRealizedPnl: Number(counted.booked.toFixed(2)) } : {}),
        ...(newestLower ? {
          allWeekRealizedPnl: Number(week.risk.toFixed(2)),
          weekNewestCloses: {
            counted: newestInWeek.length,
            since: new Date(Math.min(...newestInWeek.map((c) => c.closedAt.getTime()))),
            ofTotal: Math.max(weekCloses.length, newestInWeek.length),
          },
        } : {}),
      };
    } catch { activity = null; }
  }

  // Each symbol at the contract size the paper venue books it at, never below
  // the paper risk model (paperInstrumentModel). The USD rate of a pair quoted
  // in the base currency (USDJPY) needs a price: the quote for the order's
  // symbol, else the order's entry, else an open position's entry.
  const instruments: Record<string, InstrumentModel> = {};
  const quoteMid = quote
    ? (quote.bid != null && quote.ask != null ? (quote.bid + quote.ask) / 2 : quote.bid ?? quote.ask ?? null)
    : null;
  for (const s of new Set([intent.symbol, ...positions.map((p) => p.symbol)])) {
    if (!s) { instruments[s] = PAPER_LEDGER_INSTRUMENT; continue; }
    const px = (s === intent.symbol ? quoteMid ?? intent.entryPrice ?? null : null)
      ?? positions.find((p) => p.symbol === s)?.entryPrice ?? null;
    instruments[s] = paperInstrumentModel(s, await resolvePaperContract(intent.userId, s), px);
  }

  return {
    account,
    instruments,
    quote: null,
    positions,
    inFlight,
    broker: acct
      ? { status: "CONNECTED", lastSeenAt: now, detail: "internal paper simulator" }
      : { status: "DISCONNECTED", lastSeenAt: null, detail: "no active paper account" },
    ...(atiOwnedPaperBook ? { atiOwnedPaperBook } : {}), paperEquityBases,
    daily: {
      realizedPnl: realized, floatingPnl: risk ? risk.floating : null,
      ...(todayBooked != null && realized != null ? { bookedRealizedPnl: todayBooked } : {}),
      ...(floatingLower ? { bookedFloatingPnl: risk!.bookedFloating } : {}),
      ...(floatingLower && risk!.openValuedAtStop.length ? { openValuedAtStop: risk!.openValuedAtStop } : {}),
    },
    activity,
  };
}

export function classifyBrokerHeartbeat(
  conn: { status: string; lastHeartbeat: Date | null } | null,
  now: Date,
): RiskContext["broker"] {
  if (!conn) return { status: "DISCONNECTED", lastSeenAt: null, detail: "no MT5 connection" };
  if (conn.status === "revoked" || conn.status === "disconnected") {
    return { status: "DISCONNECTED", lastSeenAt: conn.lastHeartbeat, detail: `bridge ${conn.status}` };
  }
  if (!conn.lastHeartbeat) return { status: "DISCONNECTED", lastSeenAt: null, detail: "bridge has never sent a heartbeat" };
  const age = now.getTime() - conn.lastHeartbeat.getTime();
  const secs = Math.round(age / 1000);
  const band = classifyHeartbeatAgeMs(age);
  if (band === "unknown") {
    return { status: "DISCONNECTED", lastSeenAt: conn.lastHeartbeat, detail: "heartbeat time is invalid (in the future)" };
  }
  const status: BrokerStatus = band === "fresh" ? "CONNECTED" : band === "degraded" ? "DEGRADED" : "DISCONNECTED";
  return { status, lastSeenAt: conn.lastHeartbeat, detail: `last heartbeat ${secs}s ago`,
    closeAllowedUntil: heartbeatAllowsRiskReducingClose(conn.status, age)
      ? new Date(conn.lastHeartbeat.getTime() + MT5_CLOSE_HEARTBEAT_ALLOWANCE_MS) : null };
}

async function loadBrokerFacts(intent: TradeIntent, opts: EnforceOptions, now: Date, quote: RiskQuote | null): Promise<Omit<RiskContext, "limits" | "now">> {
  const userId = intent.userId;
  const conn = opts.connectionId != null
    ? await getConnection(opts.connectionId)
    : await getUserActiveConnection(userId);
  const currency = (conn?.accountCurrency ?? "").trim().toUpperCase();

  let account: RiskAccount | null = null;
  let accountSnapshot: AccountSnapshotFacts | null = null;
  let allocation: RiskContext["allocation"] = null;
  if (opts.virtualAccountId != null) {
    const [v] = await db.select().from(virtualTradingAccountsTable).where(and(
      eq(virtualTradingAccountsTable.id, opts.virtualAccountId),
      eq(virtualTradingAccountsTable.userId, userId))).limit(1);
    if (v) {
      const eq0 = v.virtualBalance + v.virtualPnl;
      account = { equity: eq0, freeMargin: eq0 - v.virtualMarginUsed, leverage: conn?.leverage ?? null,
        currency: currency || "USD", source: `virtual_account:${v.id}` };
      // A closed attribution whose P/L could not be sized leaves the true
      // allocation unknown, so new risk waits for it.
      const pending = await db.select({ id: sharedTradeAttributionTable.id }).from(sharedTradeAttributionTable).where(and(
        eq(sharedTradeAttributionTable.userId, userId),
        eq(sharedTradeAttributionTable.virtualAccountId, v.id),
        eq(sharedTradeAttributionTable.status, "closed"),
        isNull(sharedTradeAttributionTable.realizedAppliedAt))).limit(1);
      allocation = {
        status: v.status, blown: isAllocationBlown({ virtualBalance: v.virtualBalance, virtualPnl: v.virtualPnl }),
        pendingSizing: pending.length > 0, source: `virtual_account:${v.id}`,
      };
    }
  } else if (conn && conn.userId === userId) {
    // The Broker Hub owns account snapshots. It only reads a connection the
    // trader owns, so another account's equity can never size this order.
    const snap = await brokerReadAdapter({ venue: "MT5", userId, connectionId: conn.id }).readAccount();
    accountSnapshot = {
      status: snap?.snapshotStatus ?? "MISSING",
      observedAt: snap?.observedAt ? new Date(snap.observedAt) : null,
      source: `broker_hub:mt5:${conn.id}`,
    };
    if (snap && snap.snapshotStatus !== "MISSING" && snap.equity != null) {
      account = { equity: snap.equity, freeMargin: snap.freeMargin, leverage: snap.leverage,
        currency: (snap.currency ?? "").trim().toUpperCase(),
        source: `broker_hub:mt5:${conn.id}:${snap.snapshotStatus.toLowerCase()}` };
    }
  }

  // Open positions: LIVE reads the live pipeline's own ledger
  // (arx_live_positions); DEMO reads the EA-synced live_positions.
  type OpenRow = { id: number; symbol: string; side: string; lots: number; entryPrice: number; stopLoss: number | null; floating: number | null; at: Date };
  // RISK_COUNT_BASIS (UNCLOSED) is the conservative basis (owner decision 6):
  // an operator-reconciled LIVE row that was never closed may still stand at
  // the broker, so it keeps counting. The intent's venue is authoritative
  // here, so no account-mode filter applies.
  const posRows: OpenRow[] = (await readOpenPositions({ userId, venue: intent.venue === "LIVE" ? "LIVE" : "DEMO", basis: RISK_COUNT_BASIS }))
    .map((p) => ({ id: p.id, symbol: p.symbol, side: p.side, lots: p.lots, entryPrice: p.entryPrice,
      stopLoss: p.stopLoss, floating: p.floatingPnl, at: p.openedAt ?? p.recordedAt }));
  const sided = posRows.filter((p): p is OpenRow & { side: "BUY" | "SELL" } => p.side === "BUY" || p.side === "SELL");
  const positions: RiskPosition[] = sided.map((p) => ({
    symbol: p.symbol, side: p.side, lots: p.lots, entryPrice: p.entryPrice, stopLoss: p.stopLoss,
  }));
  const floating = posRows.reduce((s, p) => s + (p.floating ?? 0), 0);

  const inFlight: RiskInFlight[] = [];
  const windowStart = new Date(now.getTime() - 60 * 60_000);
  for (const p of sided) {
    if (p.at >= windowStart) {
      inFlight.push({ ref: `position:${p.id}`, symbol: p.symbol, side: p.side, lots: p.lots, at: p.at, kind: "filled" });
    }
  }
  if (intent.venue === "LIVE") {
    const cmds = await db.select().from(arxLiveCommandsTable).where(and(
      eq(arxLiveCommandsTable.userId, userId),
      inArray(arxLiveCommandsTable.commandType, ["PLACE_LIVE_MARKET_ORDER", "PLACE_LIVE_PENDING_ORDER"]),
      notInArray(arxLiveCommandsTable.status, LIVE_TERMINAL)));
    for (const c of cmds) {
      if (c.side !== "BUY" && c.side !== "SELL") continue;
      if (!isLiveQueueRow(c.status, c.createdAt, now)) continue;
      inFlight.push({ ref: `live_command:${c.commandId}`, symbol: c.symbol, side: c.side, lots: c.requestedVolume, at: c.createdAt, kind: "pending" });
    }
    inFlight.push(...restingLivePendingInFlight(
      await listMyLivePendingOrders(userId, now.getTime()), new Set(inFlight.map((f) => f.ref)), now));
  } else {
    const cmds = await db.select().from(mt5DemoCommandsTable).where(and(
      eq(mt5DemoCommandsTable.userId, userId),
      inArray(mt5DemoCommandsTable.commandType, ["PLACE_MARKET_ORDER", "PLACE_PENDING_ORDER"]),
      inArray(mt5DemoCommandsTable.status, DEMO_IN_FLIGHT)));
    for (const c of cmds) {
      const p = (c.payload ?? {}) as Record<string, unknown>;
      const side = String(p["side"] ?? "").toUpperCase();
      const lots = Number(p["lotSize"]);
      if ((side !== "BUY" && side !== "SELL") || !Number.isFinite(lots)) continue;
      if (!isLiveQueueRow(c.status, c.createdAt, now)) continue;
      // A resting order past its own expiration, or one the placing bridge's
      // pending sweeps show was cancelled in the terminal, is no longer exposure.
      if (c.status === "PLACED_DEMO" && (demoPendingExpired(p, now.getTime())
        || pendingOrderGoneAtBroker(c.bridgeConnectionId, c.brokerTicket, now.getTime()))) continue;
      inFlight.push({ ref: `demo_command:${c.commandId}`, symbol: String(p["symbol"] ?? ""), side, lots, at: c.createdAt, kind: "pending" });
    }
  }
  inFlight.push(...await loadActionInFlight(userId, intent.venue, now));

  // Realized today: LIVE uses the live ledger's closing P/L (the same bucket
  // the dispatch daily-loss gate reads); DEMO uses the trades journal plus the
  // trader's own governed demo closes, which never reach that journal.
  const demoCloses = intent.venue === "DEMO" ? await loadDemoCloses(userId, currency, new Date(0)) : [];
  const demoSince = (since: Date) => demoCloses.filter((c) => c.closedAt >= since);
  // A close with no known result leaves the total unknown, never smaller.
  const demoPnl = (since: Date): number | null => {
    const rows = demoSince(since);
    return rows.some((c) => c.pnl == null) ? null : rows.reduce((s, c) => s + c.pnl!, 0);
  };
  const [r] = intent.venue === "LIVE"
    ? await livePositionLedger.select(
      { s: sql<number>`coalesce(sum(${livePositionColumns.floatingPl}), 0)::float8` },
      {
        where: and(
          eq(livePositionColumns.userId, userId),
          gte(livePositionColumns.closedAt, startOfTodayUtc(now)),
        ),
      },
    )
    : await db.select({ s: sql<number>`coalesce(sum(${tradesTable.pnl}), 0)::float8` })
        .from(tradesTable).where(and(eq(tradesTable.userId, userId), gte(tradesTable.closedAt, startOfTodayUtc(now))));

  // Trading activity for rule 13, from the same ledgers as realized P/L. The
  // losing streak, the cooldown and the last-hour checks read the newest
  // ACTIVITY_CLOSES closes' signs. Today's trade count and the week's P/L
  // cover every close in their window, from an unbounded COUNT and SUM over
  // the same ledger, so an account that closed more than ACTIVITY_CLOSES
  // trades in a week or a day never drops its older closes. The week's P/L
  // counted is the lower of the whole week's and the newest closes' within
  // the week (they differ only when more than ACTIVITY_CLOSES closed in the
  // week), so the weekly cap never counts less loss than they show; both are
  // carried so the refusal can name them.
  let activity: TradingActivity | null = null;
  try {
    const day = startOfTodayUtc(now);
    const weekStart = new Date(now.getTime() - 7 * 86_400_000);
    const closes = intent.venue === "LIVE"
      ? (await livePositionLedger.select(
        { closedAt: livePositionColumns.closedAt, pnl: livePositionColumns.floatingPl },
        {
          where: and(eq(livePositionColumns.userId, userId), sql`${livePositionColumns.closedAt} is not null`),
          orderBy: [desc(livePositionColumns.closedAt)],
          limit: ACTIVITY_CLOSES,
        },
      ))
      : (await db.select({ closedAt: tradesTable.closedAt, pnl: tradesTable.pnl })
          .from(tradesTable).where(and(eq(tradesTable.userId, userId), sql`${tradesTable.closedAt} is not null`))
          .orderBy(desc(tradesTable.closedAt)).limit(ACTIVITY_CLOSES))
        .map((c) => ({ closedAt: c.closedAt, pnl: Number(c.pnl ?? 0) }))
        // One entry per closed position, signed by the whole position's result.
        .concat(demoCloses.filter((c) => !c.partial && c.tradePnl != null).map((c) => ({ closedAt: c.closedAt, pnl: c.tradePnl! })))
        .sort((a, b) => b.closedAt!.getTime() - a.closedAt!.getTime()).slice(0, ACTIVITY_CLOSES);
    if (demoPnl(weekStart) == null) throw new Error("a demo close this week has no known result");
    const openedToday = sided.filter((p) => p.at >= day).length;
    const summary = summarizeActivity(closes.map((c) => ({ closedAt: c.closedAt!, pnl: Number(c.pnl ?? 0) })),
      openedToday, now, intent.venue === "LIVE" ? "arx_live_positions" : demoCloses.length > 0 ? "trades+live_positions" : "trades");
    const closedSince = async (since: Date): Promise<{ pnl: number; n: number }> => {
      const [row] = intent.venue === "LIVE"
        ? await livePositionLedger.select(
          { pnl: sql<number>`coalesce(sum(${livePositionColumns.floatingPl}), 0)::float8`, n: sql<number>`count(*)::int` },
          { where: and(eq(livePositionColumns.userId, userId), gte(livePositionColumns.closedAt, since)) },
        )
        : await db.select({ pnl: sql<number>`coalesce(sum(${tradesTable.pnl}), 0)::float8`, n: sql<number>`count(*)::int` })
            .from(tradesTable).where(and(eq(tradesTable.userId, userId), gte(tradesTable.closedAt, since)));
      const pnl = Number(row?.pnl ?? 0) + (demoPnl(since) ?? 0);
      const n = Number(row?.n ?? 0) + demoSince(since).filter((c) => !c.partial).length;
      if (!Number.isFinite(pnl) || !Number.isFinite(n)) throw new Error("closed-trade totals are not numbers");
      return { pnl, n };
    };
    const week = await closedSince(weekStart);
    const today = await closedSince(day);
    const weekAll = Number(week.pnl.toFixed(2));
    const newestInWeek = closes.filter((c) => c.closedAt!.getTime() >= weekStart.getTime());
    const newestLower = summary.weekRealizedPnl < weekAll - 0.005 && newestInWeek.length > 0;
    activity = {
      ...summary,
      tradesToday: Math.max(summary.tradesToday, openedToday + today.n),
      weekRealizedPnl: newestLower ? summary.weekRealizedPnl : weekAll,
      ...(newestLower ? {
        allWeekRealizedPnl: weekAll,
        weekNewestCloses: {
          counted: newestInWeek.length,
          since: new Date(Math.min(...newestInWeek.map((c) => c.closedAt!.getTime()))),
          ofTotal: Math.max(week.n, newestInWeek.length),
        },
      } : {}),
    };
  } catch { activity = null; }

  // Instrument model per symbol: broker spec first, else the strict FX lot;
  // the quote→account rate needs the account currency.
  const symbols = [...new Set([intent.symbol, ...positions.map((p) => p.symbol)])];
  const specs = await db.select().from(arxSymbolSpecsTable).where(and(
    eq(arxSymbolSpecsTable.userId, userId), inArray(arxSymbolSpecsTable.symbol, symbols)));
  const instruments: Record<string, InstrumentModel> = {};
  for (const s of symbols) {
    const spec = specs.find((x) => x.symbol === s);
    const cs = decideContractSize({ symbol: s, brokerContractSize: spec?.contractSize ?? null, brokerProfitCurrency: spec?.profitCurrency ?? null });
    const px = s === intent.symbol && quote
      ? (quote.bid != null && quote.ask != null ? (quote.bid + quote.ask) / 2 : quote.bid ?? quote.ask ?? 0)
      : positions.find((p) => p.symbol === s)?.entryPrice ?? 0;
    const fx = currency
      ? resolveQuoteToAccountFx({ symbol: s, profitCurrency: cs.profitCurrency, accountCurrency: currency, closePrice: px })
      : { factor: null };
    instruments[s] = {
      contractSize: cs.contractSize, quoteToAccountFx: fx.factor,
      volumeStep: spec?.volumeStep ?? null, minVolume: spec?.minVolume ?? null, maxVolume: spec?.maxVolume ?? null,
      source: cs.source ?? (cs.reason ?? "unknown"),
    };
  }

  const demoToday = demoPnl(startOfTodayUtc(now));
  return {
    account,
    accountSnapshot,
    instruments,
    quote,
    positions,
    inFlight,
    broker: classifyBrokerHeartbeat(conn ? { status: conn.status, lastHeartbeat: conn.lastHeartbeat } : null, now),
    daily: { realizedPnl: demoToday == null ? null : Number(r?.s ?? 0) + demoToday, floatingPnl: posRows.length ? floating : 0 },
    activity,
    allocation,
  };
}

/**
 * The execution price the Risk Governor reasons about.
 *
 * ONE source (owner decision 2026-11-04, audit H4): the market data router,
 * the same bridge-bound feed the chart, the decision engine and the paper
 * venue read, so the price a rule sizes or refuses on is the price the venue
 * fills on. The per-user `arx_symbol_specs` bid/ask snapshot (never
 * time-stamped by the EA) and the assistant provider are no longer execution
 * price sources. A mock or absent quote reads as no quote, which the
 * rules treat as a block.
 */
export const EXECUTION_PRICE_SOURCE = "market_data_router" as const;

/** The scanner's mock-provider test: a simulator is never an execution price. */
export function isMockQuoteProvider(provider: string | null): boolean {
  return provider != null && (provider === "mock" || provider.endsWith(":mock"));
}

function toRiskQuote(q: { bid?: number; ask?: number; last?: number; timestamp: string }, source: string): RiskQuote | null {
  const bid = typeof q.bid === "number" && Number.isFinite(q.bid) ? q.bid : (typeof q.last === "number" ? q.last : null);
  const ask = typeof q.ask === "number" && Number.isFinite(q.ask) ? q.ask : (typeof q.last === "number" ? q.last : null);
  if (bid == null && ask == null) return null;
  const at = new Date(q.timestamp);
  return { bid, ask, at: Number.isFinite(at.getTime()) ? at : null, source };
}

export async function loadQuote(userId: number, symbol: string): Promise<RiskQuote | null> {
  try {
    // The trader's own bridge partition of the router's MT5 store first: a
    // broker-venue order is priced on the terminal that will fill it. Same
    // store the chart reads for that bridge; never another user's partition.
    let conn: Awaited<ReturnType<typeof getUserActiveConnection>> = null;
    try { conn = await getUserActiveConnection(userId); } catch { conn = null; }
    if (conn) {
      const own = readMt5Quote(symbol, { bridgeConnectionId: conn.id });
      if (own?.quote) return toRiskQuote(own.quote, `${EXECUTION_PRICE_SOURCE}:mt5_broker:bridge:${conn.id}`);
    }
    // Otherwise the router's serving quote (the chart's and the paper venue's price).
    const r = await routeQuote(symbol);
    if (!r.ok || !r.quote || isMockQuoteProvider(r.primaryProvider)) return null;
    return toRiskQuote(r.quote, `${EXECUTION_PRICE_SOURCE}:${r.primaryProvider ?? "unknown"}`);
  } catch {
    return null;
  }
}

async function loadEquityPeak(intent: TradeIntent, account: RiskAccount): Promise<RiskContext["equityPeak"]> {
  const [row] = await db.select().from(userEquityPeaksTable).where(and(
    eq(userEquityPeaksTable.userId, intent.userId),
    eq(userEquityPeaksTable.venue, intent.venue),
    eq(userEquityPeaksTable.accountKey, account.source),
  )).limit(1);
  return row ? { peakEquity: row.peakEquity, since: row.firstSeenAt, source: `user_equity_peaks:${row.id}` } : null;
}

/** Raise the account's recorded equity high-water mark; it never falls. */
// The high-water mark keeps recording the account's booked equity: a paper
// account whose caps are checked against a lower risk-count equity
// (bookedEquity set) still raises its mark from the booked figure (the
// stored paper_accounts.equity). On PAPER the drawdown rule measures the
// booked equity with open positions at the current price against it, and the
// equity at the paper risk model against that model's own peak
// (PaperEquityBases), so no figure on one basis is compared with a peak on
// the other.
async function recordEquityPeak(intent: TradeIntent, account: RiskAccount | null): Promise<void> {
  const equity = account?.bookedEquity ?? account?.equity ?? null;
  if (!account || equity == null || !Number.isFinite(equity) || equity <= 0) return;
  await db.insert(userEquityPeaksTable).values({
    userId: intent.userId, venue: intent.venue, accountKey: account.source, peakEquity: equity,
  }).onConflictDoUpdate({
    target: [userEquityPeaksTable.userId, userEquityPeaksTable.venue, userEquityPeaksTable.accountKey],
    set: {
      peakAt: sql`CASE WHEN excluded.peak_equity > ${userEquityPeaksTable.peakEquity} THEN now() ELSE ${userEquityPeaksTable.peakAt} END`,
      peakEquity: sql`GREATEST(${userEquityPeaksTable.peakEquity}, excluded.peak_equity)`,
      updatedAt: sql`now()`,
    },
  });
}

function contextFailure(intent: TradeIntent, now: Date, message: string): RiskDecision {
  const reason = `Risk context could not be loaded (${message}). Trade blocked for safety.`;
  const rules = RISK_RULE_IDS.map((rule) => ({ rule, outcome: "BLOCK" as const, reason }));
  return { decision: "BLOCK", blockedBy: [...RISK_RULE_IDS], primaryReason: reason, rules, evaluatedAt: now.toISOString() };
}

export async function buildRiskContext(intent: TradeIntent, opts: EnforceOptions = {}): Promise<RiskContext> {
  const f = opts.facts ?? {};
  const now = f.now ?? new Date();
  const limits = await loadEffectiveLimits(intent.userId);
  const quote = f.quote !== undefined
    ? f.quote
    : intent.action === "OPEN" ? await loadQuote(intent.userId, intent.symbol) : null;
  const loaded = intent.venue === "PAPER"
    ? await loadPaperFacts(intent, opts, now, quote)
    : await loadBrokerFacts(intent, opts, now, quote);
  const account = f.account !== undefined ? f.account : loaded.account;
  const equityPeak = f.equityPeak !== undefined
    ? f.equityPeak
    : limits.maxDrawdownPercent != null && account ? await loadEquityPeak(intent, account) : null;
  const halt = f.halt !== undefined ? f.halt
    : await loadTradingHalt({ userId: intent.userId, venue: intent.venue, virtualAccountId: opts.virtualAccountId ?? null });
  // Always load operator controls, even when a caller supplies other facts.
  // This makes the actual DEMO consumer / LIVE dispatch enforce decision 2.
  const controls = await loadBrokerControlHalt(intent.venue);
  const combinedHalt = controls.engaged ? {
    engaged: true, sources: [...(halt?.sources ?? []), ...controls.sources],
    reason: halt?.engaged ? halt.reason : controls.reason,
  } : halt;
  return {
    now,
    ...(loaded.atiOwnedPaperBook && Object.keys(f).every((key) => key === "quote") ? { atiOwnedPaperBook: true } : {}),
    limits,
    equityPeak,
    account,
    accountSnapshot: f.accountSnapshot !== undefined ? f.accountSnapshot
      : f.account !== undefined ? null : loaded.accountSnapshot ?? null,
    instruments: { ...loaded.instruments, ...(f.instruments ?? {}) },
    quote,
    positions: f.positions ?? loaded.positions,
    inFlight: [...(f.inFlight ?? loaded.inFlight), ...(f.extraInFlight ?? [])],
    broker: f.broker ?? loaded.broker,
    daily: f.daily ?? loaded.daily,
    halt: combinedHalt,
    activity: f.activity !== undefined ? f.activity : loaded.activity ?? null,
    market: f.market ?? null,
    venueRules: f.venueRules ?? null,
    allocation: f.allocation !== undefined ? f.allocation : loaded.allocation ?? null,
    // The loaded paper account's bases belong to the loaded account only.
    paperEquityBases: f.paperEquityBases !== undefined ? f.paperEquityBases
      : f.account !== undefined ? null : loaded.paperEquityBases ?? null,
  };
}

export async function enforcePreTradeRisk(intent: TradeIntent, opts: EnforceOptions = {}): Promise<EnforceResult> {
  const now = opts.facts?.now ?? new Date();
  let decision: RiskDecision;
  let limits: EffectiveLimits | null = null;
  let ctx: RiskContext | null = null;
  try {
    ctx = await buildRiskContext(intent, opts);
    limits = ctx.limits;
    decision = evaluatePreTradeRisk(intent, ctx);
    // AI-entry hold (default ON, see safety/entryPolicy.ts). Raised as a
    // trading_halt so no trader override can clear it; protective actions
    // never reach it.
    const holdReason = aiEntryPolicyReason(intent, { generatedEntry: opts.generatedEntry })
      // Paper entries also need an executable Safety Core mode/state (PR #102);
      // the final booking rechecks it inside its transaction (paperVenue.ts).
      ?? (intent.venue === "PAPER" && intent.action === "OPEN"
        ? paperEntryPolicyReason(await readPaperEntryPosture()) : null);
    if (holdReason) decision = {
      ...decision, decision: "BLOCK",
      blockedBy: [...new Set([TRADING_HALT, ...decision.blockedBy])],
      primaryReason: holdReason,
    };
  } catch (e) {
    decision = contextFailure(intent, now, (e as Error).message.slice(0, 160));
  }

  let override: EnforceResult["override"] = null;
  if (overrideApplies(intent, decision, limits, opts.override)) {
    override = { reason: opts.override!.reason.trim(), rule: "trading_discipline" };
  }

  let auditEventId: number | null = null;
  if (!opts.preview) {
    const blocked = decision.decision === "BLOCK" && !override;
    try {
      const [row] = await logRiskEvent({
        userId: intent.userId,
        eventType: override ? "override" : blocked ? "blocked_trade" : "risk_check",
        severity: override ? "warning" : blocked ? "critical" : "info",
        decision: override ? "warning" : blocked ? "block" : "pass",
        reason: override
          ? `Trader override of their own trading rules: ${override.reason} (${decision.primaryReason ?? "discipline block"})`
          : blocked ? decision.primaryReason ?? "Blocked by Risk Governor." : `Pre-trade risk passed (${intent.venue} ${intent.action} ${intent.symbol}).`,
        details: {
          ...(opts.auditContext ?? {}),
          ...(intent.venue === "PAPER" && intent.action === "OPEN" ? { atiPortfolioBook:
            ctx?.atiOwnedPaperBook && opts.paperAccountId != null && ctx.account?.source === `paper_account:${opts.paperAccountId}` ? {
              version: "paper-governor-book-v1", ownerId: intent.userId, accountId: opts.paperAccountId,
              decisionAt: decision.evaluatedAt, positions: ctx.positions, instruments: ctx.instruments,
              pendingCount: ctx.inFlight.filter((order) => order.kind === "pending").length,
            } : null } : {}),
          source: "pre_trade_risk_governor",
          intent,
          override,
          blockedBy: decision.blockedBy,
          halt: decision.halt ?? null,
          rules: decision.rules,
          limits,
          facts: ctx ? {
            account: ctx.account,
            equityPeak: ctx.equityPeak
              ? { ...ctx.equityPeak, since: ctx.equityPeak.since?.toISOString() ?? null }
              : null,
            paperEquityBases: ctx.paperEquityBases
              ? { ...ctx.paperEquityBases, modelPeakAt: ctx.paperEquityBases.modelPeakAt?.toISOString() ?? null,
                storedAt: ctx.paperEquityBases.storedAt?.toISOString() ?? null }
              : null,
            accountSnapshot: ctx.accountSnapshot
              ? { ...ctx.accountSnapshot, observedAt: ctx.accountSnapshot.observedAt?.toISOString() ?? null }
              : null,
            quote: ctx.quote ? { ...ctx.quote, at: ctx.quote.at?.toISOString() ?? null } : null,
            broker: { ...ctx.broker, lastSeenAt: ctx.broker.lastSeenAt?.toISOString() ?? null },
            openPositions: ctx.positions.length,
            inFlight: ctx.inFlight.length,
            daily: ctx.daily,
            activity: ctx.activity
              ? { ...ctx.activity, lastClosedAt: ctx.activity.lastClosedAt?.toISOString() ?? null }
              : ctx.activity ?? null,
          } : null,
        },
      });
      auditEventId = row?.id ?? null;
    } catch {
      auditEventId = null;
    }
    // No audit row, no trade: an ALLOW that cannot be recorded is refused.
    if (auditEventId == null && (decision.decision === "ALLOW" || override)) {
      override = null;
      decision = {
        ...decision,
        decision: "BLOCK",
        primaryReason: "The risk decision could not be written to the audit trail. Trade blocked for safety.",
      };
    }
  }

  if (!opts.preview && ctx) {
    // Best effort: a missed update only leaves the previous (lower) peak.
    try { await recordEquityPeak(intent, ctx.account); } catch { /* non-fatal */ }
  }

  return { ...decision, allowed: decision.decision === "ALLOW" || !!override, auditEventId, limits, override };
}
