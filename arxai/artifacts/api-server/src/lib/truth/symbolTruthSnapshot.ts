// Task #512 — One Truth, One Brain (the brain).
//
// Builds ONE per-symbol Truth Snapshot by COMPOSING the existing canonical
// resolvers — it never re-derives freshness, news, price, or a verdict on its
// own. Every scanner/chart/Eleanor surface renders from this single object, so two
// widgets on the same page can never disagree about the same symbol.
//
// SOURCES (composed, never duplicated):
//   1. getChartCandles        → data state + price + data timestamps (chart feed)
//   2. buildMarketImpactRadar → news provider + events + high-impact window
//   3. buildEleanorMarketEdgeForUser → scanner verdict + actionable level geometry
//   4. evaluateScalpForSymbol → scalp + flame component verdicts
//   5. computeTimingRead      → timing component verdict (persistSnapshot:false)
//
// HONESTY / SAFETY (read-side only — nothing here gates, slows, or places a
// trade; it touches no execution path, gate, bridge, attribution, or permission):
//   - Each SOURCE is composed via Promise.allSettled — a failing/blind source
//     becomes an absent component (present:false), NEVER a fabricated value and
//     NEVER a 500. Unknown stays unknown.
//   - Freshness is exposed as the underlying DATA timestamps (lastCandleAt /
//     lastTickAt); we never stamp read-time as data-time. The snapshot's own
//     `generatedAt` is the (cache-able) build time, kept separate.
//   - All user-facing strings are clean English built here; raw enum/rule
//     tokens are humanized and never leak to a surface.
//   - The verdict + stale-level guard are delegated to the PURE domain composer
//     so the logic is deterministic and unit-tested in isolation.

import {
  composeVerdict,
  type ComposedLevels,
  type ComposeVerdictInput,
  type TruthAlignment,
  type TruthBestAction,
  type TruthBias,
  type TruthComponentInput,
  type TruthDataState,
  type TruthInvalidation,
  type TruthStage,
  type TruthReadEvidence,
  classifyTruthEvidence,
  expireTruthEvidence,
  SYNTHETIC_EVENT_RISK_LABEL,
  type TruthEvidence,
} from "@workspace/domain/truth";
import type { EleanorMarketEdgeSignal } from "@workspace/domain/signal-intelligence";
import { evaluateMarketDataSufficiency } from "@workspace/domain/market";
import type { MarketTimingRead } from "@workspace/domain/timing-brain";
import { COMPONENT_BUILD_TTL_MS, evidenceMatches, isCurrentBuild } from "./marketReadEvidence.js";
import { createShortTtlCache } from "../perf/shortTtlCache.js";
import {
  getChartCandles,
  type ChartFeedStatus,
} from "../data/chart/chartDataService.js";
import type { NormalizedChartCandle } from "../data/chart/candleNormalization.js";
import {
  isChartTimeframe,
  barCloseMs,
  type ChartTimeframe,
} from "../data/chart/timeframes.js";
import { buildMarketImpactRadar } from "../news/marketImpactRadar.js";
import { classifySymbol } from "../data/marketDataRouter.js";
import { buildEleanorMarketEdgeForUser } from "../signalIntelligence/signalIntelligenceService.js";
import { evaluateScalpForSymbol } from "../scalp/scalpService.js";
import type { ScalpResult } from "../scalp/scalpTypes.js";
import { computeTimingRead } from "../../brain/timing/marketTimingBrainService.js";
import { getUserActiveConnection } from "../brokerHub/connections.js";
import { feedScopeForUser, runWithFeedScope } from "../data/feedScope.js";

// ── Public snapshot shape ────────────────────────────────────────────────────

export interface TruthComponent {
  present: boolean;
  alignment: TruthAlignment;
  /** Clean-English one-liner, rendered verbatim by every surface. */
  label: string;
  /** ISO data-time of this component's read, or null. */
  asOf: string | null;
  /** Build time is separate from the confirmed bar observation above. */
  generatedAt?: string | null;
  /**
   * The component's own minimum-evidence rule failed: its direction is a lean,
   * not an edge. Set only by components that have such a rule (the market-edge
   * scanner read); fail-closed when the evidence ledger is missing.
   */
  belowEvidenceFloor?: boolean;
}

export interface TruthNewsEvent {
  id: string;
  title: string;
  /** Affected currency code (e.g. "USD") — passed through from the radar. */
  currency: string;
  /** Raw severity (for marker colour / toast decision; never rendered raw). */
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "LOW";
  /** Clean-English severity (e.g. "High impact"). */
  severityLabel: string;
  /** Event lifecycle state (drives the toast decision; never rendered raw). */
  state: "UPCOMING" | "IMMINENT" | "LIVE" | "RECENT";
  /** Fixed event time (ISO) — surfaces compute any countdown from this. */
  eventTimeIso: string;
  affectsSymbol: boolean;
}

