// LiveTradeTicket — TWO modes inside one component (no duplicate pages):
//
//   • Standard mode (one-click OFF) — keeps the original modal with the
//     red "LIVE TRADE — REAL MONEY CAN BE LOST" header, the
//     "I confirm this live order" checkbox, the required stop-loss
//     validation, and the explicit Submit button. Unchanged behaviour
//     for users who have NOT opted in to one-click.
//
//   • One-Click mode (one-click ON + master-live access PASS) — renders
//     a compact terminal-style fast-trade panel: BUY / SELL big buttons,
//     OPTIONAL SL / TP, no confirmation checkbox, no warning modal,
//     status badge at the top. Tapping BUY or SELL fires
//     POST /api/me/one-click/submit-live immediately. Every server gate
//     (master-live access, 16-gate Phase B, max-lot, daily loss, kill
//     switch, server master switch) still runs end-to-end.
//
// SAFETY: hiding UI never removes server gates. If
// `userOneClickSettings.allowOrdersWithoutStopLoss = true` and SL is
// blank, the server attaches an explicit per-draft override that the
// pipeline + 16-gate evaluator honour. Otherwise the gate still blocks
// with MISSING_STOP_LOSS.
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { AlertTriangle, ArrowDownCircle, ArrowUpCircle, Zap } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { MasterLiveAccessTicketBlock, useMasterLiveAccess } from "@/components/live/MasterLiveAccessGuard";
import { TradabilityBadge } from "@/components/live/TradabilityBadge";
import { useTradability } from "@/lib/useTradability";
import { humanizeReason } from "@/lib/humanize";
import { useAssistantName } from "@/lib/assistant-name";
import { RejectionDisplay } from "@/components/live/RejectionDisplay";
import { executeInstantTrade } from "@/lib/instantTradeRouter";
import { BROKER_CLOCK_UNKNOWN_HINT, useBrokerClockOffset } from "@/hooks/useBrokerClockOffset";
import { expirationIso, orderTypeInfo, parseNum, validateTicket, type ExpirationChoice } from "@/lib/orderTicketRules";
import { EventImpactBadge } from "@/components/news/EventImpactBadge";

const BASE = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");

const ORDER_TYPES = [
  "MARKET_BUY", "MARKET_SELL",
  "BUY_LIMIT", "SELL_LIMIT",
  "BUY_STOP", "SELL_STOP",
  "BUY_STOP_LIMIT", "SELL_STOP_LIMIT",
] as const;
type OT = (typeof ORDER_TYPES)[number];
const sideOf = (t: OT): "BUY" | "SELL" => t.startsWith("BUY") || t === "MARKET_BUY" ? "BUY" : "SELL";
const isMarket = (t: OT) => t === "MARKET_BUY" || t === "MARKET_SELL";

type OneClickSettings = {
  liveOneClickEnabled?: boolean;
  // Task #353 — armed one-click: true when the user has armed the fast-trade
  // path via MT5 Setup. When armed OR liveOneClickEnabled, the trade ticket
  // renders the fast-trade panel (no extra confirmation step).
  oneClickArmed?: boolean;
  canEnableLive?: boolean;
  defaultSymbol?: string;
  defaultVolume?: number;
  defaultOrderType?: string;
  allowOrdersWithoutStopLoss?: boolean;
  reduceOnlyCloseAllowed?: boolean;
};

type ArmingResp = {
  arming: {
    isArmed: boolean;
    killSwitchEngaged: boolean;
    maxLotConfirmed: number | null;
    accountNumberConfirmed: string | null;
    brokerServerConfirmed: string | null;
  } | null;
  // Server master switch (ARX_LIVE_BROKER_EXECUTION_ENABLED). When false,
  // every dispatch is refused with LIVE_BLOCKED:LIVE_BROKER_EXECUTION_DISABLED
  // regardless of any other state.
  liveBrokerExecutionEnabled?: boolean;
  // Whether a stop, a closed live venue or a broker operator control holds new live entries.
  liveEntryHold?: { held: boolean; reasons: string[] };
};

type StatusBadge =
  | { label: "LIVE READY"; tone: "ok" }
  | { label: "LIVE DISABLED"; tone: "warn" }
  | { label: "READY TO ARM"; tone: "warn" }
  | { label: "KILL SWITCH ACTIVE"; tone: "danger" }
  | { label: "LIVE PAUSED"; tone: "danger" }
  | { label: "ACCOUNT NOT APPROVED"; tone: "danger" }
  | { label: "ACCESS NOT CHECKED"; tone: "muted" }
  | { label: "STATUS UNKNOWN"; tone: "muted" }
  | { label: "LOADING"; tone: "muted" };

