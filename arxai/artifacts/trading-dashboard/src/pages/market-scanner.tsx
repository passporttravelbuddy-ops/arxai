import { memo, useRef, useEffect, useMemo, useState, useCallback } from "react";
import { rowScore } from "@/lib/scannerRowScore";
import { formatUtcClock } from "@/components/scanner/scannerChartFormat";
import { markActionStart, markUiFeedback, markActionEnd } from "@/lib/perf";
import { useGetAaciCohesion, getGetAaciCohesionQueryKey, type AaciCohesionItem } from "@workspace/api-client-react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Radar, Play, Square, RefreshCw, Send, TrendingUp, TrendingDown, Sliders } from "lucide-react";
import { Link } from "wouter";
import { SetupQualityBadge } from "@/components/trading/SetupQualityBadge";
import { EleanorSetupReason } from "@/components/scanner/EleanorSetupReason";
import { ScannerTimingBadges, type ScannerTimingContext } from "@/components/scanner/ScannerTimingBadges";
import { isGoldMode } from "@workspace/domain/market";
import { ScannerTradeModal } from "@/components/scanner/ScannerTradeModal";
import { CalibratedProbability, type CalibrationReading } from "@/components/calibration/CalibratedProbability";
import { CalibrationReliabilityCard } from "@/components/calibration/CalibrationReliabilityCard";
import { RecentScannerTrades } from "@/components/scanner/RecentScannerTrades";
import { MasterLiveAccessBanner } from "@/components/live/MasterLiveAccessGuard";
import { SelectedMarketPanel } from "@/components/scanner/SelectedMarketPanel";
import { ScannerDataHealthPanel } from "@/components/scanner/ScannerDataHealthPanel";
import { HighImpactEventBanner } from "@/components/news/HighImpactEventBanner";
import { SymbolExplorer } from "@/components/scanner/SymbolExplorer";
import { ScannerChartPanel } from "@/components/scanner/ScannerChartPanel";
import { TradeHealthPanel } from "@/components/live/TradeHealthPanel";
import { ScannerHeaderSummary } from "@/components/scanner/ScannerHeaderSummary";
import { EleanorReadStoreProvider } from "@/components/scanner/eleanorReadStore";
import { SelectedActionStoreProvider } from "@/components/scanner/selectedActionStore";
import { SectionErrorBoundary } from "@/components/layout/SectionErrorBoundary";
import { PageTabs } from "@/components/ui/PageTabs";
import { CollapsibleSection } from "@/components/ui/CollapsibleSection";
import { CompactAlert } from "@/components/ui/CompactAlert";
import { useChartSymbol, bareSymbol, setChartSymbol } from "@/lib/use-chart-symbol";
import { resolveSymbol } from "@/lib/symbolRegistry";
import { useViewMode } from "@/hooks/useViewMode";
import { EleanorScalpFocusCard } from "@/components/scanner/EleanorScalpFocusCard";
import { EleanorScalpRanking } from "@/components/scanner/EleanorScalpRanking";
import { EleanorMarketReadCard } from "@/components/scanner/EleanorMarketReadCard";
import { GlobalMarketHeatCard } from "@/components/scanner/GlobalMarketHeatCard";
import { TimingIntelligenceCard } from "@/components/scanner/TimingIntelligenceCard";
import { ScannerReadGate } from "@/components/scanner/ScannerReadGate";
import { BroadScanOpportunityMap } from "@/components/scanner/BroadScanOpportunityMap";
import { EleanorScalpBuilder } from "@/components/scanner/EleanorScalpBuilder";
import { EleanorScalpBasketPanel } from "@/components/scanner/EleanorScalpBasketPanel";
import { EleanorScalpReviewPanel } from "@/components/scanner/EleanorScalpReviewPanel";
import { safeJson } from "@/lib/api/safeJson";
import { SCANNER_DEGRADED_MESSAGE } from "@/lib/scannerResilience";
import { useScannerOpportunityClock } from "@/components/scanner/useScannerOpportunityClock";
import { canUseScannerOpportunity, isScannerMapFresh } from "@/components/scanner/scannerMapFreshness";
import { scannerFinalReadReasons, scannerResultActionChip, scannerResultCardClaims, scannerSetupReasonWithheld } from "@/components/scanner/scannerResultAction";
import type { ScalpResult } from "@workspace/api-client-react";
import {
  TimeframeCoverageStrip,
  coverageFor,
  rankBasisText,
  type RankBasis,
  type TimeframeCoverageEntry,
} from "@/components/scanner/TimeframeCoverageStrip";

type Opp = {
  symbol: string; timeframe: string;
  bias: string; recommendedAction: string;
  /** Raw technical score 0-100: an uncalibrated heuristic, shown as "Score",
   *  never as confidence or probability. `confidenceScore` is the API row's
   *  deprecated alias of `score`; read it through rowScore(). */
  setupType: string; score?: number; confidenceScore: number; riskScore: number;
  /** Calibration engine reading for that score (probability + N, or unmeasured). */
  calibration?: CalibrationReading | null;
  /** Three-tier measured ranking basis + its label. */
  rankBasis?: RankBasis;
  rankLabel?: string;
  entrySniperScore: number; riskRewardRatio: number;
  reasonForTrade: string; reasonToAvoid: string;
  rulesPassed: string[]; rulesFailed: string[];
  /** Rules the server could not check (e.g. spread_acceptable with no MT5 quote of yours). */
  rulesUnchecked?: string[];
  /** The spread rule judged on YOUR MT5 quote (or why it was not). */
  spreadCheck?: { status: "PASSED" | "FAILED" | "UNCHECKED"; venue: "YOUR_MT5" | "DATA_FEED" | null; penalty: number | null; limit: number; reason: string };
  statusBadge: string;
  opportunity: { score: number; label: string };
  entry: number; stopLoss: number; takeProfit: number;
  generatedAt?: string;
  scanGeneratedAt?: string;
  dataStatus?: string;
  disabledReason?: string | null;
  tradeable?: boolean;
  timingContext?: ScannerTimingContext;
  /** The server's fused final read; the card may only downgrade with it. */
  finalRead?: { label?: string | null; headline?: string; reasons?: unknown } | null;
};

// Mirrors the server's `MANUAL_SCAN_COOLDOWN_MS` (per-user manual-scan cooldown
// in `api-server/src/lib/concurrency/rateLimit.ts`). Used only to seed the
// Scan-button cooldown countdown after a *successful* scan, where the success
// response carries no timer. The 429 envelope's `retryAfterMs` remains the
// authoritative source and reconciles any drift if the constants diverge.
const MANUAL_SCAN_COOLDOWN_MS = 7_000;

type UniverseId = "all" | "forex" | "metals" | "indices" | "crypto" | "synthetic" | "full";
type ScanEnvelope = {
  opportunities?: Opp[]; generatedAt?: string; universe?: UniverseId; universeSymbols?: string[];
  /** Per (symbol, timeframe): own reading or a labelled higher-timeframe fallback. */
  timeframeCoverage?: TimeframeCoverageEntry[];
  skippedPairs?: number;
};
type UniverseInfo = { id: UniverseId; label: string; symbols: string[]; available: boolean; note: string | null };

/** The public opportunity-map route accepts six groups; full uses all. */
type OpportunityMapGroup = "all" | "forex" | "metals" | "crypto" | "indices" | "synthetic";
function opportunityMapGroup(u: UniverseId): OpportunityMapGroup {
  if (u === "full") return "all";
  return u;
}