export interface TruthNews {
  providerConnected: boolean;
  events: TruthNewsEvent[];
  /** Clean-English risk summary. */
  riskLabel: string;
  highImpactWindowActive: boolean;
  /**
   * Scheduled event risk could not be checked: the radar read failed, or a
   * configured calendar is not connected (distinct from "not configured").
   * Drives the CALENDAR_UNCHECKED evidence reason.
   */
  riskUnchecked: boolean;
  /** Single clean-English disclaimer when no calendar provider is connected. */
  disclaimer: string | null;
  /**
   * ISO time the connected calendar was last fetched from its provider, or
   * null. Lets the news claim be verified (recent fetch) or stale (old one).
   */
  fetchedAt?: string | null;
  /**
   * Present (true) only for a synthetic market: scheduled economic events do
   * not apply and the calendar is not consulted, so riskLabel is the shared
   * SYNTHETIC_EVENT_RISK_LABEL, riskUnchecked is false, no events or
   * disclaimer are carried, and the evidence reason is SYNTHETIC_NO_EVENT_MAPPING.
   */
  synthetic?: true;
}

export interface TruthData {
  state: TruthDataState;
  /** Raw provider id — for logic/admin only, never rendered raw. */
  source: string | null;
  /** Original chart identity; provider name alone cannot bind account/environment. */
  sourceIdentity?: string | null;
  /** Clean-English provider label for display. */
  sourceLabel: string | null;
  /**
   * The newest observed price, or null: the producer's latest tick when the
   * feed binds its price to lastTickAt (provably no older than the newest bar's
   * close), otherwise the newest chart close (may be a provider forming bar).
   */
  price: number | null;
  /**
   * The time this exact price was observed: the tick's own time, or a closed
   * bar's close time. null for a forming close, which carries no clock.
   */
  priceObservedAt?: string | null;
  priceBasis?: "producer_tick" | "forming_candle_close" | "closed_candle_close" | null;
  /**
   * DATA timestamp of the newest CLOSED candle (its close time, never later
   * than now), or null. Never a forming bar's scheduled future close.
   */
  lastCandleAt: string | null;
  /** DATA timestamp of the newest tick, or null. */
  lastTickAt: string | null;
  /**
   * The feed is not live because the market is in its scheduled close (the
   * chart feed's own notLiveReason). Lets every banner say "market closed"
   * instead of "feed stale" for the same bars. null otherwise.
   */
  notLiveReason?: "market_closed" | null;
  /**
   * What lastTickAt is: the producer's own tick time, or the time this server
   * received the tick (identified, never verified current). null when none.
   */
  lastTickBasis?: "producer_tick" | "server_receive" | null;
  /**
   * Whose feed the block rests on: this trader's own bridge, another bridge's
   * MT5 series served platform-wide, or a non-MT5 provider (Truth audit T2).
   */
  feedScope?: "own_bridge" | "platform_shared" | "provider" | null;
  /** Two bridges were pushing this series when it was read. */
  contention?: boolean;
  /** Measured broker-clock offset (ms) behind the serving bridge's UTC stamps; null = unknown. */
  brokerClockOffsetMs?: number | null;
}

export interface TruthVerdict {
  stage: TruthStage;
  bias: TruthBias;
  /** "LEAN" when the bias rests only on voters below their evidence rule. */
  biasQualifier?: "LEAN" | null;
  headline: string;
  evidenceFor: string[];
  evidenceAgainst: string[];
  bestAction: TruthBestAction;
  bestActionText: string;
  invalidation: TruthInvalidation | null;
}

export interface SymbolTruthSnapshot {
  symbol: string;
  displaySymbol: string;
  timeframe: ChartTimeframe;
  /** Snapshot build time (read-time). NOT a data timestamp. */
  generatedAt: string;
  /** Earliest component/bar deadline, separate from cache lifetime. */
  validUntil?: string | null;
  data: TruthData;
  news: TruthNews;
  components: {
    scanner: TruthComponent;
    flame: TruthComponent;
    timing: TruthComponent;
    scalp: TruthComponent;
  };
  levels: ComposedLevels;
  verdict: TruthVerdict;
  /**
   * Additive per-claim evidence class (verified / estimate / stale /
   * unavailable) + reason + the data timestamp each claim rests on. Derived
   * only from the fields above; advisory labelling, never an execution gate.
   */
  evidence: TruthEvidence;
}

/** Classify a built snapshot's claims from its own fields (see evidenceClass.ts). */
export function classifySnapshotEvidence(
  s: Omit<SymbolTruthSnapshot, "evidence">,
  nowMs: number,
): TruthEvidence {
  return classifyTruthEvidence({
    nowMs,
    data: s.data,
    news: s.news,
    components: s.components,
    levels: s.levels,
    verdict: s.verdict,
  });
}