/**
 * True only when the arming read answered: a 2xx body that carries the
 * `arming` key (null = never armed) and a boolean server master switch. A
 * failed or malformed read is unknown — not "not armed" / "switch off".
 */
export function armingReadKnown(r: { isError: boolean; data: unknown }): { arming: boolean; serverSwitch: boolean } {
  const d = r.data as Record<string, unknown> | null | undefined;
  const ok = !r.isError && d != null && typeof d === "object";
  return {
    arming: ok && "arming" in d!,
    serverSwitch: ok && typeof d!.liveBrokerExecutionEnabled === "boolean",
  };
}

export function deriveStatus(args: {
  accessLoaded: boolean;
  canTrade: boolean;
  armingLoaded: boolean;
  armed: boolean;
  killSwitch: boolean;
  liveOneClickEnabled: boolean;
  serverLiveExecutionEnabled: boolean;
  /** liveEntryHold.held from the arming read; undefined = not reported, so never "LIVE READY". */
  entriesHeld?: boolean;
  /** False when the arming read failed: arming / kill switch are unknown. Defaults to true. */
  armingKnown?: boolean;
  /** False when the server master switch was not reported. Defaults to true. */
  serverSwitchKnown?: boolean;
  /** True when the live-access read failed: approval is unknown, not refused. */
  accessError?: boolean;
}): StatusBadge {
  if (!args.accessLoaded || !args.armingLoaded) return { label: "LOADING", tone: "muted" };
  if (!args.canTrade && args.accessError) return { label: "ACCESS NOT CHECKED", tone: "muted" };
  if (!args.canTrade) return { label: "ACCOUNT NOT APPROVED", tone: "danger" };
  // Display only: an unanswered arming / master-switch read is never shown as
  // "READY TO ARM" (a known state). Submit stays disabled either way (armed=false).
  if (args.armingKnown === false || args.serverSwitchKnown === false) return { label: "STATUS UNKNOWN", tone: "muted" };
  if (args.killSwitch) return { label: "KILL SWITCH ACTIVE", tone: "danger" };
  if (args.entriesHeld === true) return { label: "LIVE PAUSED", tone: "danger" };
  // Server master switch off OR user not armed yet → "READY TO ARM"
  // (matches the spec: serverLiveExecutionEnabled=false → READY TO ARM).
  if (!args.serverLiveExecutionEnabled || !args.armed) return { label: "READY TO ARM", tone: "warn" };
  if (!args.liveOneClickEnabled) return { label: "LIVE DISABLED", tone: "warn" };
  if (args.entriesHeld !== false) return { label: "STATUS UNKNOWN", tone: "muted" };
  return { label: "LIVE READY", tone: "ok" };
}