const BADGE_COLORS: Record<string, string> = {
  HOT_SETUP: "bg-emerald-500/20 text-emerald-400 border-emerald-500/40",
  WATCHLIST: "bg-blue-500/20 text-blue-400 border-blue-500/40",
  WAIT_FOR_CONFIRMATION: "bg-amber-500/20 text-amber-400 border-amber-500/40",
  REJECTED_BY_RISK: "bg-rose-500/20 text-rose-400 border-rose-500/40",
  CHOPPY_MARKET: "bg-zinc-500/20 text-zinc-400 border-zinc-500/40",
  LOW_CONFIDENCE: "bg-orange-500/20 text-orange-400 border-orange-500/40",
  SPREAD_TOO_HIGH: "bg-rose-500/20 text-rose-400 border-rose-500/40",
  PENDING_MT5_CONNECTION: "bg-purple-500/20 text-purple-400 border-purple-500/40",
  LOW_OPPORTUNITY_SCORE: "bg-orange-500/20 text-orange-400 border-orange-500/40",
};

// Plain-language labels for the scanner status badges. Raw UPPER_SNAKE
// values must never reach normal users — they go in the data attribute
// for tests/devtools only, and the visible chip uses these strings.
/**
 * The spread rule's verdict on the trader's own MT5 quote. A failure is
 * already in reasonToAvoid; a pass or an unchecked rule is said here so a
 * card never reads as if the spread had been checked when it was not.
 */
function ScannerSpreadLine({ o }: { o: Pick<Opp, "symbol" | "timeframe" | "spreadCheck" | "rulesUnchecked"> }) {
  const check = o.spreadCheck;
  const testId = `scanner-spread-${o.symbol}-${o.timeframe}`;
  if (check?.status === "PASSED") {
    return <div className="text-xs text-emerald-400" data-testid={testId}>Spread: {check.reason}.</div>;
  }
  if (check?.status === "UNCHECKED" || (!check && (o.rulesUnchecked ?? []).includes("spread_acceptable"))) {
    const why = check?.reason.replace(/^not checked: /, "") ?? "no MT5 quote of yours was checked";
    return <div className="text-xs text-amber-400" data-testid={testId}>Spread not checked: {why}.</div>;
  }
  return null;
}

const BADGE_LABELS: Record<string, string> = {
  HOT_SETUP: "Hot setup",
  WATCHLIST: "Watchlist",
  WAIT_FOR_CONFIRMATION: "Wait for confirmation",
  REJECTED_BY_RISK: "Risk too high",
  // The scanner sets this when the last bar's range is > 1.8x the window
  // average — a volatility spike (often an expansion bar), not a range/chop.
  CHOPPY_MARKET: "Volatility spike",
  // Raw technical score under 60: a heuristic score, not a confidence.
  LOW_CONFIDENCE: "Low score",
  SPREAD_TOO_HIGH: "Spread too wide",
  PENDING_MT5_CONNECTION: "Waiting for connection",
  // Score under the scanner's minimum while no risk rule failed — not "Risk too high".
  LOW_OPPORTUNITY_SCORE: "Score too low",
};

const BORDER_TONE_COLORS: Record<"positive" | "negative" | "info" | "neutral", string> = {
  positive: "#10b981",
  negative: "#f43f5e",
  info: "#3b82f6",
  neutral: "#71717a",
};

const LABEL_COLORS: Record<string, string> = {
  ELITE: "bg-emerald-500 text-white",
  STRONG: "bg-emerald-600/80 text-white",
  ACCEPTABLE: "bg-blue-500/70 text-white",
  WEAK: "bg-amber-500/70 text-white",
  REJECT: "bg-rose-500/70 text-white",
};

// Scanner AACI cohesion badge accents (advisory/display only — never reorders
// or routes). Tone comes straight from the read-only batch cohesion endpoint.
const COHESION_SHELL: Record<AaciCohesionItem["cohesionTone"], string> = {
  ok: "border-emerald-500/40 text-emerald-300 bg-emerald-500/10",
  muted: "border-zinc-700 text-zinc-300 bg-zinc-800/40",
  warn: "border-amber-500/40 text-amber-300 bg-amber-500/10",
  danger: "border-red-500/40 text-red-300 bg-red-500/10",
};
const COHESION_MAX_SYMBOLS = 12;

// Shared fetch helper for the scanner page. It checks `r.ok` and throws an
// error carrying the parsed response body (status + server message) so callers
// can surface a real failure instead of silently discarding a 403 body. No
// client-supplied role header is sent — role is resolved server-side from the
// session cookie; a spoofed role header is dead, misleading code on a
// user-facing page (rejected in production, superseded by the real session).
// The Live Intent alert reports the server's own verdict for the submit — its
// status and reason — never a hard-coded status. A risk rejection is said to
// be rejected, not captured and pending.
function liveIntentResultMessage(
  symbol: string,
  res: { status?: unknown; riskCheckPassed?: unknown; reason?: unknown } | null,
): string {
  const status = typeof res?.status === "string" ? res.status : null;
  const reason = typeof res?.reason === "string" && res.reason.trim() ? ` ${res.reason.trim()}` : "";
  if (!status) return `Live intent for ${symbol}: the server did not report a status, so whether it was captured could not be confirmed.${reason}`;
  if (status === "REJECTED_BY_RISK" || res?.riskCheckPassed === false) {
    return `Live intent for ${symbol} was rejected by the risk check (${status}).${reason}`;
  }
  return `Live intent captured for ${symbol} (${status}).${reason}`;
}

async function api(path: string, init?: RequestInit) {
  const r = await fetch(path, {
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
    ...init,
  });
  let body: unknown = null;
  try {
    body = await r.json();
  } catch {
    /* non-JSON / empty body — leave body null */
  }
  if (!r.ok) {
    const b = body as { error?: unknown; message?: unknown } | null;
    const serverMsg =
      (b && (typeof b.error === "string" ? b.error : typeof b.message === "string" ? b.message : null)) ?? null;
    const e = new Error(serverMsg ?? `Request failed (${r.status})`) as Error & {
      status?: number;
      body?: unknown;
    };
    e.status = r.status;
    e.body = body;
    throw e;
  }
  return body;
}

/**
 * Timeframe the scalp engine actually reads on. Mirrors SCALP_TIMEFRAME in
 * api-server/src/lib/scalp/scalpServiceInputs.ts — kept as a named constant so
 * the ticket's stamp is obviously tied to the engine rather than a loose
 * literal that can drift out of sync again.
 */
const SCALP_TICKET_TIMEFRAME = "M5";