// ── Injectable SOURCEs (real by default; tests inject deterministic stubs) ────

export interface TruthSnapshotDeps {
  getChartCandlesFn: typeof getChartCandles;
  buildNewsFn: typeof buildMarketImpactRadar;
  buildScannerFn: typeof buildEleanorMarketEdgeForUser;
  evaluateScalpFn: typeof evaluateScalpForSymbol;
  computeTimingFn: typeof computeTimingRead;
  /** The reader's own active bridge connection id, or null (read-only lookup). */
  getUserBridgeFn: (userId: number) => Promise<number | null>;
  /** Wall clock for freshness, expiry and build-age checks. Injected so tests
   * can pin it to their fixture's clock instead of racing real time. */
  nowFn: () => number;
}

const REAL_DEPS: TruthSnapshotDeps = {
  getChartCandlesFn: getChartCandles,
  buildNewsFn: buildMarketImpactRadar,
  buildScannerFn: buildEleanorMarketEdgeForUser,
  evaluateScalpFn: evaluateScalpForSymbol,
  computeTimingFn: computeTimingRead,
  getUserBridgeFn: async (userId) => (await getUserActiveConnection(userId))?.id ?? null,
  nowFn: () => Date.now(),
};

const CANDLE_LIMIT = 200;
const ABSENT_COMPONENT: TruthComponent = {
  present: false,
  alignment: "UNKNOWN",
  label: "No clear read.",
  asOf: null,
};

// ── Clean-English helpers (never leak a raw enum token) ───────────────────────

/** "ENTRY_WINDOW_OPEN" → "Entry window open". Guarantees no UPPER_SNAKE leaks. */
function humanize(token: string): string {
  const lower = token.replace(/_/g, " ").toLowerCase().trim();
  if (lower.length === 0) return "";
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

function sourceLabelFor(source: string | null): string | null {
  if (!source) return null;
  const s = source.toLowerCase();
  // Source identity only — liveness is the data state's job (a stored mirror
  // or stale series is still "mt5_broker").
  if (s.startsWith("mt5_broker")) return "MT5 broker feed";
  if (s.startsWith("deriv")) return "Deriv feed";
  return "Market data feed";
}

function deriveDataState(fs: ChartFeedStatus | null): TruthDataState {
  if (!fs || !fs.source) return "UNAVAILABLE";
  const q = fs.quality;
  if (q === "unavailable" || q === "empty" || q === "invalid") {
    return "UNAVAILABLE";
  }
  if (fs.stale || q === "stale") return "STALE";
  if (fs.isLive && q === "clean") return "LIVE_CONFIRMED";
  return "SYNCING";
}

/**
 * The snapshot's price and the observation it rests on, always one pair:
 *  - the producer's latest tick when the feed binds a price to that tick
 *    (lastTickPrice, basis producer_tick): the chart feed sets it only when the
 *    tick is provably no older than the newest bar's close;
 *  - otherwise the newest bar's close: a closed bar observed at its close
 *    time, or a forming bar's close with no observation time of its own.
 * A price is never paired with a time at which it was not observed.
 */
export function truthPriceObservation(
  candles: NormalizedChartCandle[],
  feedStatus: Pick<ChartFeedStatus, "lastTickTime" | "lastTickTimeBasis" | "lastTickPrice"> | null,
  nowMs: number,
): Pick<TruthData, "price" | "priceObservedAt" | "priceBasis"> {
  const bar = [...candles].reverse().find(c => Number.isFinite(c.close));
  if (!bar) return { price: null, priceObservedAt: null, priceBasis: null };
  const tickPrice = feedStatus?.lastTickPrice;
  const tickAt = feedStatus?.lastTickTime ?? null;
  const tickMs = tickAt != null ? Date.parse(tickAt) : Number.NaN;
  if (feedStatus?.lastTickTimeBasis === "producer_tick" && typeof tickPrice === "number" && Number.isFinite(tickPrice) &&
      tickPrice > 0 && Number.isFinite(tickMs) && tickMs <= nowMs) {
    return { price: tickPrice, priceObservedAt: tickAt, priceBasis: "producer_tick" };
  }
  const closed = bar.isComplete === true && bar.isForming !== true && bar.isFinal !== false && Date.parse(bar.closeTime) <= nowMs;
  return closed
    ? { price: bar.close, priceObservedAt: bar.closeTime, priceBasis: "closed_candle_close" }
    // Provider OHLC exposes the forming close but no price-bound tick clock.
    : { price: bar.close, priceObservedAt: null, priceBasis: "forming_candle_close" };
}

function computeAtr(
  candles: NormalizedChartCandle[],
  period = 14,
): number | null {
  if (candles.length < 2) return null;
  const trs: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const c = candles[i];
    const p = candles[i - 1];
    if (!c || !p) continue;
    const tr = Math.max(
      c.high - c.low,
      Math.abs(c.high - p.close),
      Math.abs(c.low - p.close),
    );
    if (Number.isFinite(tr)) trs.push(tr);
  }
  const window = trs.slice(-period);
  if (window.length === 0) return null;
  return window.reduce((a, b) => a + b, 0) / window.length;
}