function StatusBadgePill({ s }: { s: StatusBadge }) {
  const cls =
    s.tone === "ok" ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
    : s.tone === "warn" ? "border-amber-500/40 bg-amber-500/10 text-amber-200"
    : s.tone === "danger" ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
    : "border-zinc-700 bg-zinc-900/60 text-zinc-400";
  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-mono uppercase tracking-wide ${cls}`}
      data-testid="badge-live-status"
    >
      {s.label}
    </span>
  );
}

export function LiveTradeTicket({
  open, onOpenChange, defaultSymbol, defaultSide, sourcePage, eleanorExplanationSummary,
  prefillSltp, feedWarning = null,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  defaultSymbol?: string;
  defaultSide?: "BUY" | "SELL";
  sourcePage?: string;
  eleanorExplanationSummary?: string | null;
  // Optional SL/TP prefill from an AI/Eleanor setup-preview "Use this setup". The
  // token forces a re-apply each time the user re-picks a setup. This only
  // pre-fills the editable fields — every Phase B / master / exposure gate still
  // runs server-side on confirm; a prefill can never place an order.
  prefillSltp?: { token: number; stopLoss: number | null; takeProfit: number | null } | null;
  // Optional NON-BLOCKING feed-honesty warning resolved by the caller from
  // shared scanner truth (resolveTradeAffordance). Rendered as an amber notice
  // only — it NEVER disables Confirm or gates the Phase B dispatch.
  feedWarning?: { warningTitle: string; warningDetail: string } | null;
}) {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { name } = useAssistantName();
  // Re-read access each time the ticket is reopened ("Reopen the ticket to retry").
  const access = useMasterLiveAccess({ open });

  const arming = useQuery<ArmingResp>({
    queryKey: ["live", "arming"],
    queryFn: () => fetch(`${BASE}/api/me/live/arming`, { credentials: "include" }).then((r) => r.json()),
    enabled: open, refetchInterval: 10_000,
  });

  // Honor the one-click toggle. When it's ON for live AND the user is
  // admin-approved for master-live, the server can atomize the
  // draft → confirm → dispatch on one round-trip. All Phase B / master /
  // exposure gates still run server-side; one-click only removes the
  // manual UI confirmation step.
  const oneClick = useQuery<OneClickSettings>({
    queryKey: ["one-click", "settings"],
    queryFn: () => fetch(`${BASE}/api/me/one-click`, { credentials: "include" }).then((r) => r.json()),
    enabled: open, refetchInterval: 30_000,
  });
  // Task #353: activate fast-trade panel when EITHER the legacy toggle is ON
  // OR the user has explicitly armed one-click via MT5 Setup. Both paths
  // require canEnableLive (user approved for master-live). All 16 Phase B
  // gates still run server-side on every dispatch.
  const oneClickActive = !!((oneClick.data?.liveOneClickEnabled || oneClick.data?.oneClickArmed) && oneClick.data?.canEnableLive);
  const allowNoSl = !!oneClick.data?.allowOrdersWithoutStopLoss;

  const [orderType, setOrderType] = useState<OT>(defaultSide === "SELL" ? "MARKET_SELL" : "MARKET_BUY");
  const [symbol, setSymbol] = useState(defaultSymbol ?? "EURUSD");
  const [volume, setVolume] = useState("0.01");
  const [stopLoss, setSL] = useState("");
  const [takeProfit, setTP] = useState("");
  // Pending orders (MT5): trigger price, stop-limit leg, expiry. Same rules as
  // the order window (orderTicketRules.validateTicket); the server re-checks.
  const [priceText, setPriceText] = useState("");
  const [stopLimitText, setStopLimitText] = useState("");
  const [expiration, setExpiration] = useState<ExpirationChoice>("GTC");
  const [expiresAt, setExpiresAt] = useState("");
  const [lastResult, setLastResult] = useState<{ status: string; reason: string | null } | null>(null);
  // "Today" ends at the end of the broker's day (own bridge's measured offset).
  const brokerClock = useBrokerClockOffset();

  // Seed defaults from one-click settings when they load (only if user
  // didn't pass an explicit defaultSymbol/defaultSide override).
  useEffect(() => {
    if (open) {
      const oc = oneClick.data;
      const ot: OT =
        defaultSide === "SELL"
          ? "MARKET_SELL"
          : defaultSide === "BUY"
          ? "MARKET_BUY"
          : ((oc?.defaultOrderType as OT) && (ORDER_TYPES as readonly string[]).includes(oc!.defaultOrderType!)
              ? (oc!.defaultOrderType as OT)
              : "MARKET_BUY");
      setOrderType(ot);
      setSymbol(defaultSymbol ?? oc?.defaultSymbol ?? "EURUSD");
      if (typeof oc?.defaultVolume === "number" && oc.defaultVolume > 0) setVolume(String(oc.defaultVolume));
      setLastResult(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, defaultSide, defaultSymbol, oneClick.data?.defaultSymbol, oneClick.data?.defaultVolume, oneClick.data?.defaultOrderType]);

  // Apply a setup-preview SL/TP prefill AFTER the reset effect above (declared
  // later → runs later → wins). Token-keyed so re-picking a setup re-applies.
  // Only sets the editable fields; never bypasses a gate.
  useEffect(() => {
    if (!open || !prefillSltp) return;
    if (prefillSltp.stopLoss != null && Number.isFinite(prefillSltp.stopLoss)) setSL(String(prefillSltp.stopLoss));
    if (prefillSltp.takeProfit != null && Number.isFinite(prefillSltp.takeProfit)) setTP(String(prefillSltp.takeProfit));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, prefillSltp?.token]);

  const armed = !!arming.data?.arming?.isArmed && !arming.data?.arming?.killSwitchEngaged;
  const killSwitch = !!arming.data?.arming?.killSwitchEngaged;

  // OWNER UNRESTRICTED LIVE PROFILE — when assigned, the four app-level
  // caps (symbol, lot, daily-loss, SL/TP) are not enforced on the server
  // for this user. The client mirrors that here: blocking conditions
  // (overLot, missingSL) become warnings instead of submit blockers, so
  // the OWNER can submit any symbol/lot/no-SL trade. EVERY other gate
  // (16-gate evaluator, kill switch, master switch, manual confirmation,
  // audit) still runs server-side.
  const liveProfile = useQuery<{ ok: boolean; isOwnerUnrestricted: boolean; templateName: string | null }>({
    queryKey: ["me", "live", "profile"],
    queryFn: async () => (await fetch(`${BASE}/api/me/live/profile`, { credentials: "include" })).json(),
    staleTime: 30_000,
  });
  const isOwnerUnrestricted = !!liveProfile.data?.isOwnerUnrestricted;
  // Tradability gate — blocks live submit at the UI level for data-only
  // markets (e.g. Deriv synthetics not in the user's allowedSymbols).
  // The server-side 16-gate evaluator (gate 13 SYMBOL_NOT_ALLOWED) is
  // still the authoritative chokepoint; this just prevents a wasted
  // POST and surfaces a friendly reason before the user taps submit.
  const tradability = useTradability(symbol);
  const tradabilityBlocked = tradability.data ? tradability.data.liveExecutionAllowed === false : false;
  const accountInfo = arming.data?.arming;
  const armingKnown = armingReadKnown({ isError: arming.isError, data: arming.data });
  const status = deriveStatus({
    armingKnown: armingKnown.arming,
    serverSwitchKnown: armingKnown.serverSwitch,
    accessLoaded: access.loaded,
    canTrade: access.canTrade,
    accessError: !!access.error,
    armingLoaded: !arming.isLoading,
    armed,
    killSwitch,
    liveOneClickEnabled: !!oneClick.data?.liveOneClickEnabled,
    serverLiveExecutionEnabled: !!arming.data?.liveBrokerExecutionEnabled,
    entriesHeld: arming.data?.liveEntryHold?.held,
  });

  const vol = Number(volume) || 0;
  const sl = stopLoss ? Number(stopLoss) : null;
  const tp = takeProfit ? Number(takeProfit) : null;
  const maxLot = accountInfo?.maxLotConfirmed ?? 0;
  const overLotRaw = maxLot > 0 && vol > maxLot;
  const overLot = overLotRaw && !isOwnerUnrestricted;
  // SL required only when one-click is OFF, OR one-click is ON but the
  // user has NOT opted into allowOrdersWithoutStopLoss.
  // OWNER unrestricted profile additionally waives the SL requirement.
  const slRequired = (!oneClickActive || !allowNoSl) && !isOwnerUnrestricted;
  const missingSLRaw = slRequired && sl == null && isMarket(orderType);
  const missingSL = missingSLRaw;
  // Pending-order fields: the first rule the ticket breaks (price missing or on
  // the wrong side of the stop leg, expiry in the past, SL/TP on the wrong side
  // of the pending price). No live quote here, so the Bid/Ask side check is the
  // server's and the broker's.
  const pendingDraft = {
    orderType, lot: vol > 0 ? vol : null,
    price: parseNum(priceText), stopLimitPrice: parseNum(stopLimitText),
    stopLoss: sl, takeProfit: tp,
    expiration, expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
    brokerClockOffsetMs: brokerClock.offsetMs,
  };
  const pendingError = isMarket(orderType)
    ? null
    : (validateTicket(pendingDraft, { bid: null, ask: null }).errors.find((e) => !/lot size/i.test(e)) ?? null);
  const pendingPayload = (): Record<string, unknown> => {
    if (isMarket(orderType)) return {};
    const iso = expirationIso(pendingDraft);
    return {
      price: pendingDraft.price,
      stopLimitPrice: orderTypeInfo(orderType).kind === "STOP_LIMIT" ? pendingDraft.stopLimitPrice : null,
      expiration: iso,
      expirationEpoch: iso ? Math.floor(Date.parse(iso) / 1000) : null,
    };
  };

  // One-click BUY/SELL routed through the Global Instant Trade Router
  // (`/api/trades/instant/execute`). Same 16-gate Phase B evaluator as
  // before; audit log attribution decided by `source` so chart-launched
  // tickets show up as "chart" and trade-panel tickets as "trade_panel".
  const submitOneClick = useMutation({
    mutationFn: async (sideOverride?: "BUY" | "SELL") => {
      const side = sideOverride ?? sideOf(orderType);
      const ot: OT = sideOverride
        ? (sideOverride === "SELL" ? "MARKET_SELL" : "MARKET_BUY")
        : orderType;
      const src = (sourcePage ?? "").toUpperCase().includes("CHART") ? "chart"
                 : (sourcePage ?? "").toUpperCase().includes("SCANNER") ? "scanner"
                 : "trade_panel";
      return executeInstantTrade({
        source: src,
        action: side,
        accountMode: "live",
        symbol,
        volume: vol,
        orderType: ot,
        stopLoss: sl,
        takeProfit: tp,
        oneClick: true,
      });
    },
    onSuccess: (j) => {
      setLastResult({
        status: j.ok ? "SENT" : (j.error ?? "BLOCKED"),
        reason: j.ok ? null : (j.primaryReason ?? j.error ?? null),
      });
      if (!j.ok) {
        const friendly = humanizeReason(j.primaryReason ?? j.error);
        toast({ variant: "destructive", title: friendly.title, description: friendly.description });
      } else {
        toast({ title: "Sending trade", description: "Waiting for broker fill." });
      }
      qc.invalidateQueries({ queryKey: ["live"] });
    },
    onError: (e) => {
      const friendly = humanizeReason(e);
      toast({ variant: "destructive", title: friendly.title, description: friendly.description });
    },
  });

  // STANDARD-mode mutation (draft → confirm → dispatch with checkbox).
  const submitStandard = useMutation({
    mutationFn: async () => {
      const r = await fetch(`${BASE}/api/me/live/commands`, {
        method: "POST", credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          commandType: isMarket(orderType) ? "PLACE_LIVE_MARKET_ORDER" : "PLACE_LIVE_PENDING_ORDER",
          symbol, side: sideOf(orderType), orderType,
          requestedVolume: vol, stopLoss: sl, takeProfit: tp,
          sourcePage: sourcePage ?? "LIVE_TRADE_TICKET",
          eleanorExplanationSummary: eleanorExplanationSummary ?? null,
          payload: pendingPayload(),
        }),
      });
      const j = await r.json();
      if (!j?.ok) throw new Error(j?.reason ?? "create failed");
      const commandId = j.command.commandId as string;
      await fetch(`${BASE}/api/me/live/commands/${commandId}/confirm`, { method: "POST", credentials: "include" });
      return fetch(`${BASE}/api/me/live/commands/${commandId}/dispatch`, { method: "POST", credentials: "include" }).then((r) => r.json());
    },
    onSuccess: (dr) => {
      setLastResult({ status: dr?.command?.status ?? "?", reason: dr?.command?.rejectionReason ?? dr?.reason ?? null });
      const accepted = dr?.ok === true && !dr?.command?.rejectionReason && !dr?.reason;
      if (accepted) toast({ title: "Live order accepted by gates", description: "Waiting for broker fill." });
      else {
        const friendly = humanizeReason(dr?.command?.rejectionReason ?? dr?.reason ?? dr?.command?.status);
        toast({ variant: "destructive", title: friendly.title, description: friendly.description });
      }
      qc.invalidateQueries({ queryKey: ["live"] });
    },
    onError: (e) => {
      const friendly = humanizeReason(e);
      toast({ variant: "destructive", title: friendly.title, description: friendly.description });
    },
  });

  const pending = submitOneClick.isPending || submitStandard.isPending;

  // ── ONE-CLICK FAST-TRADE PANEL ──────────────────────────────────────
  if (oneClickActive) {
    const canTradeNow = armed && vol > 0 && !overLot && !missingSL && !pending && access.canTrade && !tradabilityBlocked;
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md border-zinc-800" data-testid="fast-trade-panel">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-zinc-200">
              <Zap className="h-5 w-5 text-amber-300" /> Fast Trade
              <StatusBadgePill s={status} />
            </DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              One tap to enter. Server safety gates still apply.
            </DialogDescription>
          </DialogHeader>

          {accountInfo && (
            <div className="text-[11px] text-muted-foreground border border-zinc-800 rounded-md p-2 bg-zinc-950/60 font-mono">
              Acct {accountInfo.accountNumberConfirmed} · {accountInfo.brokerServerConfirmed} · max {accountInfo.maxLotConfirmed}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <EventImpactBadge symbol={symbol} hoursAhead={2} />
          </div>
          <TradabilityBadge symbol={symbol} />

          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label className="text-xs">Symbol</Label>
              <Input
                value={symbol}
                onChange={(e) => setSymbol(e.target.value.toUpperCase())}
                autoCorrect="off" autoCapitalize="characters" spellCheck={false}
                data-testid="input-live-symbol"
              />
            </div>
            <div>
              <Label className="text-xs">Volume (lots)</Label>
              <Input
                type="number" step="0.01" inputMode="decimal"
                value={volume} onChange={(e) => setVolume(e.target.value)}
                data-testid="input-live-volume"
              />
              {overLot && <div className="text-xs text-rose-400 mt-1">Exceeds max lot {maxLot}</div>}
              {overLotRaw && isOwnerUnrestricted && (
                <div className="text-xs text-amber-400 mt-1">Above max lot {maxLot} — allowed by OWNER unrestricted profile.</div>
              )}
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">
                Stop loss {isOwnerUnrestricted ? <span className="opacity-60">(optional — OWNER unrestricted)</span> : allowNoSl ? <span className="opacity-60">(optional)</span> : <span className="text-rose-400">(required)</span>}
              </Label>
              <Input
                type="number" step="0.0001" inputMode="decimal"
                value={stopLoss} onChange={(e) => setSL(e.target.value)}
                placeholder={allowNoSl ? "blank = no SL" : ""}
                data-testid="input-live-sl"
              />
              {missingSL && <div className="text-xs text-rose-400 mt-1">Stop loss required by your settings.</div>}
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">Take profit <span className="opacity-60">(optional)</span></Label>
              <Input
                type="number" step="0.0001" inputMode="decimal"
                value={takeProfit} onChange={(e) => setTP(e.target.value)}
                placeholder="blank = no TP"
                data-testid="input-live-tp"
              />
            </div>
          </div>

          {/* Non-blocking feed-honesty notice (chart isn't a live broker feed).
              NEVER gates the one-tap BUY/SELL. */}
          {feedWarning && (
            <Alert className="border-amber-500/40 bg-amber-500/5" data-testid="live-feed-warning">
              <AlertTriangle className="h-4 w-4 text-amber-300" />
              <AlertDescription className="text-xs text-amber-200">
                <span className="font-semibold">{feedWarning.warningTitle}.</span> {feedWarning.warningDetail}
              </AlertDescription>
            </Alert>
          )}

          {/* Big BUY / SELL buttons — one tap submits. */}
          <div className="grid grid-cols-2 gap-2 pt-1">
            <Button
              size="lg"
              className="h-14 text-base font-semibold bg-emerald-600 hover:bg-emerald-500 text-white"
              disabled={!canTradeNow}
              onClick={() => submitOneClick.mutate("BUY")}
              data-testid="btn-one-click-buy"
            >
              <ArrowUpCircle className="h-5 w-5 mr-2" /> BUY
            </Button>
            <Button
              size="lg"
              className="h-14 text-base font-semibold bg-rose-600 hover:bg-rose-500 text-white"
              disabled={!canTradeNow}
              onClick={() => submitOneClick.mutate("SELL")}
              data-testid="btn-one-click-sell"
            >
              <ArrowDownCircle className="h-5 w-5 mr-2" /> SELL
            </Button>
          </div>

          {lastResult && (() => {
            const s = (lastResult.status ?? "").toUpperCase();
            const accepted = !lastResult.reason && /^(SENT_TO_MT5_LIVE|SENT|ACCEPTED|QUEUED|FILLED|EXECUTED|OK)$/.test(s);
            if (accepted) {
              return (
                <Alert className="border-emerald-700/40 bg-emerald-950/30" data-testid="live-result-alert">
                  <AlertTitle className="text-emerald-200">Live order accepted</AlertTitle>
                  <AlertDescription className="text-emerald-100/80 text-xs">
                    Passed every safety gate. Waiting for broker fill.
                  </AlertDescription>
                </Alert>
              );
            }
            const friendly = humanizeReason(lastResult.reason ?? lastResult.status);
            return (
              <Alert variant="destructive" data-testid="live-result-alert">
                <AlertTitle>{friendly.title}</AlertTitle>
                <AlertDescription>
                  <RejectionDisplay
                    rejection={{ reason: lastResult.reason, primaryReason: lastResult.reason ?? lastResult.status }}
                    showAdminDetail={isOwnerUnrestricted}
                  />
                </AlertDescription>
              </Alert>
            );
          })()}

          <DialogFooter className="pt-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)} data-testid="btn-fast-trade-close">Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }

  // ── STANDARD MODE (one-click OFF) — single Confirm action (no separate
  // acknowledgement checkbox). Pressing Confirm submits directly; every
  // server gate still runs. SL stays required for non-owner profiles
  // (owner-unrestricted waives it via slRequired above).
  const canSubmit = armed && vol > 0 && !overLot && !missingSL && !pendingError && !submitStandard.isPending && !tradabilityBlocked;
  // Single explicit reason the Confirm button is disabled (shown verbatim
  // beneath it) so the user always knows what to fix.
  const submitDisabledReason = (() => {
    if (!access.canTrade && access.error) return "Live access could not be checked. Reopen the ticket to retry.";
    if (!access.canTrade) return "Live access is not ready yet. Contact your operator.";
    if (!armingKnown.arming) return "Couldn't read whether live execution is armed. Reopen the ticket to retry.";
    if (!armed) return "Arm live execution on the MT5 Setup page to confirm.";
    if (!(vol > 0)) return "Enter a volume greater than 0 to confirm.";
    if (overLot) return `Volume exceeds the max lot ${maxLot}.`;
    if (missingSL) return "A stop loss is required by your settings. Enter one to confirm.";
    if (pendingError) return pendingError;
    if (tradabilityBlocked) return "This symbol can't be traded right now.";
    return null;
  })();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg border-red-500/40">
        <MasterLiveAccessTicketBlock />
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-red-300">
            <Zap className="h-5 w-5" /> Trade Ticket
            <StatusBadgePill s={status} />
          </DialogTitle>
          <DialogDescription>
            Live broker order. Confirm risk and stop-loss before placing.
          </DialogDescription>
        </DialogHeader>

        {!armed && !arming.isLoading && !armingKnown.arming && (
          <Alert variant="destructive" data-testid="live-arming-unknown">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Arming state could not be read</AlertTitle>
            <AlertDescription>
              ARX couldn&apos;t confirm whether live execution is armed, so this ticket can&apos;t submit. Reopen it to retry.
            </AlertDescription>
          </Alert>
        )}
        {!armed && (arming.isLoading || armingKnown.arming) && (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Live trading not armed</AlertTitle>
            <AlertDescription>
              Open <a href={`${BASE}/live-trading`} className="underline">Live Trading Setup</a> and pass the 15-check gate first.
            </AlertDescription>
          </Alert>
        )}

        {accountInfo && (
          <div className="text-xs text-muted-foreground border border-zinc-800 rounded-md p-2 bg-zinc-950/50">
            Account <span className="font-mono">{accountInfo.accountNumberConfirmed}</span> ·
            Broker <span className="font-mono">{accountInfo.brokerServerConfirmed}</span> ·
            Max lot <span className="font-mono">{accountInfo.maxLotConfirmed}</span>
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <EventImpactBadge symbol={symbol} hoursAhead={2} />
        </div>
        <TradabilityBadge symbol={symbol} />

        <div className="grid gap-3">
          <div>
            <Label>Order type</Label>
            <div className="flex flex-wrap gap-1.5">
              {ORDER_TYPES.map((t) => (
                <Button
                  key={t}
                  size="sm"
                  variant={orderType === t ? "default" : "outline"}
                  onClick={() => setOrderType(t)}
                  data-testid={`btn-order-type-${t}`}
                  className="text-xs"
                >{t}</Button>
              ))}
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <Label>Symbol</Label>
              <Input value={symbol} onChange={(e) => setSymbol(e.target.value.toUpperCase())} data-testid="input-live-symbol" />
            </div>
            <div>
              <Label>Volume (lots)</Label>
              <Input type="number" step="0.01" value={volume} onChange={(e) => setVolume(e.target.value)} data-testid="input-live-volume" />
              {overLot && <div className="text-xs text-rose-400 mt-1">Exceeds max lot {maxLot}</div>}
              {overLotRaw && isOwnerUnrestricted && (
                <div className="text-xs text-amber-400 mt-1">Above max lot {maxLot} — allowed by OWNER unrestricted profile.</div>
              )}
            </div>
            <div>
              <Label>Stop loss {isOwnerUnrestricted && <span className="text-xs opacity-60">(optional — OWNER unrestricted)</span>}</Label>
              <Input type="number" step="0.0001" value={stopLoss} onChange={(e) => setSL(e.target.value)} data-testid="input-live-sl" />
              {missingSL && <div className="text-xs text-rose-400 mt-1">Stop loss required</div>}
              {missingSLRaw === false && isOwnerUnrestricted && sl == null && isMarket(orderType) && (
                <div className="text-xs text-amber-400 mt-1">No stop loss — allowed by OWNER unrestricted profile. Manage risk manually.</div>
              )}
            </div>
            <div>
              <Label>Take profit</Label>
              <Input type="number" step="0.0001" value={takeProfit} onChange={(e) => setTP(e.target.value)} data-testid="input-live-tp" />
            </div>
          </div>
          {!isMarket(orderType) && (
            <div className="grid grid-cols-2 gap-2" data-testid="live-pending-fields">
              <div>
                <Label>{orderTypeInfo(orderType).kind === "STOP_LIMIT" ? "Stop price" : "Price"}</Label>
                <Input type="number" step="0.0001" value={priceText} onChange={(e) => setPriceText(e.target.value)} data-testid="input-live-price" />
              </div>
              {orderTypeInfo(orderType).kind === "STOP_LIMIT" && (
                <div>
                  <Label>Stop Limit price</Label>
                  <Input type="number" step="0.0001" value={stopLimitText} onChange={(e) => setStopLimitText(e.target.value)} data-testid="input-live-stop-limit" />
                </div>
              )}
              <div className="col-span-2 flex flex-wrap items-center gap-1">
                <Label className="mr-1">Expiration</Label>
                {(["GTC", "TODAY", "SPECIFIED"] as ExpirationChoice[]).map((c) => (
                  <Button key={c} type="button" size="sm" variant={expiration === c ? "default" : "outline"} className="h-7 text-xs"
                    onClick={() => setExpiration(c)} data-testid={`btn-live-exp-${c}`}>
                    {c === "GTC" ? "GTC" : c === "TODAY" ? "Today" : "Specified"}
                  </Button>
                ))}
                {expiration === "SPECIFIED" && (
                  <input type="datetime-local" value={expiresAt} onChange={(e) => setExpiresAt(e.target.value)} aria-label="Expiry date and time"
                    className="h-7 rounded border border-zinc-800 bg-transparent px-1 text-xs" data-testid="input-live-exp-at" />
                )}
              </div>
              {expiration === "TODAY" && brokerClock.offsetMs == null && !brokerClock.loading && (
                <div className="col-span-2 text-[11px] text-muted-foreground" data-testid="live-exp-broker-clock-hint">{BROKER_CLOCK_UNKNOWN_HINT}</div>
              )}
              <div className="col-span-2 text-[11px] text-muted-foreground" data-testid="live-pending-hint">{orderTypeInfo(orderType).hint}</div>
            </div>
          )}
        </div>

        {eleanorExplanationSummary && (
          <Alert>
            <AlertTitle className="text-amber-300">{name} note</AlertTitle>
            <AlertDescription className="text-sm">
              {eleanorExplanationSummary}
              <div className="mt-1.5 text-xs italic text-muted-foreground">
                This is not guaranteed. Confirm risk before placing a live trade.
              </div>
            </AlertDescription>
          </Alert>
        )}

        {lastResult && (() => {
          const status = (lastResult.status ?? "").toUpperCase();
          const accepted = !lastResult.reason &&
            /^(SENT_TO_MT5_LIVE|SENT|ACCEPTED|QUEUED|FILLED|EXECUTED|OK)$/.test(status);
          if (accepted) {
            return (
              <Alert className="border-emerald-700/40 bg-emerald-950/30" data-testid="live-result-alert">
                <AlertTitle className="text-emerald-200">Live order accepted</AlertTitle>
                <AlertDescription className="text-emerald-100/80">
                  The order passed every safety gate and is on its way to the broker.
                </AlertDescription>
              </Alert>
            );
          }
          const friendly = humanizeReason(lastResult.reason ?? lastResult.status);
          return (
            <Alert variant="destructive" data-testid="live-result-alert">
              <AlertTitle>{friendly.title}</AlertTitle>
              <AlertDescription>
                <RejectionDisplay
                  rejection={{ reason: lastResult.reason, primaryReason: lastResult.reason ?? lastResult.status }}
                  showAdminDetail={isOwnerUnrestricted}
                />
              </AlertDescription>
            </Alert>
          );
        })()}

        {/* Non-blocking feed-honesty notice (chart isn't a live broker feed).
            NEVER gates Confirm. */}
        {feedWarning && (
          <Alert className="border-amber-500/40 bg-amber-500/5" data-testid="live-feed-warning-full">
            <AlertTriangle className="h-4 w-4 text-amber-300" />
            <AlertDescription className="text-xs text-amber-200">
              <span className="font-semibold">{feedWarning.warningTitle}.</span> {feedWarning.warningDetail}
            </AlertDescription>
          </Alert>
        )}

        {/* Non-blocking exit-protection note when SL is waived (e.g. one-click
            allowNoSl). Owner-unrestricted has its own note above. */}
        {!slRequired && !isOwnerUnrestricted && sl == null && isMarket(orderType) && (
          <Alert className="border-amber-500/40 bg-amber-500/5" data-testid="live-no-sl-warning">
            <AlertTriangle className="h-4 w-4 text-amber-300" />
            <AlertDescription className="text-xs text-amber-200">
              No stop loss set. Confirm will send this live order without automatic exit protection.
            </AlertDescription>
          </Alert>
        )}

        <div className="space-y-1">
          <DialogFooter>
            <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button
              variant="destructive"
              onClick={() => submitStandard.mutate()}
              disabled={!canSubmit}
              data-testid="btn-submit-live-order"
            >
              {submitStandard.isPending ? "Sending live order…" : `Confirm ${sideOf(orderType) === "BUY" ? "Buy" : "Sell"}`}
            </Button>
          </DialogFooter>
          {!submitStandard.isPending && submitDisabledReason && (
            <div className="text-xs text-rose-300 text-right" data-testid="live-confirm-disabled-reason">
              {submitDisabledReason}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
