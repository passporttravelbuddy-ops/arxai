import { useEffect, useMemo, useRef, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { Sparkles, RefreshCw, BarChart3, Settings, X, ShieldAlert } from "lucide-react";
import { PositionMiniChart, type Candle } from "./PositionMiniChart";
import { setChartSymbol } from "@/lib/use-chart-symbol";
import {
  type FeedStatus,
  type ChartDisplayStatus,
  resolveDisplayStatus,
} from "@/lib/chart-display-status";
import { useAssistantName } from "@/lib/assistant-name";
import { openAssistantWithPrompt } from "@/lib/assistantPanelBus";

const BASE = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");
const u = (p: string) => `${BASE}${p}`;

export type UnifiedPosition = {
  scope: "demo" | "live";
  /** LIVE: the stored row; a broker ticket alone can be on two accounts. */
  positionRowId?: number;
  brokerTicket: string | null;
  symbol: string | null;
  side: "BUY" | "SELL" | null;
  lotSize: number | null;
  entryPrice: number | null;
  currentPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  floatingPnl: number | null;
  openedAt: string | null;
  sourceCommandId: string | null;
  accountMode: "DEMO" | "LIVE";
  source: string;
  /** When the bridge last reported this row (server: last_synced_at / mt5_state.lastSyncAt). */
  observedAt?: string | null;
  /** Server's absolute verdict on observedAt. Absent (older server) = unknown. */
  freshness?: "FRESH" | "STALE" | "MISSING";
};

function fmtAgeShort(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m ago`;
}

/**
 * How long a bridge report counts as current. Mirrors the server's
 * UNIFIED_POSITION_FRESH_MS (api-server routes/mePositionsUnified.ts). The
 * server's FRESH verdict is only true when it was built; the client re-checks
 * the report age against the same window so a verdict cached across failed
 * polls is downgraded, never kept forever.
 */
export const POSITION_REPORT_FRESH_MS = 30_000;

/**
 * Wall clock that re-renders the caller every `intervalMs`, so report ages
 * ("3s ago") and the freshness re-check keep moving even when no new data
 * arrives (for example while the positions poll keeps failing).
 */
export function useNowMs(intervalMs = 1000): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
  return nowMs;
}

export interface PositionReportState {
  /** True only when the server marked the row FRESH and the report is still within POSITION_REPORT_FRESH_MS. */
  confirmed: boolean;
  /** Status field text. */
  status: string;
  /** "Last reported" field text. */
  lastReported: string;
}

/**
 * When the positions answer behind a row was built and received. observedAt
 * and the FRESH verdict are on the server's clock; this browser's clock can be
 * off by minutes. A report's age is computed one clock at a time: its age on
 * the server when the answer was built (serverNowMs − observedAt) plus the
 * time since the answer arrived here (nowMs − receivedAtMs).
 */
export interface PositionReportClock {
  /**
   * Browser time (Date.now()) when the positions answer arrived. A caller may
   * pass the time its request was sent instead: that counts the server's work
   * and the transfer after its generatedAt, so the age is never understated.
   */
  receivedAtMs: number;
  /** Server time the answer was built (its generatedAt); null when the server did not send one. */
  serverNowMs: number | null;
}

// What the side card may say about whether this position is open right now.
// The feed lists rows that passed the open-exposure predicate; "open now" is
// only asserted when the bridge reported the row recently (server FRESH) AND
// that report is still recent now — the client may only downgrade the server.
// Callers that hold the answer's clock pass it; without it the report time is
// compared with this browser's clock, which is only right when the clocks agree.
export function positionReportState(
  p: Pick<UnifiedPosition, "observedAt" | "freshness">,
  nowMs = Date.now(),
  clock?: PositionReportClock,
): PositionReportState {
  const observedMs = p.observedAt ? new Date(p.observedAt).getTime() : NaN;
  if (!Number.isFinite(observedMs)) {
    return { confirmed: false, status: "Unconfirmed — no bridge report time", lastReported: "Not reported" };
  }
  const at = new Date(observedMs).toLocaleTimeString();
  const serverNowMs = clock?.serverNowMs;
  const sinceAnswerMs = clock ? Math.max(0, nowMs - clock.receivedAtMs) : 0;
  // Age of the report now, or null when it cannot be computed on one clock.
  const ageMs = !clock
    ? nowMs - observedMs
    : serverNowMs != null && Number.isFinite(serverNowMs)
      ? Math.max(0, serverNowMs - observedMs) + sinceAnswerMs
      : null;
  if (ageMs == null) {
    // The answer carried no server time: the FRESH verdict holds for the
    // freshness window from when it arrived, and no age is shown.
    if (p.freshness === "FRESH" && sinceAnswerMs <= POSITION_REPORT_FRESH_MS) {
      return { confirmed: true, status: "Open — reported by bridge", lastReported: at };
    }
    return { confirmed: false, status: `Unconfirmed — last reported at ${at}`, lastReported: at };
  }
  const lastReported = `${at} (${fmtAgeShort(ageMs)})`;
  if (p.freshness === "FRESH" && ageMs <= POSITION_REPORT_FRESH_MS) {
    return { confirmed: true, status: "Open — reported by bridge", lastReported };
  }
  return { confirmed: false, status: `Unconfirmed — last reported ${fmtAgeShort(ageMs)}`, lastReported };
}

interface Props {
  position: UnifiedPosition;
  /** When the answer holding this position was built and received; see PositionReportClock. */
  reportClock?: PositionReportClock;
  onClose?: () => void;
  onModifySLTP?: (pos: UnifiedPosition) => void;
  onCloseTrade?: (pos: UnifiedPosition) => void;
}

// REFRESH_THROTTLE_MS — refresh-analysis button is throttled to one click per
// REFRESH_THROTTLE_MS so the user can't spam the AI/backend.
const REFRESH_THROTTLE_MS = 8000;

function formatMoney(v: number | null): string {
  if (v == null) return "—";
  return (v >= 0 ? "+" : "") + v.toFixed(2);
}

// ISO-4217 fiat allowlist — mirrors api-server lib/mt5/contractSize.ts
// FIAT_CODES. Metals (XAU/XAG), crypto and index tickers are deliberately
// absent so they never inherit the 100,000-unit FX lot.
const FIAT_CODES: ReadonlySet<string> = new Set([
  "USD", "EUR", "GBP", "JPY", "AUD", "NZD", "CAD", "CHF", "SEK", "NOK", "DKK",
  "SGD", "HKD", "ZAR", "MXN", "PLN", "TRY", "CZK", "HUF", "CNH", "CNY", "RUB",
  "INR", "THB", "ILS", "KRW",
]);
const FX_STANDARD_LOT_UNITS = 100_000;

function splitForexPair(symbol: string): { base: string; quote: string } | null {
  const m = /^([A-Z]{3})([A-Z]{3})([._-][A-Z0-9]+)?$/.exec(symbol.trim().toUpperCase());
  if (!m) return null;
  const base = m[1]!;
  const quote = m[2]!;
  if (!FIAT_CODES.has(base) || !FIAT_CODES.has(quote)) return null;
  return { base, quote };
}

export interface PositionRiskEstimate {
  /** Text shown in the "Risk est." field. "—" when it cannot be estimated. */
  text: string;
  /** Plain-English basis / reason, shown as the field's tooltip. */
  basis: string;
}

/**
 * Stop-loss risk estimate for the side card. The amount depends on the
 * instrument's contract size and the quote currency, which this feed does not
 * carry. We only estimate where the size is a known convention — a spot FX
 * pair (both halves fiat) uses the standard 100,000-unit lot — and we state the
 * amount in the pair's QUOTE currency (a USDJPY risk is yen, not dollars).
 * Metals, indices, synthetics and crypto get no figure rather than a guessed
 * one (the server's contractSize.ts refuses to guess for them too).
 */
export function estimatePositionRisk(
  symbol: string | null,
  entry: number | null,
  stopLoss: number | null,
  lotSize: number | null,
): PositionRiskEstimate {
  if (entry == null || stopLoss == null || lotSize == null || !symbol) {
    return { text: "—", basis: "Needs entry, stop loss and lot size." };
  }
  const pair = splitForexPair(symbol);
  if (!pair) {
    return {
      text: "—",
      basis: `Contract size for ${symbol} is not reported by the broker on this feed, so the stop-loss risk cannot be estimated here.`,
    };
  }
  const amount = Math.abs(entry - stopLoss) * lotSize * FX_STANDARD_LOT_UNITS;
  if (!Number.isFinite(amount)) return { text: "—", basis: "Prices are not valid numbers." };
  const text = pair.quote === "USD" ? `$${amount.toFixed(2)}` : `${amount.toFixed(2)} ${pair.quote}`;
  return {
    text,
    basis: `Estimate: |entry − stop| × ${lotSize} lot × ${FX_STANDARD_LOT_UNITS.toLocaleString()} units (standard FX lot), in ${pair.quote}. Not converted to your account currency.`,
  };
}

function calcRR(side: "BUY" | "SELL" | null, entry: number | null, sl: number | null, tp: number | null): string {
  if (!side || entry == null || sl == null || tp == null) return "—";
  const risk = Math.abs(entry - sl);
  const reward = Math.abs(tp - entry);
  if (risk <= 0) return "—";
  return `1 : ${(reward / risk).toFixed(2)}`;
}

export function PositionSideCard({ position: p, reportClock, onClose, onModifySLTP, onCloseTrade }: Props) {
  const [candles, setCandles] = useState<Candle[]>([]);
  const [feedStatus, setFeedStatus] = useState<FeedStatus | null>(null);
  const [candleError, setCandleError] = useState<string | null>(null);
  const [analysisAt, setAnalysisAt] = useState<Date | null>(null);
  const lastRefreshRef = useRef<number>(0);
  const { toast } = useToast();
  const { name } = useAssistantName();

  // Fetch candles for the position's symbol. Re-pointed at /api/chart/candles
  // (Task #349) so the mini chart gets the SAME honest { candles, feedStatus }
  // truth contract the Scanner uses — never a bare array that hides feed state.
  useEffect(() => {
    if (!p.symbol) return;
    let cancelled = false;
    setCandleError(null);
    setFeedStatus(null);
    fetch(u(`/api/chart/candles?symbol=${encodeURIComponent(p.symbol)}&timeframe=M15&limit=100`), { credentials: "include" })
      .then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
      .then((data: unknown) => {
        if (cancelled) return;
        const obj = data as Record<string, unknown> | null;
        const arr = Array.isArray(data) ? data : (obj?.candles as unknown[] | undefined) ?? [];
        const mapped: Candle[] = (arr as Array<Record<string, unknown>>).map((c) => ({
          time: typeof c.time === "number" ? c.time : new Date(String(c.time ?? c.timestamp ?? "")).getTime(),
          open: Number(c.open ?? 0), high: Number(c.high ?? 0),
          low: Number(c.low ?? 0), close: Number(c.close ?? 0),
        })).filter((c) => Number.isFinite(c.time) && c.open > 0);
        setCandles(mapped);
        // Capture feedStatus from the rich response; null on a bare-array
        // fallback (resolveDisplayStatus degrades null to a safe non-LIVE state).
        setFeedStatus((obj?.feedStatus as FeedStatus | undefined) ?? null);
      })
      .catch((e: Error) => { if (!cancelled) { setCandleError(e.message); setFeedStatus(null); } });
    return () => { cancelled = true; };
  }, [p.symbol, analysisAt]);

  // Resolve the honest display status identically to the Scanner.
  const displayStatus: ChartDisplayStatus = resolveDisplayStatus(feedStatus, candles.length > 0);

  const risk = useMemo(
    () => estimatePositionRisk(p.symbol, p.entryPrice, p.stopLoss, p.lotSize),
    [p.symbol, p.entryPrice, p.stopLoss, p.lotSize],
  );

  const rr = useMemo(() => calcRR(p.side, p.entryPrice, p.stopLoss, p.takeProfit), [p.side, p.entryPrice, p.stopLoss, p.takeProfit]);

  const openedAtLabel = p.openedAt ? new Date(p.openedAt).toLocaleString() : "—";
  const nowMs = useNowMs();
  const report = positionReportState(p, nowMs, reportClock);
  const isLive = p.accountMode === "LIVE";

  const handleRefreshAnalysis = () => {
    const now = Date.now();
    if (now - lastRefreshRef.current < REFRESH_THROTTLE_MS) {
      toast({ title: "Please wait", description: `Refresh is throttled to once every ${Math.round(REFRESH_THROTTLE_MS / 1000)}s.` });
      return;
    }
    lastRefreshRef.current = now;
    setAnalysisAt(new Date());
    toast({ title: "Analysis refreshed", description: "Pulled fresh candles and re-rendered the chart preview." });
  };

  // Ask Eleanor — opens the assistant chat panel with the trade context typed in.
  // The panel's own conversation and stream reader handle the turn, so this
  // card no longer opens a new conversation per click or parses the SSE
  // stream itself. Explanation only: the analyst chat has no order tools.
  const handleAskEleanor = () => {
    const seedText = `I have an open ${p.accountMode.toLowerCase()} ${p.side ?? ""} position on ${p.symbol ?? ""} (ticket ${p.brokerTicket ?? "?"}). Entry ${p.entryPrice}, current ${p.currentPrice}, SL ${p.stopLoss}, TP ${p.takeProfit}, lot ${p.lotSize}, floating P/L ${p.floatingPnl}. Please explain in plain English how this trade is behaving right now and whether it still matches the original setup. Explanation only — don't place or change any trade.`;
    openAssistantWithPrompt(seedText);
  };

  const handleViewFullChart = () => {
    if (!p.symbol) return;
    const tvSymbol = p.symbol.length === 6 && /^[A-Z]{6}$/.test(p.symbol) ? `FX:${p.symbol}` : p.symbol;
    setChartSymbol(tvSymbol);
    toast({ title: "Chart symbol updated", description: `Main chart switched to ${tvSymbol}.` });
  };

  return (
    <Card data-testid="position-side-card" className="border-zinc-800 bg-zinc-950/50">
      <CardHeader className="py-3">
        <CardTitle className="flex items-center justify-between gap-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span data-testid="text-position-symbol" className="text-base font-semibold text-zinc-100">{p.symbol ?? "—"}</span>
            <Badge variant={p.side === "BUY" ? "default" : "destructive"} data-testid="badge-position-side">{p.side ?? "—"}</Badge>
            <Badge variant="outline" data-testid="badge-account-mode" className={isLive ? "border-rose-500/40 text-rose-200" : "border-emerald-500/40 text-emerald-200"}>
              {p.accountMode}
            </Badge>
            <Badge variant="outline" className="text-[10px]" data-testid="badge-position-source">{p.source}</Badge>
          </div>
          {onClose && (
            <Button size="sm" variant="ghost" onClick={onClose} data-testid="btn-close-side-card">
              <X className="h-4 w-4" />
            </Button>
          )}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <PositionMiniChart
          symbol={p.symbol ?? ""}
          side={p.side ?? "BUY"}
          entryPrice={p.entryPrice ?? 0}
          currentPrice={p.currentPrice}
          stopLoss={p.stopLoss}
          takeProfit={p.takeProfit}
          candles={candles}
          displayStatus={displayStatus}
          height={220}
        />
        {candleError && (
          <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-xs text-amber-200">
            Chart preview couldn't load: {candleError}
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 text-xs">
          <Field label="Ticket" testid="text-position-ticket" value={p.brokerTicket ?? "—"} />
          <Field label="Lot size" testid="text-position-lot" value={p.lotSize?.toString() ?? "—"} />
          <Field label="Entry" testid="text-position-entry" value={p.entryPrice?.toString() ?? "—"} />
          <Field label={report.confirmed ? "Current" : "Last reported price"} testid="text-position-current" value={p.currentPrice?.toString() ?? "—"} />
          <Field label="Stop loss" testid="text-position-sl" value={p.stopLoss?.toString() ?? "—"} />
          <Field label="Take profit" testid="text-position-tp" value={p.takeProfit?.toString() ?? "—"} />
          <Field label={report.confirmed ? "Floating P/L" : "Last reported P/L"} testid="text-position-pnl" value={formatMoney(p.floatingPnl)}
            valueClass={p.floatingPnl == null ? "text-zinc-400" : p.floatingPnl >= 0 ? "text-emerald-300" : "text-rose-300"} />
          <Field label="Risk est." testid="text-position-risk" value={risk.text} title={risk.basis} />
          <Field label="R : R" testid="text-position-rr" value={rr} />
          {/* The unified feed carries no order type, so none is invented from the side. */}
          <Field label="Order type" testid="text-position-ordertype" value="Not reported"
            valueClass="text-zinc-400" title="The positions feed does not carry the order type that opened this position." />
          <Field label="Last reported" testid="text-position-last-reported" value={report.lastReported}
            valueClass={report.confirmed ? undefined : "text-amber-300"} />
          <Field label="Open time" testid="text-position-opentime" value={openedAtLabel} />
          <Field label="Status" testid="text-position-status" value={report.status}
            valueClass={report.confirmed ? undefined : "text-amber-300"} />
        </div>

        {isLive && (
          <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/5 p-2 text-[11px] text-amber-200">
            <ShieldAlert className="mt-0.5 h-3 w-3 shrink-0" />
            <span>Live position. Every close or SL/TP edit goes through the full Phase B safety pipeline — nothing fires automatically.</span>
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          <Button size="sm" variant="default" onClick={handleAskEleanor} data-testid="btn-ask-eleanor">
            <Sparkles className="mr-1 h-3 w-3" /> Ask {name}
          </Button>
          <Button size="sm" variant="secondary" onClick={handleRefreshAnalysis} data-testid="btn-refresh-analysis">
            <RefreshCw className="mr-1 h-3 w-3" /> Refresh analysis
          </Button>
          <Button size="sm" variant="outline" onClick={handleViewFullChart} data-testid="btn-view-full-chart">
            <BarChart3 className="mr-1 h-3 w-3" /> View full chart
          </Button>
          <Button size="sm" variant="outline" onClick={() => onModifySLTP?.(p)}
            disabled={!isLive || !onModifySLTP} data-testid="btn-modify-sltp"
            title={!isLive ? "SL/TP editing is available for live positions only" : ""}>
            <Settings className="mr-1 h-3 w-3" /> Edit SL/TP
          </Button>
          <Button size="sm" variant="destructive" onClick={() => onCloseTrade?.(p)}
            disabled={!isLive || !onCloseTrade} data-testid="btn-close-position"
            title={!isLive ? "Close action runs through the live safety pipeline; demo positions are managed in MT5" : ""}>
            <X className="mr-1 h-3 w-3" /> Close position
          </Button>
        </div>

      </CardContent>
    </Card>
  );
}

function Field({ label, value, testid, valueClass, title }: { label: string; value: string; testid: string; valueClass?: string; title?: string }) {
  return (
    <div className="rounded-md border border-zinc-800 bg-zinc-900/40 p-2" title={title}>
      <div className="text-[10px] uppercase tracking-wide text-zinc-500">{label}</div>
      <div data-testid={testid} className={`text-xs font-mono ${valueClass ?? "text-zinc-100"}`}>{value}</div>
    </div>
  );
}

export default PositionSideCard;