// ── Component normalizers ─────────────────────────────────────────────────────

const SIGNAL_BIAS_WORD: Record<string, string> = {
  BULLISH: "Bullish",
  BEARISH: "Bearish",
  RANGING: "Ranging",
  MIXED: "Mixed",
  UNCLEAR: "Unclear",
};

function scannerComponent(signal: EleanorMarketEdgeSignal | null): TruthComponent {
  if (!signal || !signal.hasSufficientData) return { ...ABSENT_COMPONENT };
  let alignment: TruthAlignment;
  if (signal.direction === "BUY") alignment = "BULLISH";
  else if (signal.direction === "SELL") alignment = "BEARISH";
  else if (signal.bias === "BULLISH") alignment = "BULLISH";
  else if (signal.bias === "BEARISH") alignment = "BEARISH";
  else alignment = "NEUTRAL";
  const biasWord = SIGNAL_BIAS_WORD[signal.bias] ?? humanize(signal.bias);
  const stageWord = humanize(signal.lifecycleStage);
  // A direction that failed the minimum-evidence rule is a lean, not an edge.
  // Fail closed: a missing evidence ledger is never treated as met.
  const belowEvidenceFloor = signal.evidence?.meetsMinimum !== true;
  const directional = alignment === "BULLISH" || alignment === "BEARISH";
  let lead = biasWord;
  if (belowEvidenceFloor && directional) {
    lead =
      (signal.bias === "BULLISH" && alignment === "BULLISH") ||
      (signal.bias === "BEARISH" && alignment === "BEARISH")
        ? `${biasWord} lean`
        : `${biasWord}, ${alignment === "BULLISH" ? "bullish" : "bearish"} lean`;
  }
  return {
    present: true,
    alignment,
    label: `${lead} · ${stageWord}`,
    asOf: signal.marketEvidence?.lastClosedCandleAt ?? null,
    generatedAt: signal.generatedAt,
    belowEvidenceFloor,
  };
}

function flameComponent(scalp: ScalpResult | null): TruthComponent {
  if (!scalp || scalp.flame.blind) return { ...ABSENT_COMPONENT };
  const dir = scalp.flame.readDirection;
  let alignment: TruthAlignment;
  if (dir === "BUY") alignment = "BULLISH";
  else if (dir === "SELL") alignment = "BEARISH";
  else alignment = "NEUTRAL";
  const stageWord = humanize(scalp.flame.flameStage);
  return {
    present: scalp.flame.flameStage !== "NONE",
    alignment,
    label: stageWord.length > 0 ? stageWord : "No clear momentum.",
    asOf: scalp.marketEvidence?.lastClosedCandleAt ?? null,
    generatedAt: scalp.generatedAt,
  };
}

function scalpComponent(scalp: ScalpResult | null): TruthComponent {
  if (!scalp || scalp.flame.blind || scalp.direction == null) {
    return { ...ABSENT_COMPONENT };
  }
  const alignment: TruthAlignment =
    scalp.direction === "BUY" ? "BULLISH" : "BEARISH";
  const dirWord = scalp.direction === "BUY" ? "long" : "short";
  return {
    present: true,
    alignment,
    label: `${humanize(scalp.status)} (${dirWord})`,
    asOf: scalp.marketEvidence?.lastClosedCandleAt ?? null,
    generatedAt: scalp.generatedAt,
  };
}

function timingComponent(timing: MarketTimingRead | null): TruthComponent {
  if (!timing || timing.dataQuality.label === "unavailable") {
    return { ...ABSENT_COMPONENT };
  }
  let alignment: TruthAlignment;
  if (timing.pressureBias === "BUY") alignment = "BULLISH";
  else if (timing.pressureBias === "SELL") alignment = "BEARISH";
  else alignment = "NEUTRAL";
  return {
    present: true,
    alignment,
    label: `Grade ${timing.timingGrade} · ${humanize(timing.entryPermission)}`,
    asOf: timing.marketEvidence?.lastClosedCandleAt ?? null,
    generatedAt: timing.generatedAt,
  };
}

// ── News normalizer ───────────────────────────────────────────────────────────

const SEVERITY_LABEL: Record<string, string> = {
  CRITICAL: "Critical",
  HIGH: "High impact",
  MEDIUM: "Medium impact",
  LOW: "Low impact",
};

type RadarResult = Awaited<ReturnType<typeof buildMarketImpactRadar>>;

/** Scheduled event risk applies but could not be checked: the radar read failed,
 * or a configured calendar ("none" means not configured) is not connected. */