// Convert a shared-engine ScalpResult into the SignalContext the existing
// gated trade ticket consumes. This carries the scalp's symbol/direction/
// entry/SL/main-TP/suggested-lot into the SAME ScannerTradeModal used
// everywhere else — no new trade path, every server safety gate re-runs on
// submit.
export function scalpResultToSignal(r: ScalpResult) {
  const entry = r.entryZone
    ? (r.entryZone.from + r.entryZone.to) / 2
    : (r.currentPrice ?? undefined);
  return {
    symbol: r.symbol,
    // The engine reads and reasons on M5 (SCALP_TIMEFRAME). This used to stamp
    // "M1", so the journal, attribution and review all recorded a timeframe the
    // setup was never evaluated on (Theme D1).
    timeframe: SCALP_TICKET_TIMEFRAME,
    recommendedAction: r.direction ?? "WAIT",
    bias: r.direction ?? "NEUTRAL",
    score: r.qualityScore,
    confidenceScore: r.qualityScore,
    reasonForTrade: r.plainEnglishReason,
    reasonToAvoid: r.riskWarning ?? r.noTradeReason ?? undefined,
    setupType: r.scalpType,
    entry,
    stopLoss: r.stopLoss ?? undefined,
    takeProfit: r.takeProfit.main ?? undefined,
    // The engine's real risk-based size, computed from broker truth
    // (tickValue/tickSize, clamped to min/max/step). Dropping it meant the
    // modal fell back to a hardcoded 0.02 and the size actually sent to the
    // broker bore no relation to the sizing shown to the user.
    //
    // null is meaningful and passed through as null: the engine deliberately
    // refuses to size on insufficient margin, a flame kill, or below-min-lot
    // risk, and that refusal must not become a fabricated number.
    suggestedLot: r.suggestedLot ?? null,
  };
}

// Parent scan polling/cooldowns do not change this subtree's inputs. Its own
// queries, symbol subscriptions and shared Truth contexts still update normally.
const StableScannerChart = memo(ScannerChartPanel);
const ScannerFocusPanels = memo(function ScannerFocusPanels({ symbol, onBuild }: {
  symbol: string; onBuild: (result: ScalpResult) => void;
}) {
  return <div className="space-y-4">
    <MasterLiveAccessBanner />
    <HighImpactEventBanner />
    <PageTabs label="Market analysis" defaultTab="market" tabs={[
      { id: "market", label: "Market read", content: <><SelectedMarketPanel /><EleanorMarketReadCard symbol={symbol} /></> },
      { id: "timing", label: "Timing", content: <><ScannerReadGate symbol={symbol} /><TimingIntelligenceCard symbol={symbol} /></> },
      { id: "heat", label: "Market heat", content: <GlobalMarketHeatCard /> },
      { id: "scalp-focus", label: "Scalp focus", content: <EleanorScalpFocusCard symbol={symbol} onBuild={onBuild} /> },
    ]} />
  </div>;
});