function eventRiskUnchecked(radar: RadarResult | null): boolean {
  return radar == null || (!radar.radar.provider.connected && radar.radar.provider.name !== "none");
}

const CALENDAR_UNCHECKED_RISK_LABEL = "Event risk is unavailable — the economic calendar could not be checked.";
const CALENDAR_UNCHECKED_DISCLAIMER = "The economic calendar could not be checked, so scheduled events are not shown.";

function buildNews(radar: RadarResult | null, synthetic: boolean): TruthNews {
  if (synthetic) {
    // The calendar's state (not configured / failed / connected) says nothing
    // about a market scheduled events do not move: never describe it as a
    // missing or failed calendar, and never list world events beside it.
    return {
      providerConnected: radar?.radar.provider.connected ?? false,
      events: [],
      riskLabel: SYNTHETIC_EVENT_RISK_LABEL,
      highImpactWindowActive: false,
      riskUnchecked: false,
      disclaimer: null,
      synthetic: true,
    };
  }
  if (!radar) {
    // The radar read itself failed: whether a calendar is configured is not
    // known here, so never claim "not connected" — it could not be checked.
    return {
      providerConnected: false,
      events: [],
      riskLabel: CALENDAR_UNCHECKED_RISK_LABEL,
      highImpactWindowActive: false,
      riskUnchecked: true,
      disclaimer: CALENDAR_UNCHECKED_DISCLAIMER,
    };
  }
  const { radar: r } = radar;
  const providerConnected = r.provider.connected;
  const fetchedAt = providerConnected && typeof r.provider.fetchedAt === "string" && Number.isFinite(Date.parse(r.provider.fetchedAt))
    ? r.provider.fetchedAt : null;

  // Dedupe events by id (a single event must never show as two rows).
  const deduped = Array.from(
    new Map(r.events.map((e) => [e.id, e])).values(),
  );
  const events: TruthNewsEvent[] = deduped.map((e) => ({
    id: e.id,
    title: e.title,
    currency: e.currency,
    severity: e.severity,
    severityLabel: SEVERITY_LABEL[e.severity] ?? humanize(e.severity),
    state: e.state,
    eventTimeIso: e.eventTimeIso,
    affectsSymbol: e.affectsSymbol,
  }));

  let riskLabel: string;
  if (r.highImpactWindowActive) {
    riskLabel = "A high-impact event is in play.";
  } else if (r.topSeverity === "CRITICAL" || r.topSeverity === "HIGH") {
    riskLabel = "Elevated event risk ahead.";
  } else if (r.topSeverity === "MEDIUM") {
    riskLabel = "Moderate event risk ahead.";
  } else if (r.topSeverity === "LOW") {
    riskLabel = "Low event risk ahead.";
  } else {
    riskLabel = providerConnected
      ? "No scheduled events affect this symbol."
      : eventRiskUnchecked(radar)
        ? CALENDAR_UNCHECKED_RISK_LABEL
        : "No event calendar is connected.";
  }

  const riskUnchecked = eventRiskUnchecked(radar);
  return {
    providerConnected,
    events,
    riskLabel,
    highImpactWindowActive: r.highImpactWindowActive,
    riskUnchecked,
    fetchedAt,
    disclaimer: providerConnected
      ? null
      : riskUnchecked
        ? CALENDAR_UNCHECKED_DISCLAIMER
        : "No economic-calendar provider is connected, so no scheduled events are shown.",
  };
}

// ── Last closed candle time ───────────────────────────────────────────────────
// Clock-skew allowance for a closed bar's close time (same as selected-market
// dataAsOf). A closed bar cannot close in the future beyond it.
const LAST_CANDLE_SKEW_MS = 5_000;

/** Newest fully closed bar's close time (ISO), or null. Never a future instant. */
function lastClosedCandleAt(
  candles: Array<{ closeTime: string; isComplete: boolean; isForming?: boolean }>, nowMs: number,
): string | null {
  for (let i = candles.length - 1; i >= 0; i--) {
    const c = candles[i];
    if (!c || c.isComplete !== true || c.isForming === true) continue;
    const ms = Date.parse(c.closeTime);
    if (!Number.isFinite(ms) || ms > nowMs + LAST_CANDLE_SKEW_MS) continue;
    return new Date(ms).toISOString();
  }
  return null;
}

// ── Settled extraction helper ─────────────────────────────────────────────────

function valueOrNull<T>(r: PromiseSettledResult<T>): T | null {
  return r.status === "fulfilled" ? r.value : null;
}

// ── The composer (uncached, deps-injectable) ──────────────────────────────────

export async function buildSymbolTruthSnapshot(
  symbolRaw: string,
  timeframeRaw: string,
  userId: number,
  depsOverride: Partial<TruthSnapshotDeps> = {},
): Promise<SymbolTruthSnapshot> {
  const deps: TruthSnapshotDeps = { ...REAL_DEPS, ...depsOverride };
  const symbol = symbolRaw.trim().toUpperCase();
  const timeframe: ChartTimeframe = isChartTimeframe(timeframeRaw)
    ? timeframeRaw
    : "M15";

  // Scalp is BOTH its own component AND an input the scanner edge build needs.
  // Evaluate it ONCE here and reuse it for the scanner so a single snapshot
  // build never runs evaluateScalpForSymbol twice. It runs in parallel with the
  // other independent SOURCEs; only the scanner build waits on it.
  // The data block is THIS trader's feed (Truth audit T2): the chart read is
  // pinned to their own bridge; a platform-wide fallback is labelled as such.
  // Every component SOURCE (scanner, scalp/flame, timing) reads candles and
  // quotes under the same scope (lib/data/feedScope.ts), so the snapshot's
  // components describe the same bridge's bars as its data block.
  const scope = feedScopeForUser(userId, deps.getUserBridgeFn);
  const ownBridgeId = await scope.bridgeConnectionId();
  const [chartR, newsR, scalpR, timingR] = await runWithFeedScope(scope, () => Promise.allSettled([
    deps.getChartCandlesFn(symbol, timeframe, CANDLE_LIMIT, false, { bridgeConnectionId: ownBridgeId }),
    deps.buildNewsFn(symbol),
    deps.evaluateScalpFn(userId, { symbol, mode: "ANY" }),
    deps.computeTimingFn({ symbol, timeframe, persistSnapshot: false }),
  ]));

  const chart = valueOrNull(chartR);
  const news = valueOrNull(newsR);
  const scalp = valueOrNull(scalpR);
  const timing = valueOrNull(timingR);

  // Compose the scanner edge reusing the scalp we already have, and skip the
  // advisory signalMemoryTable upsert on this read-side polled path (mirrors
  // the timing dep's persistSnapshot:false discipline).
  const [scannerR] = await runWithFeedScope(scope, () => Promise.allSettled([
    deps.buildScannerFn(
      userId,
      { symbol, timeframe },
      { skipPersist: true, scalp: timeframe === "M5" ? scalp : null },
    ),
  ]));
  const scanner = valueOrNull(scannerR);

  // ── data block (single source of freshness + price) ────────────────────────
  const feedStatus = chart?.feedStatus ?? null;
  const candles = chart?.candles ?? [];
  const now = deps.nowFn();
  const data: TruthData = {
    state: deriveDataState(feedStatus),
    source: feedStatus?.source ?? chart?.source ?? null,
    sourceLabel: sourceLabelFor(feedStatus?.source ?? chart?.source ?? null),
    ...truthPriceObservation(candles, feedStatus, now),
    // Not feedStatus.lastCandleTime: that is the newest PROVIDER bar's
    // closeTime, which for a forming bar is a scheduled future instant.
    lastCandleAt: lastClosedCandleAt(candles, now),
    lastTickAt: feedStatus?.lastTickTime ?? null,
    lastTickBasis: feedStatus?.lastTickTime != null ? (feedStatus.lastTickTimeBasis ?? "server_receive") : null,
    feedScope: feedStatus?.feedScope ?? null,
    contention: feedStatus?.contention === true,
    brokerClockOffsetMs: feedStatus?.brokerClockOffsetMs ?? null,
  };

  // A current chart cannot refresh another engine's older/different input.
  // The opaque source identity includes observed bridge/account/environment,
  // while userId separately binds account-dependent evaluation to this reader.
  const chartEvidence = chart?.marketEvidence;
  const expected: TruthReadEvidence | null = chartEvidence?.symbol === symbol && chartEvidence.timeframe === timeframe && chartEvidence.source === data.source
    ? chartEvidence : null;
  data.sourceIdentity = expected && /^[a-f0-9]{64}$/.test(expected.sourceIdentity) ? expected.sourceIdentity : null;
  const matches = (e: TruthReadEvidence | null | undefined, generatedAt: unknown, accountDependent = false) =>
    evidenceMatches(e, expected, now, accountDependent ? userId : undefined) && isCurrentBuild(generatedAt, now);
  const scannerUsable = scanner != null && scanner.symbol === symbol && scanner.timeframe === timeframe &&
    matches(scanner.marketEvidence, scanner.generatedAt, true) && scanner.dataSource === "LIVE_FEED" &&
    !["EXPIRED", "INVALID"].includes(scanner.lifecycleStage) && !["STALE", "EXPIRED"].includes(scanner.freshness) &&
    Number.isFinite(Date.parse(scanner.expiresAt)) && Date.parse(scanner.expiresAt) > now;
  const scalpUsable = scalp != null && scalp.symbol === symbol &&
    matches(scalp.marketEvidence, scalp.generatedAt, true) &&
    Number.isFinite(Date.parse(scalp.expiresAt)) && Date.parse(scalp.expiresAt) > now && scalp.flame.freshness !== "EXPIRED";
  const timingUsable = timing != null && timing.symbol === symbol && timing.timeframe === timeframe &&
    matches(timing.marketEvidence, timing.generatedAt) && timing.dataQuality.hasCandleData;
  const components = {
    scanner: scannerComponent(scannerUsable ? scanner : null),
    flame: flameComponent(scalpUsable ? scalp : null),
    timing: timingComponent(timingUsable ? timing : null),
    scalp: scalpComponent(scalpUsable ? scalp : null),
  };
  if (scalp?.marketEvidence?.timeframe && scalp.marketEvidence.timeframe !== timeframe) {
    components.flame.label = components.scalp.label = `The scalp read uses ${scalp.marketEvidence.timeframe}; it is not a vote on this timeframe.`;
  }

  // ── news ────────────────────────────────────────────────────────────────────
  // ONE synthetic authority (the canonical resolver) for the news copy and the
  // verdict's event-risk input below.
  const synthetic = classifySymbol(symbol) === "synthetic";
  const newsBlock = buildNews(news, synthetic);

  // ── level geometry (from the scanner signal only) ──────────────────────────
  const hasScannerLevels = scannerUsable && scanner!.hasSufficientData;
  const levelInput = {
    entryFrom: hasScannerLevels ? (scanner!.entryZone?.from ?? null) : null,
    entryTo: hasScannerLevels ? (scanner!.entryZone?.to ?? null) : null,
    stopLoss: hasScannerLevels ? scanner!.stopLoss : null,
    invalidation: hasScannerLevels ? scanner!.invalidationPrice : null,
    takeProfit: hasScannerLevels
      ? scanner!.takeProfitZones.map((z) => (z.from + z.to) / 2)
      : [],
  };

  // ── READABILITY CONTRACT (display-only) ────────────────────────────────────
  // The composed verdict may present a directional bias/stage ONLY when the ONE
  // shared data-sufficiency contract says this symbol/timeframe has enough proven
  // data for a directional read (approved ARX market + live feed + the shared
  // minimum of closed bars). We DERIVE that verdict from the shared contract here
  // — rather than re-checking feed-state and bar-count locally — so the scanner,
  // Eleanor, and chart surfaces can never drift from THIS snapshot's read. Component
  // engines (flame/scalp/timing) can compute a raw direction off very little
  // data, so we feed them to the PURE composer ONLY when the shared contract
  // allows a read; otherwise the composer sees no directional components and
  // returns an honest UNKNOWN bias/stage with the "not enough confirmed data"
  // headline. Display-only — composeVerdict already holds bestAction at
  // WAIT_FOR_DATA when the feed is not live, and nothing here gates, slows, or
  // places a trade; the live gates remain the sole execution authority.
  const sufficiency = evaluateMarketDataSufficiency({
    symbol,
    timeframe,
    freshnessVerdict: data.state === "LIVE_CONFIRMED" ? "LIVE" : "AWAITING",
    availableClosedCandles: candles.filter((c) => c.isComplete && !c.isForming && Date.parse(c.closeTime) <= now).length,
  });
  const directionReadable = sufficiency.canShowTradeSetup;
  const verdictComponents = directionReadable
    ? [components.scanner, components.flame, components.timing, components.scalp]
    : [];

  // ── compose the one verdict (pure) ─────────────────────────────────────────
  // We ALWAYS feed the real level geometry so the composer's stale-level guard
  // runs as designed. Directional READABILITY is enforced separately: only the
  // sufficient-data components are voted (empty when !directionReadable ⇒ an
  // honest UNKNOWN bias/stage), and the actionable trade idea is withheld below.
  const composeInput: ComposeVerdictInput = {
    dataState: data.state,
    marketClosed: data.notLiveReason === "market_closed",
    price: data.price,
    highImpactWindowActive: newsBlock.highImpactWindowActive,
    // Synthetic instruments are immune to macro events (same rule as the radar).
    eventRiskUnchecked: !synthetic && eventRiskUnchecked(news),
    components: verdictComponents.map((c, i) => {
      const key = (["scanner", "flame", "timing", "scalp"] as const)[i];
      const input: TruthComponentInput = {
        key,
        present: c.present,
        alignment: c.alignment,
        label: c.label,
        asOf: c.asOf,
        ...(c.belowEvidenceFloor !== undefined ? { belowEvidenceFloor: c.belowEvidenceFloor } : {}),
      };
      return input;
    }),
    levels: levelInput,
    atr: computeAtr(candles),
  };
  const composed = composeVerdict(composeInput);

  // ── READABILITY CONTRACT (display-only): withhold the trade idea ───────────
  // When the data behind THIS snapshot is not sufficient for a directional read,
  // we never present an actionable setup (entry/stop/target) or its invalidation
  // side — even when the geometry is not "stale". The composed bias/stage are
  // already UNKNOWN (no directional components were voted). If the composer also
  // withheld on staleness we keep that (more specific) reason; otherwise we state
  // the honest insufficiency reason. Display-only — nothing here gates, slows, or
  // places a trade; the live gates remain the sole execution authority.
  const levels: ComposedLevels = directionReadable
    ? composed.levels
    : {
        entryFrom: null,
        entryTo: null,
        stopLoss: null,
        invalidation: null,
        takeProfit: [],
        withheld: true,
        withheldReason:
          composed.levels.withheldReason ?? sufficiency.humanReason,
      };

  const deadlines = Object.values(components).filter(c => c.present).map(c => Date.parse(c.generatedAt!) + COMPONENT_BUILD_TTL_MS);
  if (components.scanner.present) deadlines.push(Date.parse(scanner!.expiresAt));
  if (components.flame.present || components.scalp.present) deadlines.push(Date.parse(scalp!.expiresAt));
  if (deadlines.length && expected) deadlines.push(barCloseMs(Date.parse(expected.lastClosedCandleAt), timeframe));
  const snapshot: Omit<SymbolTruthSnapshot, "evidence"> = {
    symbol,
    displaySymbol: chart?.displaySymbol ?? symbol,
    timeframe,
    generatedAt: new Date().toISOString(),
    validUntil: deadlines.length ? new Date(Math.min(...deadlines)).toISOString() : null,
    data,
    news: newsBlock,
    components,
    levels,
    verdict: {
      stage: composed.stage,
      bias: composed.bias,
      biasQualifier: composed.biasQualifier,
      headline: composed.headline,
      evidenceFor: composed.evidenceFor,
      evidenceAgainst: composed.evidenceAgainst,
      bestAction: composed.bestAction,
      bestActionText: composed.bestActionText,
      invalidation: directionReadable ? composed.invalidation : null,
    },
  };
  return { ...snapshot, evidence: classifySnapshotEvidence(snapshot, now) };
}