export default function MarketScanner() {
  const [universe, setUniverse] = useState<UniverseId>("all");
  const [universes, setUniverses] = useState<UniverseInfo[]>([]);
  const [status, setStatus] = useState<{
    running: boolean; opportunityCount: number; lastScanAt: string | null;
    universe?: UniverseId; universeSymbols?: string[]; feedNote?: string;
  } | null>(null);
  const [snapshotOpps, setOpps] = useState<Opp[]>([]);
  const [snapshotInfo, setSnapshotInfo] = useState<ScanEnvelope | null>(null);
  const snapshotRef = useRef<ScanEnvelope | null>(null);
  const selectedUniverse = useRef<UniverseId>("all");
  const selectionVersion = useRef(0);
  const actionVersion = useRef(0);
  const activeAction = useRef<number | null>(null);
  const mounted = useRef(true);
  const readController = useRef<AbortController | null>(null);
  const actionController = useRef<AbortController | null>(null);
  const pinnedUniverse = useRef<UniverseId | null>(null);
  const opps = useMemo(() => {
    const symbols = universes.find((entry) => entry.id === universe)?.symbols;
    if (symbols) { const scope = new Set(symbols); return snapshotOpps.filter((row) => scope.has(row.symbol)); }
    return universe === "all" ? snapshotOpps : [];
  }, [snapshotOpps, universes, universe]);
  const loadVersion = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      loadVersion.current++;
      actionVersion.current++;
      readController.current?.abort();
      actionController.current?.abort();
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  // Scan-button cooldown (Task #565). After a successful scan we proactively
  // disable the button for the per-user cooldown window and show a live
  // countdown, so a too-fast retry is prevented up front rather than only
  // surfacing the 429 honest-error after the click. `cooldownUntil` is an
  // absolute epoch-ms deadline; `cooldownSecs` is the ticking seconds-left the
  // button renders. The deadline is seeded from the server's reported
  // `retryAfterMs` whenever we have it (the 429 envelope is authoritative and
  // reconciles any client/server drift); on a successful scan we fall back to
  // the mirrored client constant since the success response carries no timer.
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [cooldownSecs, setCooldownSecs] = useState(0);
  // In-progress state for the user-triggered "Retry now" action on the scanner
  // error banner. Separate from `busy` (engine controls) so a manual retry never
  // disables/contends with start/stop/scan.
  const [retrying, setRetrying] = useState(false);
  // PART A (Task #573) — distinguish NEVER-SCANNED from SCANNED-EMPTY. `load()`
  // on mount only reads any existing engine feed; until the user actually runs a
  // scan (Scan button or a universe switch) an empty feed means "no scan run
  // yet", NOT "scan found nothing". Flipped true after a scan/universe attempt
  // completes so the empty state can tell the honest difference.
  const [hasScanned, setHasScanned] = useState(false);
  // Whether the broad opportunity map directly above the results block holds a
  // real scan. Folded into `scanExists` so the legacy results block can never
  // claim "No scan run yet" while the map renders populated results.
  const [mapScanned, setMapScanned] = useState(false);
  const [tradeTarget, setTradeTarget] = useState<{ opp: Opp; side: "BUY" | "SELL" } | null>(null);
  const snapshotClock = useScannerOpportunityClock(opps, tradeTarget?.opp ?? null);
  const currentTradeRow = tradeTarget && !err && canUseScannerOpportunity(tradeTarget.opp, snapshotClock) ?
    opps.find((current) => current.symbol === tradeTarget.opp.symbol && current.timeframe === tradeTarget.opp.timeframe &&
      canUseScannerOpportunity(current, snapshotClock) && current.recommendedAction === tradeTarget.opp.recommendedAction &&
      current.entry === tradeTarget.opp.entry && current.stopLoss === tradeTarget.opp.stopLoss && current.takeProfit === tradeTarget.opp.takeProfit) : undefined;
  const tradeTargetUsable = !!currentTradeRow;
  useEffect(() => {
    if (tradeTarget && !tradeTargetUsable) setTradeTarget(null);
  }, [tradeTarget, tradeTargetUsable]);
  const [scalpTrade, setScalpTrade] = useState<{ result: ScalpResult; side: "BUY" | "SELL" } | null>(null);
  // Advanced analysis surfaces (Trade Review / Market Replay / Backtesting)
  // are admin-only routes now. Hide their quick-links from normal users so a
  // result card never deep-links into a page their session can't reach.
  const { realIsAdmin } = useViewMode();

  // AACI cohesion (advisory/display only) for the visible candidates. Fetched
  // OFF the 5s scan loop with a long staleTime so it never adds load to the hot
  // scan path. Per-user, read-only, fail-open (missing symbols are simply not
  // annotated). Caps at COHESION_MAX_SYMBOLS to honour the endpoint contract;
  // candidates beyond the cap render with no cohesion annotation rather than a
  // fabricated one. NEVER reorders, re-ranks, or routes — display only.
  const cohesionSymbols = useMemo(() => {
    const seen: string[] = [];
    for (const o of opps) {
      if (!seen.includes(o.symbol)) seen.push(o.symbol);
      if (seen.length >= COHESION_MAX_SYMBOLS) break;
    }
    return seen;
  }, [opps]);
  const cohesionCsv = cohesionSymbols.join(",");
  const { data: cohesionData } = useGetAaciCohesion(
    { symbols: cohesionCsv },
    {
      query: {
        queryKey: getGetAaciCohesionQueryKey({ symbols: cohesionCsv }),
        enabled: cohesionCsv.length > 0,
        staleTime: 60_000,
        refetchInterval: 120_000,
        refetchIntervalInBackground: false,
        retry: false,
      },
    },
  );
  const cohesionMap = useMemo(() => {
    const m = new Map<string, AaciCohesionItem>();
    for (const it of cohesionData?.results ?? []) m.set(it.symbol, it);
    return m;
  }, [cohesionData]);

  // Load universe definitions once. safeJson never throws — a degraded feed
  // simply leaves the universe list untouched (no fabricated entries).
  useEffect(() => {
    (async () => {
      const res = await safeJson<{ universes?: UniverseInfo[] }>(
        "/api/market-scanner/universes",
      );
      if (!mounted.current) return;
      if (res.ok) setUniverses(res.data.universes ?? []);
      else console.debug("[MarketScanner] universes read failed", res.kind, res.status, res.message);
    })();
  }, []);

  function applySnapshot(data: ScanEnvelope) {
    const previous = snapshotRef.current;
    // A global read can lag behind the result just returned by a manual scan.
    const previousTime = Date.parse(previous?.generatedAt ?? "");
    const nextTime = Date.parse(data.generatedAt ?? "");
    if (previous?.universe === data.universe && Number.isFinite(previousTime) &&
        (!Number.isFinite(nextTime) || nextTime < previousTime)) return;
    const universeSyms = data.universeSymbols ?? [];
    const rows = (data.opportunities ?? []).map((row) => ({ ...row, scanGeneratedAt: data.generatedAt }));
    setOpps(universeSyms.length ? rows.filter((row) => universeSyms.includes(row.symbol)) : rows);
    snapshotRef.current = data;
    setSnapshotInfo(data);
  }

  function beginAction() {
    const version = ++actionVersion.current;
    const selection = selectionVersion.current;
    activeAction.current = version;
    loadVersion.current++;
    readController.current?.abort();
    actionController.current?.abort();
    const controller = new AbortController();
    actionController.current = controller;
    setErr(""); setBusy(true);
    return { version, signal: controller.signal,
      current: () => mounted.current && version === actionVersion.current && selection === selectionVersion.current };
  }

  function finishAction(action: ReturnType<typeof beginAction>) {
    if (!action.current()) return;
    activeAction.current = null;
    actionController.current = null;
    setBusy(false);
  }

  async function load(owningAction?: number) {
    if (!mounted.current || (activeAction.current !== null && activeAction.current !== owningAction)) return;
    const requestVersion = ++loadVersion.current;
    const selection = selectionVersion.current;
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    const [s, o] = await Promise.all([
      safeJson<NonNullable<typeof status>>("/api/market-scanner/status", { signal: controller.signal }),
      // The API accepts 200 rows. A complete broad scan currently spans up to 168 pairs.
      safeJson<ScanEnvelope>("/api/market-scanner/opportunities?limit=200", { signal: controller.signal }),
    ]);
    if (!mounted.current || requestVersion !== loadVersion.current || selection !== selectionVersion.current) return;
    readController.current = null;
    if (!s.ok || !o.ok) {
      setErr(SCANNER_DEGRADED_MESSAGE);
      return;
    }
    setErr("");
    setStatus(s.data);
    // The exact manual result remains selected if a different global scan wins
    // the engine race. Polling still observes engine status independently.
    if (pinnedUniverse.current === selectedUniverse.current && o.data.universe !== pinnedUniverse.current) return;
    applySnapshot(o.data);
  }
  // Tick the Scan-button cooldown countdown. A single 250ms interval (so the
  // displayed seconds update promptly) recomputes the remaining whole seconds
  // from the absolute deadline, then clears itself when the deadline passes.
  useEffect(() => {
    if (cooldownUntil <= Date.now()) { setCooldownSecs(0); return; }
    const tick = () => {
      const remaining = cooldownUntil - Date.now();
      setCooldownSecs(remaining > 0 ? Math.ceil(remaining / 1000) : 0);
    };
    tick();
    const id = setInterval(tick, 250);
    return () => clearInterval(id);
  }, [cooldownUntil]);

  const scanCoolingDown = cooldownSecs > 0;

  // User-triggered immediate retry from the scanner error banner. Re-runs the
  // same `load()` the 5s poll uses; `load()` clears `err` on success so the
  // banner self-dismisses. Guarded against double-fire while in progress.
  async function retryNow() {
    if (retrying) return;
    setRetrying(true);
    try {
      await load();
    } finally {
      setRetrying(false);
    }
  }
  // Polling — paused when the tab is hidden, and we resync immediately on
  // visibility return. Without this the scanner page burns two GETs every
  // 5s for every backgrounded tab and the user comes back to stale data
  // anyway because the next tick is up to 5s away. See
  // `.agents/memory/perf-poll-and-invalidation-rules.md`.
  useEffect(() => {
    let id: ReturnType<typeof setTimeout> | null = null;
    let active = false, disposed = false;
    const stop = () => { if (id != null) clearTimeout(id); id = null; };
    const poll = async () => {
      if (active || disposed || document.hidden) return;
      active = true;
      try { await load(); }
      finally {
        active = false;
        if (!disposed && !document.hidden) id = setTimeout(() => void poll(), 5000);
      }
    };
    const onVis = () => { stop(); if (!document.hidden) void poll(); };
    void poll();
    document.addEventListener("visibilitychange", onVis);
    return () => { disposed = true; stop(); document.removeEventListener("visibilitychange", onVis); };
  }, []);

  // Surface any thrown error through the existing `err` state / CompactAlert.
  function reportErr(e: unknown) {
    setErr(e instanceof Error ? e.message : String(e));
  }

  // Shared retry feedback for a busy or rate-limited manual scan.
  // Both the Scan button and the admin universe-switch hit the SAME per-user
  // cooldown, so both must surface the identical honest "Scanning too fast"
  // copy and reconcile the cooldown countdown to the server's authoritative
  // `retryAfterMs`. Returns true if the error was a handled 429 so the caller
  // skips the raw-error fallback.
  function handleScanCooldown(e: unknown): boolean {
    const status = (e as { status?: number } | null)?.status;
    const capacityBody = (e as { body?: { reason?: unknown } } | null)?.body;
    if (status === 503 && capacityBody?.reason === "SCANNER_BUSY") {
      setCooldownUntil(Date.now() + 1000);
      setErr("The scanner is busy. Try again in a moment.");
      return true;
    }
    if (status !== 429) return false;
    const body = (e as { body?: { retryAfterMs?: unknown } } | null)?.body;
    const retryMs = typeof body?.retryAfterMs === "number" ? body.retryAfterMs : 0;
    const secs = retryMs > 0 ? Math.ceil(retryMs / 1000) : 0;
    // Reconcile the countdown to the server's authoritative remaining wait.
    if (retryMs > 0) setCooldownUntil(Date.now() + retryMs);
    setErr(secs > 0
      ? `Scanning too fast — try again in ${secs}s.`
      : "Scanning too fast — try again in a moment.");
    return true;
  }

  async function start() {
    const action = beginAction();
    try {
      await api("/api/market-scanner/start", { method: "POST", body: JSON.stringify({ intervalMs: 10_000, universe }), signal: action.signal });
      if (action.current()) await load(action.version);
    } catch (e) { if (action.current()) reportErr(e); }
    finally { finishAction(action); }
  }
  async function stop() {
    const action = beginAction();
    try {
      await api("/api/market-scanner/stop", { method: "POST", signal: action.signal });
      if (action.current()) await load(action.version);
    } catch (e) { if (action.current()) reportErr(e); }
    finally { finishAction(action); }
  }
  async function runScan(target: UniverseId, label: string) {
    const id = markActionStart(label, { page: "market-scanner" });
    const action = beginAction();
    markUiFeedback(id);
    try {
      const body = await api("/api/market-scanner/scan", {
        method: "POST", body: JSON.stringify({ universe: target }), signal: action.signal,
      });
      if (!action.current()) return;
      // The scan response already carries the fully decorated, viewer-scoped
      // result. A second global GET adds latency and can return another run.
      setCooldownUntil(Date.now() + MANUAL_SCAN_COOLDOWN_MS);
      const snapshot = body as ScanEnvelope | null;
      if (!snapshot || !Array.isArray(snapshot.opportunities) || snapshot.universe !== target ||
          !Number.isFinite(Date.parse(snapshot.generatedAt ?? ""))) {
        setErr(SCANNER_DEGRADED_MESSAGE);
        return;
      }
      pinnedUniverse.current = target;
      applySnapshot(snapshot);
      setHasScanned(true);
    } catch (e) {
      if (action.current() && !handleScanCooldown(e)) reportErr(e);
    } finally {
      finishAction(action);
      markActionEnd(id);
    }
  }
  async function scan() {
    await runScan(universe, "scanner.scan");
  }

  async function changeUniverse(next: UniverseId) {
    if (next === selectedUniverse.current) return;
    selectedUniverse.current = next;
    selectionVersion.current++;
    actionVersion.current++;
    loadVersion.current++;
    readController.current?.abort();
    actionController.current?.abort();
    activeAction.current = null;
    pinnedUniverse.current = null;
    setUniverse(next);
    setErr(""); setBusy(false); setHasScanned(false);
    // All viewers can immediately filter existing results. Only operators keep
    // the existing automatic universe-switch scan; others explicitly click Scan.
    if (realIsAdmin) await runScan(next, "scanner.changeUniverse");
  }

  async function sendToIntent(o: Opp) {
    if (err || !canUseScannerOpportunity(o, Date.now())) return;
    let res: { status?: unknown; riskCheckPassed?: unknown; reason?: unknown } | null;
    try {
      res = (await api("/api/live-intent/submit", {
        method: "POST",
        body: JSON.stringify({
          source: "AI_ASSIST", symbol: o.symbol,
          direction: o.recommendedAction === "SELL" ? "SELL" : "BUY",
          lotSize: 0.01, stopLoss: o.stopLoss, takeProfit: o.takeProfit,
          maxLossUsd: 5, confidenceScore: o.confidenceScore,
          reasonForTrade: o.reasonForTrade,
        }),
      })) as typeof res;
    } catch (e) {
      // A 500 can follow a partial server write (the safety-log event is
      // written before the intent row), and a dropped connection can follow a
      // full one, so the client cannot say nothing was recorded.
      alert(`Live intent for ${o.symbol} could not be submitted: ${(e as Error).message || "request failed"}. Whether the server recorded any part of it could not be confirmed.`);
      return;
    }
    alert(liveIntentResultMessage(o.symbol, res));
  }

  const activeUniverse = universes.find((u) => u.id === universe);
  const universeAvailable = activeUniverse?.available ?? true;
  const universeNote = activeUniverse?.note;

  // Used by the Symbols tab so picking a symbol there immediately updates
  // the chart / trade ticket / Focus tab via the global chart symbol bus.
  const [chartSym] = useChartSymbol();
  const symbolsTabActive = (() => {
    const bare = bareSymbol(chartSym || "EURUSD").toUpperCase();
    return resolveSymbol(bare)?.canonicalSymbol ?? "EURUSD";
  })();

  // ---------- Scalp handlers ----------------------------------------------

  // Open the gated trade ticket pre-filled from a scalp result.
  const openScalpTrade = useCallback((r: ScalpResult) => {
    if (r.direction === "BUY" || r.direction === "SELL") setScalpTrade({ result: r, side: r.direction });
  }, []);

  // Load a ranked/built pick onto the shared chart bus (canonicalised).
  const handleScalpPick = (r: ScalpResult) => {
    const bare = bareSymbol(r.symbol).toUpperCase();
    const canonical = resolveSymbol(bare)?.canonicalSymbol ?? r.symbol;
    setChartSymbol(canonical);
  };

  // Load a symbol (by name) onto the shared chart bus (canonicalised).
  const handleSymbolPick = useCallback((symbol: string) => {
    const bare = bareSymbol(symbol).toUpperCase();
    const canonical = resolveSymbol(bare)?.canonicalSymbol ?? symbol;
    setChartSymbol(canonical);
  }, []);

  // ---------- Tab contents -------------------------------------------------

  const focusTab = <ScannerFocusPanels symbol={symbolsTabActive} onBuild={openScalpTrade} />;

  const scalpBuilderTab = (
    <div className="space-y-4">
      <PageTabs label="Scalp tools" defaultTab="builder" tabs={[
        { id: "builder", label: "Builder", content: <EleanorScalpBuilder onBuild={openScalpTrade} /> },
        { id: "rankings", label: "Rankings", content: <EleanorScalpRanking onPick={handleScalpPick} onBuild={openScalpTrade} /> },
        { id: "basket", label: "Basket", content: <EleanorScalpBasketPanel /> },
        { id: "review", label: "Review", content: <EleanorScalpReviewPanel /> },
      ]} />
    </div>
  );

  // A scan genuinely EXISTS when either this session ran one (`hasScanned`) OR
  // the server reports a real `lastScanAt` (Task #600). The session flag alone
  // lied on a fresh page load: the always-on engine / a prior scan can have
  // produced server results, so "No scan run yet" must defer to server truth —
  // otherwise the page can show "16 scanned" in the opportunity map above while
  // the legacy results block simultaneously claims no scan has run (contradiction
  // #3). Server scan-existence is authoritative; the client flag only fast-paths
  // the in-session case before the next poll lands.
  const scanExists = hasScanned || Boolean(status?.lastScanAt) || mapScanned;

  const filteredExistingResults = universe !== "all" && snapshotInfo?.universe !== universe;
  const resultTimestamp = snapshotInfo?.generatedAt;
  const resultsBlock = (
    <div className="space-y-3">
      {filteredExistingResults && <p className="text-xs text-muted-foreground" data-testid="scanner-existing-scope">
        Showing existing results filtered to {activeUniverse?.label ?? "this universe"}. Click Scan to refresh this universe.
      </p>}
      {resultTimestamp && (
        <p className="text-xs text-muted-foreground">
          Last scan {formatUtcClock(resultTimestamp) ?? "—"} · {opps.length} opportunit{opps.length === 1 ? "y" : "ies"} in {activeUniverse?.label ?? "current universe"}
        </p>
      )}

      {!universeAvailable ? (
        <CompactAlert
          tone="warning"
          title="Live broker feed required"
          description={universeNote ?? "This universe needs a live broker feed before the scanner can analyze it."}
          details={
            <p>
              The simulator does not generate candles for these symbols. We don't fabricate results —
              pick another universe above or connect your broker bridge.
            </p>
          }
          testId="scanner-feed-required"
        />
      ) : opps.length === 0 ? (
        <Card><CardContent className="p-6 text-sm text-muted-foreground" data-testid="scanner-empty-state">
          {err ? (
            // A degraded status/opportunities poll must NOT masquerade as an empty
            // market (Task #600). The precise reason is in the `scanner-error`
            // banner above; here we only refuse to assert a false scan verdict.
            <span data-testid="scanner-empty-degraded">
              Scanner results couldn't be refreshed just now — see the message above. This is a temporary feed issue, not an empty market.
            </span>
          ) : filteredExistingResults ? (
            <span data-testid="scanner-scope-empty">No existing results in this universe. Click Scan to analyze it.</span>
          ) : scanExists ? (
            <span data-testid="scanner-scanned-empty">
              Scan complete — no qualifying setups in {activeUniverse?.label ?? "this universe"} right now. Nothing met the scanner's criteria; try another universe above or scan again shortly.
            </span>
          ) : (
            <span data-testid="scanner-never-scanned">
              No scan run yet for {activeUniverse?.label ?? "this universe"} — click "Scan" or "Start Auto Scan" above to analyze the market.
            </span>
          )}
        </CardContent></Card>
      ) : (
        <>
        <TimeframeCoverageStrip coverage={snapshotInfo?.timeframeCoverage} skippedPairs={snapshotInfo?.skippedPairs ?? 0} />
        <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
          {opps.map((o, i) => err || !canUseScannerOpportunity(o, snapshotClock) ? (
            <Card key={`${o.symbol}-${o.timeframe}-${i}`} data-testid={`scanner-result-unavailable-${o.symbol}`}>
              <CardHeader className="pb-2">
                <CardTitle className="text-base">{o.symbol} <span className="text-xs text-muted-foreground">{o.timeframe}</span></CardTitle>
              </CardHeader>
              <CardContent className="text-xs text-muted-foreground">
                {(!err && isScannerMapFresh(o.scanGeneratedAt, snapshotClock) && isScannerMapFresh(o.generatedAt, snapshotClock) && o.disabledReason) || "This setup needs a fresh, tradeable market read. Scan again to check its direction and entry conditions."}
              </CardContent>
            </Card>
          ) : (() => {
            // The server's fused final read may withhold the action; the
            // grade, border and status badge are then downgraded with it.
            const chip = scannerResultActionChip(o.recommendedAction, o.finalRead?.label);
            const claims = scannerResultCardClaims(chip, o.opportunity.label, o.statusBadge);
            return (
            <Card
              key={`${o.symbol}-${o.timeframe}-${i}`}
              className="border-l-4"
              style={{ borderLeftColor: BORDER_TONE_COLORS[claims.borderTone] }}
            >
              <CardHeader className="pb-2">
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-base">{o.symbol} <span className="text-xs text-muted-foreground">{o.timeframe}</span></CardTitle>
                  {claims.showGrade ? (
                    <Badge className={LABEL_COLORS[o.opportunity.label] ?? ""}>{o.opportunity.label} {o.opportunity.score}</Badge>
                  ) : (
                    <Badge
                      variant="outline"
                      className="text-xs text-muted-foreground"
                      data-testid={`scanner-grade-withheld-${o.symbol}`}
                      title="The server's final read says not to take this setup now, so its grade is not shown."
                    >
                      Score {o.opportunity.score} · not graded
                    </Badge>
                  )}
                </div>
                <CardDescription className="flex flex-wrap items-center gap-1.5 mt-1">
                  <Badge variant={chip.variant} className="text-xs" data-testid={`scanner-action-${o.symbol}`}>{chip.text}</Badge>
                  <Badge variant="outline" className="text-xs">{o.bias === "choppy" ? "volatile" : o.bias}</Badge>
                  {claims.showStatusBadge && (
                    <Badge
                      className={`text-xs ${BADGE_COLORS[o.statusBadge] ?? ""}`}
                      data-status-badge={o.statusBadge}
                    >
                      {BADGE_LABELS[o.statusBadge] ?? "Working on it"}
                    </Badge>
                  )}
                  {(() => {
                    const c = cohesionMap.get(o.symbol);
                    if (!c) return null;
                    return (
                      <Badge
                        variant="outline"
                        className={`text-xs ${COHESION_SHELL[c.cohesionTone]}`}
                        data-testid={`scanner-aaci-${o.symbol}`}
                      >
                        Sync: {c.recommendedActionLabel}
                      </Badge>
                    );
                  })()}
                </CardDescription>
              </CardHeader>
              <CardContent className="text-xs space-y-2">
                {o.finalRead && (
                  <p data-testid={o.finalRead.label === "WAIT_FOR_CONFIRMATION" ? `scanner-wait-condition-${o.symbol}` : `scanner-next-action-${o.symbol}`}>
                    <strong>Next action</strong>{" "}
                    {o.finalRead.headline || scannerFinalReadReasons(o.finalRead)[0] || chip.text}
                  </p>
                )}
                {(() => {
                  const c = cohesionMap.get(o.symbol);
                  const mult = c?.confidenceMultiplier ?? 1;
                  const raw = rowScore(o);
                  const adjusted = mult < 1 ? Math.round(raw * mult) : raw;
                  return (
                    <>
                      <div className="grid grid-cols-4 gap-1 text-center">
                        <div className="border rounded p-1" title="Measured win probability with the number of graded outcomes behind it">
                          <div className="text-muted-foreground">Win prob</div>
                          <CalibratedProbability calibration={o.calibration} testId={`scanner-calibrated-${o.symbol}-${o.timeframe}`} className="text-[11px] font-semibold" />
                        </div>
                        <div className="border rounded p-1" title="Uncalibrated heuristic score (0-100). Not a probability or a confidence; the measured probability is Win prob.">
                          <div className="text-muted-foreground">Score</div>
                          <div className="font-mono font-semibold" data-testid={`scanner-conf-${o.symbol}`}>
                            {adjusted}
                            {mult < 1 && (
                              <span className="ml-1 text-[10px] font-normal text-muted-foreground line-through">{raw}</span>
                            )}
                          </div>
                        </div>
                        <div className="border rounded p-1"><div className="text-muted-foreground">Risk</div><div className="font-mono font-semibold">{o.riskScore}</div></div>
                        <div className="border rounded p-1"><div className="text-muted-foreground">Sniper</div><div className="font-mono font-semibold">{o.entrySniperScore}</div></div>
                      </div>
                      {mult < 1 && (
                        <div className="text-[10px] text-muted-foreground italic" data-testid={`scanner-conf-note-${o.symbol}`}>
                          Score adjusted for cohesion
                        </div>
                      )}
                    </>
                  );
                })()}
                <div className="text-[10px] text-muted-foreground" data-testid={`scanner-rank-basis-${o.symbol}-${o.timeframe}`} data-rank-basis={o.rankBasis ?? "unmeasured_raw_order"}>
                  {rankBasisText(o.rankBasis, o.rankLabel)}
                </div>
                {(() => {
                  const cov = coverageFor(snapshotInfo?.timeframeCoverage, o.symbol, o.timeframe);
                  if (!cov || !cov.fallback) return null;
                  return (
                    <div className="text-[10px] text-amber-400" data-testid={`scanner-tf-fallback-${o.symbol}-${o.timeframe}`}>
                      {cov.label}
                    </div>
                  );
                })()}
                <div className="text-xs flex items-center justify-between gap-2">
                  <span><span className="text-muted-foreground">Setup:</span> {o.setupType}</span>
                  {!chip.withheld && (o.recommendedAction === "BUY" || o.recommendedAction === "SELL") && <SetupQualityBadge symbol={o.symbol} side={o.recommendedAction === "SELL" ? "sell" : "buy"} />}
                </div>
                {!chip.withheld && <div className="text-xs text-muted-foreground italic">"{o.reasonForTrade}"</div>}
                {o.reasonToAvoid && <div className="text-xs text-rose-400">⚠ {o.reasonToAvoid}</div>}
                <ScannerSpreadLine o={o} />
                {chip.withheld ? (
                  // Eleanor's Setup Reason explains the raw BUY / SELL action. Under
                  // a withheld final read it would describe a buy or sell setup
                  // beside "No trade", so the final read's own reasons show here.
                  <div
                    className="rounded border border-slate-500/40 bg-slate-500/5 p-2 text-[11px] leading-snug space-y-1"
                    data-testid={`scanner-final-read-note-${o.symbol}`}
                  >
                    <div>
                      {chip.text}
                    </div>
                    {(() => {
                      const reasons = scannerFinalReadReasons(o.finalRead);
                      return reasons.length > 0 ? (
                        <ul className="list-disc pl-4 text-muted-foreground">
                          {reasons.map((r, idx) => <li key={idx}>{r}</li>)}
                        </ul>
                      ) : (
                        <div className="text-muted-foreground">The server did not send a reason with this final read.</div>
                      );
                    })()}
                  </div>
                ) : (
                  <EleanorSetupReason
                    signal={{
                      symbol: o.symbol, timeframe: o.timeframe,
                      recommendedAction: o.recommendedAction, bias: o.bias,
                      confidenceScore: o.confidenceScore, riskScore: o.riskScore,
                      entrySniperScore: o.entrySniperScore, reasonForTrade: o.reasonForTrade,
                      reasonToAvoid: o.reasonToAvoid, setupType: o.setupType,
                      entry: o.entry, stopLoss: o.stopLoss, takeProfit: o.takeProfit,
                      statusBadge: o.statusBadge,
                    }}
                    dense
                  />
                )}
                {o.timingContext && (
                  <ScannerTimingBadges ctx={o.timingContext} isGold={isGoldMode(o.symbol)} rowTimeframe={o.timeframe} />
                )}
                <div className="grid grid-cols-3 gap-1 pt-2 border-t">
                  <Button
                    size="sm"
                    className="h-9 text-sm font-bold bg-emerald-600 hover:bg-emerald-500 text-white"
                    onClick={() => {
                      // PART B — Scanner.openTradeModal timing.
                      // Target: modal visible <250ms. The end mark fires
                      // from ScannerTradeModal once its shell renders.
                      const tid = markActionStart("scanner.openTradeModal", { page: "market-scanner" });
                      if (!err && canUseScannerOpportunity(o, Date.now())) setTradeTarget({ opp: o, side: "BUY" });
                      markUiFeedback(tid);
                      // End is captured in the same microtask so we
                      // measure the synchronous click→state-set cost.
                      // Modal mount cost is measured separately.
                      markActionEnd(tid);
                    }}
                    data-testid={`scanner-buy-${o.symbol}`}
                  >BUY</Button>
                  <Button
                    size="sm"
                    className="h-9 text-sm font-bold bg-rose-600 hover:bg-rose-500 text-white"
                    onClick={() => {
                      const tid = markActionStart("scanner.openTradeModal", { page: "market-scanner" });
                      if (!err && canUseScannerOpportunity(o, Date.now())) setTradeTarget({ opp: o, side: "SELL" });
                      markUiFeedback(tid);
                      markActionEnd(tid);
                    }}
                    data-testid={`scanner-sell-${o.symbol}`}
                  >SELL</Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-9 text-xs"
                    onClick={() => { if (!err && canUseScannerOpportunity(o, Date.now())) setTradeTarget({ opp: o, side: o.recommendedAction === "SELL" ? "SELL" : "BUY" }); }}
                  >
                    <Sliders className="h-3 w-3 mr-1" />Trade Setup
                  </Button>
                </div>
                <div className="flex flex-wrap gap-1 pt-1">
                  {realIsAdmin && (
                    <>
                      <Link href={`/trade-grader?symbol=${o.symbol}`}><Button size="sm" variant="ghost" className="h-6 px-2 text-xs">Grade</Button></Link>
                      <Link href={`/market-replay?symbol=${o.symbol}`}><Button size="sm" variant="ghost" className="h-6 px-2 text-xs">Replay</Button></Link>
                      <Link href="/testing-lab"><Button size="sm" variant="ghost" className="h-6 px-2 text-xs">Backtest</Button></Link>
                    </>
                  )}
                  <Button size="sm" variant="ghost" className="h-6 px-2 text-xs ml-auto" onClick={() => sendToIntent(o)}><Send className="h-3 w-3 mr-1" />Live Intent</Button>
                </div>
              </CardContent>
            </Card>
            );
          })())}
        </div>
        </>
      )}
    </div>
  );

  const symbolsTab = (
    <div className="space-y-3" data-testid="symbols-tab-content">
      <SymbolExplorer
        activeSymbol={symbolsTabActive}
        onSelect={(canonical) => setChartSymbol(canonical)}
        scopeNote="Pick one to update Focus, the chart, and the trade ticket everywhere."
      />
    </div>
  );

  const broadScanTab = (
    <div className="space-y-4">
      <Card className="rounded-2xl border-border bg-card">
        <CardHeader className="pb-2">
          <CardTitle className="text-base flex items-center gap-2.5">
            <span className="grid h-9 w-9 place-items-center rounded-xl bg-primary/15 text-primary ring-1 ring-primary/25">
              <Radar className="h-[18px] w-[18px]" />
            </span>
            Broad Scan
          </CardTitle>
        </CardHeader>
        <CardContent className="p-3 pt-0 flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2">
            <span className="text-xs uppercase tracking-wider text-txt-muted">Scan Universe</span>
            <Select value={universe} onValueChange={(v) => void changeUniverse(v as UniverseId)}>
              <SelectTrigger className="w-full sm:w-[200px] h-9 min-w-0" data-testid="scanner-universe-select">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {universes.length === 0
                  ? <SelectItem value="all">All Markets</SelectItem>
                  : universes.map((u) => (
                      <SelectItem key={u.id} value={u.id}>
                        {u.label}{!u.available ? " · feed required" : ` · ${u.symbols.length}`}
                      </SelectItem>
                    ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2 ml-auto">
            <Button
              size="sm"
              variant="outline"
              onClick={scan}
              disabled={busy || !universeAvailable || scanCoolingDown}
              data-testid="scanner-btn-scan"
            >
              <RefreshCw className="h-4 w-4 mr-1" />
              {scanCoolingDown ? `Scan again in ${cooldownSecs}s` : "Scan"}
            </Button>
            {/* Operator auto-scan engine state — a fact about the scan engine,
                not about the selected market, so it lives beside its controls.
                Shown only once /api/market-scanner/status has answered and the
                last poll did not fail; never inferred from a missing status. */}
            {status != null && typeof status.running === "boolean" && !err && (
              <span className="text-xs text-muted-foreground" data-testid="scanner-autoscan-state">
                {status.running ? "Auto-scan on" : "Auto-scan off"}
              </span>
            )}
            {realIsAdmin ? (
              status?.running
                ? <Button size="sm" variant="outline" onClick={stop} disabled={busy} data-testid="scanner-btn-stop"><Square className="h-4 w-4 mr-1" />Stop</Button>
                : <Button size="sm" className="bg-primary text-white hover:bg-primary/90" onClick={start} disabled={busy || !universeAvailable} data-testid="scanner-btn-start"><Play className="h-4 w-4 mr-1" />Start Auto Scan</Button>
            ) : (
              // Start/Stop drive the operator-controlled engine (admin-gated on
              // the server). For non-admins we render a disabled control with an
              // honest reason rather than letting it silently 403.
              <span className="flex items-center gap-2" title="Scanner engine is operator-controlled — results refresh automatically">
                <Button size="sm" variant="outline" disabled data-testid="scanner-btn-start-disabled"><Play className="h-4 w-4 mr-1" />Start Auto Scan</Button>
                <span className="text-xs text-muted-foreground hidden sm:inline">Operator-controlled — results refresh automatically</span>
              </span>
            )}
          </div>
        </CardContent>
      </Card>

      <PageTabs label="Scan results" defaultTab="results" tabs={[
        { id: "results", label: "Results", content: resultsBlock },
        { id: "map", label: "Opportunity map", content: <BroadScanOpportunityMap
          marketGroup={opportunityMapGroup(universe)}
          selectedSymbol={symbolsTabActive}
          onPick={handleSymbolPick}
          onScanned={setMapScanned}
        />, keepMounted: true },
      ]} />

      {activeUniverse && activeUniverse.symbols.length > 0 && (
        <CollapsibleSection
          title={`Scan universe symbols (${activeUniverse.symbols.length})`}
          description={`${activeUniverse.label} — markets included in this selected view.`}
          storageKey="scanner.universeSymbols"
          testId="scanner-universe-symbols"
        >
          <div className="flex flex-wrap gap-1 text-xs">
            {activeUniverse.symbols.map((s) => (
              <Badge key={s} variant="outline" className="font-mono">{s}</Badge>
            ))}
          </div>
        </CollapsibleSection>
      )}

      {status?.feedNote && (
        <CompactAlert
          tone="info"
          title="Feed status"
          description={status.feedNote}
          testId="scanner-feed-note"
        />
      )}

    </div>
  );

  return (
    // The Eleanor Chart Read store is page-scoped (Task #600): the header strip's
    // Eleanor cell, the chart panel's read, and any scalp-card reads all share ONE
    // server read keyed by symbol+timeframe so they can never disagree.
    <EleanorReadStoreProvider>
    <SelectedActionStoreProvider>
    {/* Keep the last result card clear of the fixed mobile bottom nav (h-14) and
        the floating Eleanor orb (bottom-20 right-4 on mobile); add the device
        safe-area inset so content is not hidden behind a home indicator. */}
    <div className="scanner-workspace mx-auto w-full max-w-[1200px] space-y-4 pt-1 sm:pt-2 pb-[calc(8rem+env(safe-area-inset-bottom))] md:pb-6">

      {err && (
        <CompactAlert
          tone="danger"
          title="Scanner error"
          description={err}
          testId="scanner-error"
          rightSlot={
            <Button
              size="sm"
              variant="outline"
              onClick={retryNow}
              disabled={retrying}
              data-testid="scanner-error-retry"
              className="h-6 shrink-0 px-2 text-xs"
            >
              <RefreshCw className={`h-3 w-3 mr-1${retrying ? " animate-spin" : ""}`} />
              {retrying ? "Retrying…" : "Retry now"}
            </Button>
          }
        />
      )}

      <PageTabs
        className="scanner-desk-tabs"
        label="Chart workspace"
        defaultTab="chart"
        variant="pill"
        tabs={[
          { id: "chart", label: "Chart", keepMounted: true, content: <SectionErrorBoundary section="Chart"><StableScannerChart compactWorkspace /></SectionErrorBoundary> },
          { id: "symbols", label: "Symbols", content: <SectionErrorBoundary section="Symbols">{symbolsTab}</SectionErrorBoundary> },
          { id: "broad-scan", label: "Scan", content: <SectionErrorBoundary section="Broad Scan">{broadScanTab}</SectionErrorBoundary> },
          { id: "focus", label: "Analysis", content: <SectionErrorBoundary section="Focus">{focusTab}</SectionErrorBoundary> },
          { id: "scalp-builder", label: "Scalp", content: <SectionErrorBoundary section="Scalp Builder">{scalpBuilderTab}</SectionErrorBoundary> },
          { id: "health", label: "Health", content: <SectionErrorBoundary section="Trade Health">
            <ScannerHeaderSummary waitRows={err ? [] : opps.filter(row => canUseScannerOpportunity(row, snapshotClock) && row.finalRead?.label === "WAIT_FOR_CONFIRMATION")} />
            <PageTabs label="Health reports" tabs={[
              { id: "trade-health", label: "Trade health", content: <TradeHealthPanel chartSymbol={chartSym} /> },
              { id: "data-health", label: "Data health", content: <ScannerDataHealthPanel /> },
            ]} />
          </SectionErrorBoundary> },
          { id: "activity", label: "Activity", content: <SectionErrorBoundary section="Scanner activity">
            <PageTabs label="Scanner activity" tabs={[
              { id: "trades", label: "Recent trades", content: <RecentScannerTrades /> },
              { id: "accuracy", label: "Probability accuracy", content: <CalibrationReliabilityCard /> },
            ]} />
          </SectionErrorBoundary> },
        ]}
      />

      {tradeTarget && currentTradeRow && (
        <SectionErrorBoundary section="Trade ticket">
        <ScannerTradeModal
          open={!!tradeTarget}
          onClose={() => setTradeTarget(null)}
          signal={{
            symbol: currentTradeRow.symbol, timeframe: currentTradeRow.timeframe,
            recommendedAction: currentTradeRow.recommendedAction, bias: currentTradeRow.bias,
            confidenceScore: currentTradeRow.confidenceScore, riskScore: currentTradeRow.riskScore,
            calibration: currentTradeRow.calibration ?? null,
            entrySniperScore: currentTradeRow.entrySniperScore,
            reasonForTrade: currentTradeRow.reasonForTrade, reasonToAvoid: currentTradeRow.reasonToAvoid,
            setupType: currentTradeRow.setupType,
            entry: currentTradeRow.entry, stopLoss: currentTradeRow.stopLoss, takeProfit: currentTradeRow.takeProfit,
            statusBadge: currentTradeRow.statusBadge,
          }}
          // The card withheld the raw action under the server's final read
          // ("No trade" / "Avoid for now"); the ticket's Summary shows the
          // same note instead of explaining a buy or sell setup. Display only:
          // the signal above (what an order records) is unchanged.
          setupReasonWithheld={scannerSetupReasonWithheld(
            scannerResultActionChip(currentTradeRow.recommendedAction, currentTradeRow.finalRead?.label),
            currentTradeRow.finalRead,
          )}
          defaultSide={tradeTarget.side}
        />
        </SectionErrorBoundary>
      )}

      {scalpTrade && (
        <SectionErrorBoundary section="Scalp trade ticket">
        <ScannerTradeModal
          open={!!scalpTrade}
          onClose={() => setScalpTrade(null)}
          signal={scalpResultToSignal(scalpTrade.result)}
          defaultSide={scalpTrade.side}
        />
        </SectionErrorBoundary>
      )}
    </div>
    </SelectedActionStoreProvider>
    </EleanorReadStoreProvider>
  );
}