/** A read can expire inside the cache window. Withdraw the directional advice
 * without refetch fan-out, and keep the original build/data timestamps intact. */
export function capExpiredTruthSnapshot(snapshot: SymbolTruthSnapshot, now = Date.now()): SymbolTruthSnapshot {
  if (snapshot.validUntil == null || now < Date.parse(snapshot.validUntil)) return snapshot;
  const levels = { entryFrom: null, entryTo: null, stopLoss: null, invalidation: null, takeProfit: [] };
  const composed = composeVerdict({ dataState: snapshot.data.state,
    marketClosed: snapshot.data.notLiveReason === "market_closed", price: snapshot.data.price,
    highImpactWindowActive: snapshot.news.highImpactWindowActive, components: [], levels });
  const expired = (component: TruthComponent): TruthComponent => component.present
    ? { ...component, present: false, alignment: "UNKNOWN", label: "This read expired; waiting for current evidence." } : component;
  // Classes: claims the read derived become stale/EXPIRED; data claims keep theirs.
  return { ...snapshot, evidence: expireTruthEvidence(snapshot.evidence),
    components: { scanner: expired(snapshot.components.scanner), flame: expired(snapshot.components.flame),
    timing: expired(snapshot.components.timing), scalp: expired(snapshot.components.scalp) },
    levels: { ...composed.levels, withheldReason: "The component evidence expired; waiting for a new read." },
    verdict: { stage: composed.stage, bias: composed.bias, biasQualifier: null, headline: composed.headline, bestAction: composed.bestAction,
      bestActionText: composed.bestActionText, evidenceFor: [], evidenceAgainst: [], invalidation: null } };
}

// ── Cached wrapper (per-user keyed, short TTL) ────────────────────────────────

const snapshotCache = createShortTtlCache<SymbolTruthSnapshot>({
  ttlMs: 4500,
  maxEntries: 500,
});

/**
 * The ONE entry point every surface ultimately reads. Per-user keyed so user A
 * can never receive user B's snapshot; short-TTL single-flight collapses the
 * "many widgets ask for the same symbol at once" fan-out into one compute.
 */
export async function getSymbolTruthSnapshot(
  symbol: string,
  timeframe: string,
  userId: number,
): Promise<SymbolTruthSnapshot> {
  const tf: ChartTimeframe = isChartTimeframe(timeframe) ? timeframe : "M15";
  const key = `${userId}|${symbol.trim().toUpperCase()}|${tf}`;
  const snapshot = await snapshotCache.get(key, () =>
    buildSymbolTruthSnapshot(symbol, tf, userId),
  );
  return capExpiredTruthSnapshot(snapshot);
}

/** Test helper — drop all cached snapshots. */
export function __clearTruthSnapshotCache(): void {
  snapshotCache.clear();
}
