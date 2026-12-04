// T007 — /admin/live-shared/activation
//
// Operator activation cockpit for the shared live-account system.
// Reuses /api/admin/live-shared/readiness for the bulk of the data;
// adds 4 new admin endpoints (smoke-test, rollback, cancel-stale,
// command-queue) under /api/admin/live-shared/*. NO new env vars.
// NO broker credentials. EA-pull architecture preserved.
import { useEffect, useMemo, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { ShieldAlert, Zap, RotateCcw, RefreshCw, CheckCircle2, XCircle, AlertCircle } from "lucide-react";
import { MT5_HEARTBEAT_FRESH_BELOW_SECONDS, isHeartbeatAgeSecondsFresh } from "@workspace/domain/broker-health/heartbeatPolicy";

type ApiResp<T> = T & { ok?: boolean; error?: string };
const BASE = (import.meta.env.BASE_URL || "/").replace(/\/$/, "");
async function apiJson<T>(path: string, init?: RequestInit): Promise<ApiResp<T>> {
  const r = await fetch(`${BASE}${path}`, {
    credentials: "include",
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
  return (await r.json()) as ApiResp<T>;
}

// ── readiness response shape (subset we render) ──────────────────────────
type ReadinessResp = {
  ok: boolean;
  // The route's catch branch answers ok:true, degraded:true with fail-closed
  // placeholders (stops "engaged", platformMode UNKNOWN, no users): not
  // observations, so the page treats it as "could not be loaded".
  /** Set when a server query failed: every value below is a fail-closed stand-in, not a reading. */
  degraded?: boolean;
  degradedReason?: string;
  message?: string;
  globalSwitches: {
    serverMasterSwitchEnabled: boolean; // effective = env AND db-armed
    serverMasterSwitchEnvOnly: boolean; // ARX_LIVE_BROKER_EXECUTION_ENABLED=true
    liveBrokerExecutionArmedDb: boolean; // admin armed via cockpit UI
    liveBrokerExecutionArmedAt: string | null;
    liveBrokerExecutionArmedBy: number | null;
    liveBrokerExecutionArmedBridgeId: number | null;
    platformMode: string;
    liveEnabled: boolean;
    accountRoutingMode: string;
    sharedLiveTradingEnabled: boolean;
    masterBridgeLiveEnabled: boolean;
    // The platform emergency stop only (POST /admin/trading/reset-kill
    // releases it).
    emergencyKillSwitch: boolean;
    killSwitchEngagedAt: string | null;
    killSwitchReason: string | null;
    // Either install-wide stop (platform emergency stop OR safety-core kill
    // switch), as the Risk Governor reads them (platformStopReport()). Missing
    // fields are "not reported" and never read as released.
    platformStopEngaged?: boolean;
    platformStopSources?: PlatformStopSource[];
    platformStopReason?: string | null;
    // False when this report could not read a stop (it then counts as
    // engaged, fail-closed). The per-source detail says which: "state
    // unreadable" / "settings missing" for a source that was not read.
    platformStopReadable?: boolean;
    platformStopDetail?: Partial<Record<PlatformStopSource, string | null>>;
  };
  liveAccount: {
    pinnedBridge: null | {
      connectionId: number; mode: string; accountType: string;
      accountNumberMasked: string | null; brokerName: string | null;
      eaVersion: string | null; lastHeartbeatAt: string | null;
      heartbeatAgeSeconds: number | null; readOnlyMode: boolean;
    };
    detector: { detected: boolean; primaryReason?: string };
    // Admin-only raw identity of the detected bridge, used for the
    // account-number confirmation field in the wizard.
    detectedAccountNumber: string | null;
    detectedBrokerName: string | null;
    detectedServerName: string | null;
    gate: { decision: string; primaryReason?: string };
  };
  approvedUsers: {
    approvedCount: number; activeCount: number;
    rows: Array<{
      userId: number; email: string | null; approved: boolean; tradingEnabled: boolean;
      status: string; maxLot: string | number | null; maxOpenPositions: number | null;
      maxExposurePerSymbolLots: string | number | null; dailyLossLimitUsd: string | number | null;
      allowedSymbols: string[] | null; scannerLiveEnabled: boolean; approvedAt: string | null;
    }>;
  };
  recentCommands: Array<{
    id: number; userId: number; symbol: string | null; side: string | null;
    volume: string | number | null; status: string; blockReason: string | null;
    createdAt: string | null;
  }>;
  recentAudit: Array<{ id: number; adminId: number; adminRole: string; action: string; createdAt: string | null }>;
  constants: { MIN_LIVE_EA_VERSION: string; LIVE_HEARTBEAT_MAX_AGE_SEC: number };
  requiredConfirmationPhrases: { activate: string; killSwitch: string };
};

type PlatformStopSource = "platform_emergency_stop" | "safety_core_kill_switch";

// The server's fail-closed reasons for a stop it could not read.
const STOP_NOT_READ = new Set(["state unreadable", "settings missing"]);

// Which install-wide stops the readiness response says are engaged. The
// platform emergency stop is engaged when either field says so; the
// safety-core kill switch only appears in platformStopSources. `reported` is
// false when the server did not send the combined fields.
//
// `emergencyStopUnread` / `safetyCoreUnread`: that stop counts as engaged only
// because this report could not read it (platformStopReadable:false and its
// detail is "state unreadable" / "settings missing"). Nothing was observed, so
// it is shown as "could not be read — treated as engaged", never as an engaged
// switch to release. It still counts as engaged for every decision here.
function installWideStops(g: ReadinessResp["globalSwitches"]) {
  const sources = Array.isArray(g.platformStopSources) ? g.platformStopSources : [];
  const reported = typeof g.platformStopEngaged === "boolean";
  const emergencyStop = g.emergencyKillSwitch === true || sources.includes("platform_emergency_stop");
  const safetyCore = sources.includes("safety_core_kill_switch");
  const engaged = emergencyStop || safetyCore || g.platformStopEngaged === true;
  const detail = g.platformStopDetail ?? {};
  const notRead = (src: PlatformStopSource) =>
    g.platformStopReadable === false && sources.includes(src) && STOP_NOT_READ.has(String(detail[src] ?? ""));
  const emergencyStopUnread = emergencyStop && notRead("platform_emergency_stop");
  const safetyCoreUnread = safetyCore && notRead("safety_core_kill_switch");
  return {
    reported, emergencyStop, safetyCore, engaged, released: reported && !engaged,
    emergencyStopUnread, safetyCoreUnread,
    emergencyStopDetail: detail.platform_emergency_stop ?? null,
    safetyCoreDetail: detail.safety_core_kill_switch ?? null,
    // Every engaged source is engaged only because it could not be read.
    onlyUnread: engaged && (!emergencyStop || emergencyStopUnread) && (!safetyCore || safetyCoreUnread)
      && (emergencyStop || safetyCore),
  };
}

/**
 * The platform settings row was not read: the platform emergency stop is
 * engaged only because the settings read failed ("settings missing" / "state
 * unreadable"). Every other settings-derived field (mode, routing, live flags,
 * operator arm) is then a fail-closed stand-in too. Returns the server's
 * reason, or null when the settings were read.
 */
function settingsUnreadDetail(g: ReadinessResp["globalSwitches"]): string | null {
  const stops = installWideStops(g);
  return stops.emergencyStopUnread ? String(stops.emergencyStopDetail) : null;
}

type SmokeStatus = "pass" | "fail" | "not_checked";
type SmokeResp = {
  ok: boolean;
  summary: { total: number; passed: number; failed: number; notChecked?: number };
  checks: Array<{ id: string; label: string; pass: boolean; status?: SmokeStatus; detail: string }>;
  bridgeGate: { decision: string; primaryReason?: string };
};

// A row's status. An older server sends only `pass`; a newer one marks rows
// the smoke test does not exercise as "not_checked", which is never a pass.
function smokeStatus(c: SmokeResp["checks"][number]): SmokeStatus {
  if (c.status === "pass" || c.status === "fail" || c.status === "not_checked") return c.status;
  return c.pass === true ? "pass" : "fail";
}

/** "8/11 pass · 2 not checked · 1 fail", counted from the rows themselves. */
function smokeResultText(r: SmokeResp): string {
  const st = r.checks.map(smokeStatus);
  const passed = st.filter((s) => s === "pass").length;
  const notChecked = st.filter((s) => s === "not_checked").length;
  const failed = st.filter((s) => s === "fail").length;
  return `${passed}/${r.checks.length} pass${notChecked ? ` · ${notChecked} not checked` : ""}${failed ? ` · ${failed} fail` : ""}`;
}

/** The smoke report, or why it could not be loaded (never a half-read report). */
async function runSmokeTest(): Promise<{ data: SmokeResp } | { error: string }> {
  try {
    const r = await apiJson<SmokeResp>("/api/admin/live-shared/activation-smoke-test", { method: "POST" });
    if (!r.ok || !Array.isArray(r.checks) || !r.summary) return { error: r.error ?? "the server did not return a smoke-test report" };
    return { data: r };
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

type QueueResp = {
  ok: boolean;
  rows: Array<{
    id: number; commandId: string; userId: number; symbol: string | null;
    side: string | null; requestedVolume: string | number | null;
    status: string; sourcePage: string | null; brokerTicket: string | null;
    rejectionReason: string | null; pickedByEaAt: string | null;
    sentToMt5At: string | null; filledAt: string | null; rejectedAt: string | null;
    createdAt: string | null;
  }>;
  counts: Record<string, number>;
  requiredConfirmationPhrases: { cancelStale: string };
};

type TabKey = "readiness" | "wizard" | "bridge" | "users" | "commands" | "smoke" | "micro" | "rollback" | "audit";

export default function AdminLiveSharedActivationPage() {
  const [tab, setTab] = useState<TabKey>("readiness");
  const [readiness, setReadiness] = useState<ReadinessResp | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionMsg, setActionMsg] = useState<string | null>(null);

  // A failed, refused or degraded load drops the earlier readiness (it is no
  // longer current) and says it could not be loaded.
  async function loadReadiness() {
    setBusy(true); setActionMsg(null);
    try {
      const r = await apiJson<ReadinessResp>("/api/admin/live-shared/readiness");
      if (r.ok && r.degraded !== true) { setReadiness(r); setLoadError(null); }
      else {
        setReadiness(null);
        setLoadError(r.degraded === true ? (r.message ?? "the server could not evaluate readiness") : (r.error ?? "the server did not answer ok"));
      }
    } catch (e) {
      setReadiness(null);
      setLoadError(e instanceof Error ? e.message : "request failed");
    } finally { setBusy(false); }
  }
  useEffect(() => { void loadReadiness(); }, []);
  // Panels built from readiness show "could not be loaded" instead of a value.
  // While set, no readiness value is shown: a degraded body's kill switch /
  // users / exposure are stand-ins, and an earlier load would be stale.
  const needsReadiness = (node: React.ReactNode) =>
    loadError ? <ReadinessPending loadError={loadError} /> : node;

  const checklist = useChecklist(readiness);

  return (
    <div className="container mx-auto py-4 px-3 md:px-6 space-y-3 max-w-[1400px]">
      <div className="flex items-center gap-2 flex-wrap">
        <h1 className="text-2xl font-bold flex items-center gap-2">
          <ShieldAlert className="h-6 w-6 text-amber-400" /> Live Shared — Activation
        </h1>
        <ModeChip readiness={readiness} loadError={loadError} />
        <Button size="sm" variant="outline" className="ml-auto" disabled={busy} onClick={loadReadiness} data-testid="act-refresh">
          <RefreshCw className={`h-3 w-3 mr-1 ${busy ? "animate-spin" : ""}`} /> Refresh
        </Button>
      </div>

      <ActivationStateBanner readiness={readiness} loadError={loadError} />

      {actionMsg && (
        <Alert className="py-2" data-testid="act-msg">
          <AlertTitle className="text-xs">{actionMsg}</AlertTitle>
        </Alert>
      )}

      <Tabs value={tab} onValueChange={(v) => setTab(v as TabKey)}>
        <TabsList className="w-full justify-start overflow-x-auto no-scrollbar">
          <TabsTrigger value="readiness" data-testid="tab-readiness">Readiness</TabsTrigger>
          <TabsTrigger value="wizard" data-testid="tab-wizard">Activation Wizard</TabsTrigger>
          <TabsTrigger value="bridge" data-testid="tab-bridge">Bridge / EA</TabsTrigger>
          <TabsTrigger value="users" data-testid="tab-users">Users</TabsTrigger>
          <TabsTrigger value="commands" data-testid="tab-commands">Commands</TabsTrigger>
          <TabsTrigger value="smoke" data-testid="tab-smoke">Smoke Tests</TabsTrigger>
          <TabsTrigger value="micro" data-testid="tab-micro">Micro Test</TabsTrigger>
          <TabsTrigger value="rollback" data-testid="tab-rollback">Rollback</TabsTrigger>
          <TabsTrigger value="audit" data-testid="tab-audit">Audit Logs</TabsTrigger>
        </TabsList>

        <TabsContent value="readiness" className="mt-3 space-y-3">
          {needsReadiness(<>
            <ReadinessCards readiness={readiness} loadError={loadError} />
            {readiness && <ChecklistCard items={checklist} />}
            <ArmExecutionCard readiness={readiness} onAfter={loadReadiness} />
          </>)}
        </TabsContent>

        <TabsContent value="wizard" className="mt-3">
          {needsReadiness(<ActivationWizard readiness={readiness} loadError={loadError} checklist={checklist} onAfterStep={loadReadiness} />)}
        </TabsContent>

        <TabsContent value="bridge" className="mt-3">
          {needsReadiness(<BridgeTab readiness={readiness} loadError={loadError} onAction={loadReadiness} setActionMsg={setActionMsg} />)}
        </TabsContent>

        <TabsContent value="users" className="mt-3">
          {needsReadiness(<UsersTab readiness={readiness} loadError={loadError} />)}
        </TabsContent>

        <TabsContent value="commands" className="mt-3">
          <CommandsTab />
        </TabsContent>

        <TabsContent value="smoke" className="mt-3">
          <SmokeTab />
        </TabsContent>

        <TabsContent value="micro" className="mt-3">
          {needsReadiness(<MicroTestTab readiness={readiness} />)}
        </TabsContent>

        <TabsContent value="rollback" className="mt-3">
          <RollbackTab onDone={loadReadiness} setActionMsg={setActionMsg} />
        </TabsContent>

        <TabsContent value="audit" className="mt-3">
          {needsReadiness(<AuditTab readiness={readiness} loadError={loadError} />)}
        </TabsContent>
      </Tabs>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Sub-components
// ─────────────────────────────────────────────────────────────────────────────

// What a readiness-backed section shows while it has no readiness: still
// loading, or the load failed (never an empty or default state).
function ReadinessPending({ loadError }: { loadError: string | null }) {
  return loadError
    ? (
      <div className="text-xs text-rose-300" data-testid="readiness-unavailable">
        Readiness could not be loaded — nothing here is checked. Reason: {loadError}
      </div>
    )
    : <div className="text-xs text-muted-foreground italic">loading…</div>;
}

// Compute the mutually-exclusive arm states from readiness.
// IMPORTANT: serverMasterSwitchEnabled (env AND db-armed) is NOT itself a
// pre-arm safety gate. It IS the arm state. Pre-arm gates are independent
// of the arm flag — that's how the operator can reach READY TO ARM.
// ARMED_ENV_OFF: the operator arm (DB flag) is on but the server env
// ARX_LIVE_BROKER_EXECUTION_ENABLED is not true, so effective execution
// (env AND operator arm) stays off and arming again changes nothing.
type ArmState = "LOCKED" | "READY_TO_ARM" | "ARMED_ENV_OFF" | "LIVE_BROKER_EXECUTION_ENABLED" | "KILL_SWITCH_ACTIVE";
function computeArmState(r: ReadinessResp | null): { state: ArmState; preArmFailures: string[] } {
  if (!r) return { state: "LOCKED", preArmFailures: ["loading"] };
  const g = r.globalSwitches;
  const b = r.liveAccount.pinnedBridge;
  // Either install-wide stop refuses every new live order at the Risk
  // Governor, so either one is the kill-switch state.
  const stops = installWideStops(g);
  if (stops.engaged) return { state: "KILL_SWITCH_ACTIVE", preArmFailures: [] };
  const fresh = isHeartbeatAgeSecondsFresh(b?.heartbeatAgeSeconds);
  const eaOk = b?.eaVersion != null && b.eaVersion >= r.constants.MIN_LIVE_EA_VERSION;
  const liveAccountType = b?.accountType === "live" || b?.accountType === "real";
  const detected = r.liveAccount.detectedAccountNumber && r.liveAccount.detectedBrokerName && r.liveAccount.detectedServerName;
  const failures: string[] = [];
  if (b == null) failures.push("master bridge not pinned");
  if (!liveAccountType) failures.push("EA not on a LIVE account");
  if (!fresh) failures.push("EA heartbeat stale");
  if (!eaOk) failures.push("EA version < 1.27");
  if (b && b.readOnlyMode !== false) failures.push("EA ReadOnlyMode is not false");
  if (!detected) failures.push("bridge identity (account/broker/server) not detected");
  if (!stops.reported) failures.push("install-wide stop state not reported (safety-core kill switch unknown)");
  // Pre-arm pass; arm state depends on flag.
  if (failures.length === 0 && g.serverMasterSwitchEnabled) return { state: "LIVE_BROKER_EXECUTION_ENABLED", preArmFailures: [] };
  if (failures.length === 0 && g.liveBrokerExecutionArmedDb === true && g.serverMasterSwitchEnvOnly !== true) {
    return { state: "ARMED_ENV_OFF", preArmFailures: [] };
  }
  if (failures.length === 0) return { state: "READY_TO_ARM", preArmFailures: [] };
  return { state: "LOCKED", preArmFailures: failures };
}

// Activation banner. LOCKED (red), READY_TO_ARM / ARMED_ENV_OFF (amber),
// LIVE_BROKER_EXECUTION_ENABLED (emerald), KILL_SWITCH_ACTIVE (rose).
function ActivationStateBanner({ readiness, loadError }: { readiness: ReadinessResp | null; loadError: string | null }) {
  if (!readiness && loadError) {
    return (
      <Alert className="py-3 border-rose-500/60 bg-rose-500/10" data-testid="banner-load-failed">
        <AlertCircle className="h-4 w-4 text-rose-400" />
        <AlertTitle className="text-sm text-rose-200">READINESS COULD NOT BE LOADED — STATE UNKNOWN</AlertTitle>
        <AlertDescription className="text-xs text-rose-200/80">
          Arm state, pre-arm checks, both install-wide stops, the bridge, approved users and open
          exposure are unknown until readiness loads, so nothing on this page is shown as current.
          Refresh to try again. Reason: <code className="font-mono">{loadError}</code>
        </AlertDescription>
      </Alert>
    );
  }
  if (!readiness) return null;
  const { state, preArmFailures } = computeArmState(readiness);
  if (state === "KILL_SWITCH_ACTIVE") {
    const g = readiness.globalSwitches;
    const stops = installWideStops(g);
    // The server's reason names the first engaged source ("... is engaged.
    // (state unreadable)"). When that source was not read, the per-source line
    // below already says so; do not repeat it as an engaged switch.
    const firstUnread = stops.emergencyStop ? stops.emergencyStopUnread : stops.safetyCoreUnread;
    const reason = firstUnread ? null : g.platformStopReason ?? g.killSwitchReason;
    return (
      <Alert className="py-3 border-rose-500/60 bg-rose-500/10" data-testid="banner-kill-switch">
        <ShieldAlert className="h-4 w-4 text-rose-400" />
        <AlertTitle className="text-sm text-rose-200">
          {stops.onlyUnread
            ? "INSTALL-WIDE STOP COULD NOT BE READ — TREATED AS ENGAGED"
            : "KILL SWITCH ACTIVE — LIVE ORDERS BLOCKED"}
        </AlertTitle>
        <AlertDescription className="text-xs text-rose-200/80">
          {stops.onlyUnread
            ? <>This report could not read an install-wide stop, so it treats it as engaged (fail-closed) and overrides every other state here. Nothing was observed engaged. The Risk Governor reads the stops again on every new live order.</>
            : <>An install-wide stop is engaged and overrides every other state: the Risk Governor refuses every new live order.</>}
          {stops.emergencyStop && (stops.emergencyStopUnread
            ? <> The platform emergency stop could not be read ({stops.emergencyStopDetail}) — treated as engaged. There is nothing to release until it can be read; Refresh, and check the server logs if it persists.</>
            : <> The platform emergency stop is engaged; release it with Wizard step 9 once you've confirmed the cause.</>)}
          {stops.safetyCore && (stops.safetyCoreUnread
            ? <> The safety-core kill switch could not be read ({stops.safetyCoreDetail}) — treated as engaged. There is nothing to release until it can be read; Refresh, and check the server logs if it persists.</>
            : <> The safety-core kill switch is engaged; Wizard step 9 does not release it — release it on the Emergency page.</>)}
          {reason && <> Reason: <code className="font-mono">{reason}</code></>}
        </AlertDescription>
      </Alert>
    );
  }
  if (state === "LIVE_BROKER_EXECUTION_ENABLED") {
    return (
      <Alert className="py-3 border-emerald-500/60 bg-emerald-500/10" data-testid="banner-armed">
        <CheckCircle2 className="h-4 w-4 text-emerald-400" />
        <AlertTitle className="text-sm text-emerald-200">LIVE BROKER EXECUTION ENABLED</AlertTitle>
        <AlertDescription className="text-xs text-emerald-200/80">
          Server is armed for live dispatch. Every dispatch still re-validates the
          16 Phase B gates at the moment of execution. Use the Disarm button below
          to fail-closed immediately.
        </AlertDescription>
      </Alert>
    );
  }
  if (state === "ARMED_ENV_OFF") {
    return (
      <Alert className="py-3 border-amber-500/60 bg-amber-500/10" data-testid="banner-armed-env-off">
        <AlertCircle className="h-4 w-4 text-amber-400" />
        <AlertTitle className="text-sm text-amber-200">OPERATOR ARMED — ENV NOT SET, LIVE EXECUTION STAYS OFF</AlertTitle>
        <AlertDescription className="text-xs text-amber-200/80">
          The operator arm is on, but the server env <code className="font-mono">ARX_LIVE_BROKER_EXECUTION_ENABLED</code> is
          not true, so live broker execution stays off (effective = env AND operator arm).
          Arming again changes nothing; the env var is set on the server, not on this page.
        </AlertDescription>
      </Alert>
    );
  }
  if (state === "READY_TO_ARM") {
    const envOff = readiness.globalSwitches.serverMasterSwitchEnvOnly !== true;
    return (
      <Alert className="py-3 border-amber-500/60 bg-amber-500/10" data-testid="banner-ready-to-arm">
        <AlertCircle className="h-4 w-4 text-amber-400" />
        <AlertTitle className="text-sm text-amber-200">EA READY / SERVER DISPATCH OFF — READY TO ARM</AlertTitle>
        <AlertDescription className="text-xs text-amber-200/80">
          The live EA is connected, fresh, and healthy. Server live broker execution
          is OFF — this is the safe default. Arm live execution below sends the
          detected account / broker / server and the activation phrase for you
          (nothing is typed); the server compares them with the bridge it detects
          at that moment and re-validates the pre-arm checks.
          {envOff && <> The server env <code className="font-mono">ARX_LIVE_BROKER_EXECUTION_ENABLED</code> is not set, so arming alone will not enable live execution (effective = env AND operator arm).</>}
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert className="py-3 border-rose-500/40 bg-rose-500/10" data-testid="banner-locked">
      <ShieldAlert className="h-4 w-4 text-rose-400" />
      <AlertTitle className="text-sm text-rose-200">LOCKED — pre-arm safety checks failing</AlertTitle>
      <AlertDescription className="text-xs text-rose-200/80">
        <div>The following pre-arm checks must pass before the server can be armed:</div>
        <ul className="list-disc list-inside mt-1 space-y-0.5">
          {preArmFailures.map((f) => <li key={f} className="font-mono text-[11px]">{f}</li>)}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

function ModeChip({ readiness, loadError }: { readiness: ReadinessResp | null; loadError: string | null }) {
  if (!readiness && loadError) return <Badge variant="outline" className="border-rose-500/40 text-rose-300" data-testid="mode-chip-not-loaded">NOT LOADED</Badge>;
  if (!readiness) return <Badge variant="outline">loading…</Badge>;
  const { state } = computeArmState(readiness);
  if (state === "KILL_SWITCH_ACTIVE") {
    const unreadOnly = installWideStops(readiness.globalSwitches).onlyUnread;
    return <Badge className="bg-rose-500/15 text-rose-300 border border-rose-500/40" data-testid="mode-chip-kill">{unreadOnly ? "STOP COULD NOT BE READ" : "KILL SWITCH ACTIVE"}</Badge>;
  }
  if (state === "LIVE_BROKER_EXECUTION_ENABLED") {
    return <Badge className="bg-emerald-500/15 text-emerald-300 border border-emerald-500/40" data-testid="mode-chip-armed">LIVE BROKER EXECUTION ENABLED</Badge>;
  }
  if (state === "ARMED_ENV_OFF") {
    return <Badge className="bg-amber-500/15 text-amber-200 border border-amber-500/40" data-testid="mode-chip-armed-env-off">ARMED · ENV OFF — EXECUTION OFF</Badge>;
  }
  if (state === "READY_TO_ARM") {
    return <Badge className="bg-amber-500/15 text-amber-200 border border-amber-500/40" data-testid="mode-chip-ready-to-arm">EA READY / SERVER DISPATCH OFF</Badge>;
  }
  return <Badge variant="outline" className="border-rose-500/40 text-rose-300" data-testid="mode-chip-locked">LOCKED</Badge>;
}

function row(label: string, value: React.ReactNode, ok?: boolean) {
  return (
    <div className="flex items-center gap-2 text-xs py-0.5">
      {ok === true && <CheckCircle2 className="h-3 w-3 text-emerald-400" />}
      {ok === false && <XCircle className="h-3 w-3 text-rose-400" />}
      {ok === undefined && <AlertCircle className="h-3 w-3 text-zinc-500" />}
      <span className="text-muted-foreground">{label}</span>
      <span className="ml-auto font-mono">{value ?? "—"}</span>
    </div>
  );
}

function ReadinessCards({ readiness, loadError }: { readiness: ReadinessResp | null; loadError: string | null }) {
  if (!readiness) return <ReadinessPending loadError={loadError} />;
  const g = readiness.globalSwitches;
  const b = readiness.liveAccount.pinnedBridge;
  const fresh = isHeartbeatAgeSecondsFresh(b?.heartbeatAgeSeconds);
  const stops = installWideStops(g);
  // Settings not read: show each settings-derived value as unread, never the
  // fail-closed stand-in (OFF / USER_OWNED_MT5 / false) as a reading.
  const unread = settingsUnreadDetail(g);
  const settingRow = (label: string, value: React.ReactNode, ok?: boolean) =>
    unread ? row(label, `could not be read (${unread})`, undefined) : row(label, value, ok);
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
      <Card data-testid="readiness-platform-card"><CardHeader className="pb-1"><CardTitle className="text-xs">Platform</CardTitle></CardHeader><CardContent className="pt-1">
        {settingRow("Platform mode", g.platformMode, g.platformMode === "LIVE")}
        {settingRow("Routing", g.accountRoutingMode, g.accountRoutingMode === "SHARED_MASTER_MT5")}
        {settingRow("Live enabled", String(g.liveEnabled), g.liveEnabled)}
        {settingRow("Shared live trading", String(g.sharedLiveTradingEnabled), g.sharedLiveTradingEnabled)}
        {settingRow("Master bridge live", String(g.masterBridgeLiveEnabled), g.masterBridgeLiveEnabled)}
      </CardContent></Card>
      <Card><CardHeader className="pb-1"><CardTitle className="text-xs">Bridge / EA</CardTitle></CardHeader><CardContent className="pt-1">
        {row("Master bridge pinned", b ? `#${b.connectionId}` : "not pinned", b != null)}
        {row("Account", b?.accountNumberMasked ?? "—", b?.accountType === "live" || b?.accountType === "real")}
        {row("EA version", b?.eaVersion ?? "—", b?.eaVersion != null && b.eaVersion >= readiness.constants.MIN_LIVE_EA_VERSION)}
        {row("Heartbeat age", b?.heartbeatAgeSeconds != null ? `${b.heartbeatAgeSeconds}s` : "—", fresh)}
        {row("ReadOnlyMode", String(b?.readOnlyMode ?? "—"), b?.readOnlyMode === false)}
      </CardContent></Card>
      <Card><CardHeader className="pb-1"><CardTitle className="text-xs">Safety</CardTitle></CardHeader><CardContent className="pt-1">
        <div data-testid="safety-master-switch-env">{row("Env ARX_LIVE_BROKER_EXECUTION_ENABLED", String(g.serverMasterSwitchEnvOnly))}</div>
        <div data-testid="safety-master-switch-armed">{settingRow("Operator arm (DB flag)", String(g.liveBrokerExecutionArmedDb))}</div>
        <div data-testid="safety-master-switch-effective">{row("Live broker execution (effective: env AND operator arm)", String(g.serverMasterSwitchEnabled), g.serverMasterSwitchEnabled)}</div>
        <div data-testid="safety-emergency-stop-row">
          {stops.emergencyStopUnread
            ? row("Platform emergency stop engaged", `could not be read — treated as engaged (${stops.emergencyStopDetail})`, undefined)
            : row("Platform emergency stop engaged", String(g.emergencyKillSwitch), g.emergencyKillSwitch === false)}
        </div>
        {row("Kill engaged at", g.killSwitchEngagedAt ?? "—")}
        <div data-testid="safety-core-kill-row">
          {stops.safetyCoreUnread
            ? row("Safety-core kill switch engaged", `could not be read — treated as engaged (${stops.safetyCoreDetail})`, undefined)
            : row("Safety-core kill switch engaged",
              stops.reported ? String(stops.safetyCore) : "not reported",
              stops.reported ? !stops.safetyCore : undefined)}
        </div>
        {row("Approved users", String(readiness.approvedUsers.approvedCount), readiness.approvedUsers.approvedCount > 0)}
        {row("Active users", String(readiness.approvedUsers.activeCount))}
      </CardContent></Card>
    </div>
  );
}

// ok: true passed, false failed, null not checked (this page has no evidence
// for it). A not-checked row is never shown or counted as passed.
type Check = { id: string; label: string; ok: boolean | null; detail?: string };

function useChecklist(r: ReadinessResp | null): Check[] {
  return useMemo(() => {
    if (!r) return [];
    const g = r.globalSwitches;
    const b = r.liveAccount.pinnedBridge;
    const fresh = isHeartbeatAgeSecondsFresh(b?.heartbeatAgeSeconds);
    const eaOk = b?.eaVersion != null && b.eaVersion >= r.constants.MIN_LIVE_EA_VERSION;
    const liveAccountType = b?.accountType === "live" || b?.accountType === "real";
    const usersWithCaps = r.approvedUsers.rows.filter(u => u.approved && u.maxLot != null).length;
    // IMPORTANT: this is the PRE-ARM safety checklist. The server live
    // execution flag (master switch) is NOT in this list — it is the ARM
    // STATE, surfaced by ArmStatusCard. Treating the OFF/default-deny
    // state as a failing pre-arm check would make activation circular.
    // The IDs in this array MUST stay aligned with the server-side preArm
    // list in adminLiveSharedReadiness.ts (POST /arm-live-execution). The
    // server re-validates the same checks; any drift is a UX bug.
    // The readiness route sends detector.bridge = maskBridgeEvidenceForUser(),
    // which carries the EA-reported inputs as flat fields (no `eaInputs`).
    type EaInputs = { terminalConnected?: boolean | null; algoTradingAllowed?: boolean | null; enableLiveExecution?: boolean | null };
    const det = r.liveAccount.detector as { detected: boolean; bridge?: EaInputs | null };
    const ea: EaInputs = (det.detected && det.bridge) ? det.bridge : {};
    const stops = installWideStops(g);
    // Settings not read: these rows keep failing (fail-closed) and say why.
    const unread = settingsUnreadDetail(g);
    const settingsDetail = unread ? `settings could not be read (${unread})` : undefined;
    const engagedStops = [
      stops.emergencyStop
        ? (stops.emergencyStopUnread ? "platform emergency stop could not be read — treated as engaged" : "platform emergency stop engaged")
        : null,
      stops.safetyCore
        ? (stops.safetyCoreUnread ? "safety-core kill switch could not be read — treated as engaged" : "safety-core kill switch engaged (release on the Emergency page)")
        : null,
      !stops.reported ? "safety-core kill switch not reported" : null,
    ].filter(Boolean).join("; ");
    return [
      // Evidence: readiness is only stored when the admin/owner-gated endpoint
      // answered ok (it refuses any other session with 401/403).
      { id: "operator_auth", ok: r.ok === true, label: "Admin/operator authenticated", detail: "readiness endpoint accepted this session as admin/owner" },
      { id: "bridge_pinned", ok: b != null, label: "Master bridge pinned" },
      { id: "heartbeat", ok: fresh, label: `Bridge heartbeat fresh (<${MT5_HEARTBEAT_FRESH_BELOW_SECONDS}s)`, detail: b?.heartbeatAgeSeconds != null ? `${b.heartbeatAgeSeconds}s old` : "no heartbeat" },
      { id: "ea_version", ok: eaOk, label: `EA ≥ ${r.constants.MIN_LIVE_EA_VERSION}`, detail: b?.eaVersion ?? "—" },
      { id: "ea_on_live_chart", ok: liveAccountType, label: "EA attached to LIVE master MT5 chart" },
      { id: "read_only_off", ok: b?.readOnlyMode === false, label: "EA ReadOnlyMode=false" },
      { id: "enable_live_execution", ok: ea.enableLiveExecution === true, label: "EA EnableLiveExecution=true" },
      { id: "terminal_connected", ok: ea.terminalConnected === true, label: "EA terminal connected" },
      { id: "algo_trading_allowed", ok: ea.algoTradingAllowed === true, label: "EA algo trading allowed" },
      { id: "routing_shared", ok: !unread && g.accountRoutingMode === "SHARED_MASTER_MT5", label: "Routing = SHARED_MASTER_MT5", detail: settingsDetail },
      { id: "master_bridge_mode_live", ok: !unread && g.masterBridgeLiveEnabled, label: "Master bridge mode = live", detail: settingsDetail },
      { id: "shared_live_enabled", ok: !unread && g.sharedLiveTradingEnabled, label: "Shared live trading enabled", detail: settingsDetail },
      { id: "platform_mode_live", ok: !unread && g.platformMode === "LIVE", label: "Platform mode = LIVE", detail: settingsDetail },
      { id: "live_enabled", ok: !unread && g.liveEnabled, label: "liveEnabled flag = true", detail: settingsDetail },
      { id: "kill_released", ok: g.emergencyKillSwitch === false && stops.released, label: "Kill switches released (platform emergency stop and safety-core)", detail: engagedStops || undefined },
      { id: "approved_users", ok: r.approvedUsers.approvedCount > 0, label: "At least one user approved", detail: `${r.approvedUsers.approvedCount} approved` },
      { id: "user_limits", ok: usersWithCaps > 0 && usersWithCaps === r.approvedUsers.approvedCount, label: "Approved users have symbol/lot/risk caps", detail: `${usersWithCaps}/${r.approvedUsers.approvedCount} with caps` },
      // Nothing on this page checks these four (the readiness audit write is
      // best-effort and swallows failures), so they are "not checked".
      { id: "audit", ok: null, label: "Audit logging active", detail: "not checked" },
      { id: "queue_reachable", ok: null, label: "Command queue reachable", detail: "not checked" },
      { id: "attribution_reachable", ok: null, label: "shared_trade_attribution reachable", detail: "not checked" },
      { id: "demo_works", ok: null, label: "Demo/paper path still works (untouched by activation)", detail: "not checked" },
    ];
  }, [r]);
}

function ChecklistCard({ items }: { items: Check[] }) {
  const checked = items.filter(i => i.ok !== null);
  const passed = checked.filter(i => i.ok === true).length;
  const notChecked = items.length - checked.length;
  return (
    <Card><CardHeader className="pb-2">
      <CardTitle className="text-sm flex items-center gap-2">
        Activation checklist
        <Badge variant={passed === checked.length && notChecked === 0 ? "default" : "outline"} className="text-[10px]" data-testid="checklist-badge">
          {passed}/{checked.length} passed{notChecked > 0 ? ` · ${notChecked} not checked` : ""}
        </Badge>
      </CardTitle>
    </CardHeader><CardContent className="space-y-1">
      {items.map(i => (
        <div key={i.id} className="flex items-center gap-2 text-xs" data-testid={`check-${i.id}`} data-state={i.ok === true ? "pass" : i.ok === false ? "fail" : "not-checked"}>
          {i.ok === true && <CheckCircle2 className="h-3 w-3 text-emerald-400" />}
          {i.ok === false && <XCircle className="h-3 w-3 text-rose-400" />}
          {i.ok === null && <AlertCircle className="h-3 w-3 text-zinc-500" />}
          <span>{i.label}</span>
          {i.detail && <span className="text-muted-foreground ml-auto font-mono text-[10px]">{i.detail}</span>}
        </div>
      ))}
    </CardContent></Card>
  );
}

// ── Arm / Disarm Live Execution card ─────────────────────────────────────────
// Surfaced on the Readiness tab. This is the operator's one-click arm/disarm
// for the DB-backed `liveBrokerExecutionArmed` flag. The Arm button is not
// disabled by this page: it sends the activation phrase and the detected
// account / broker / server from readiness (nothing is typed), and the server
// refuses on an engaged platform emergency stop, an identity mismatch or a
// failing pre-arm check. The copy below says exactly that. Disarm is always
// allowed (fail-closed). All actions are audited server-side.
function ArmExecutionCard({
  readiness, onAfter,
}: { readiness: ReadinessResp | null; onAfter: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  // "armed": the arm endpoint set the operator arm. What that means for live
  // execution is read from the current readiness at render time, not assumed.
  const [msg, setMsg] = useState<string | "armed" | null>(null);
  if (!readiness) return null;
  const { state } = computeArmState(readiness);
  const required = readiness.requiredConfirmationPhrases.activate;
  const g = readiness.globalSwitches;
  const detectedAccount = readiness.liveAccount.detectedAccountNumber;
  const detectedBroker = readiness.liveAccount.detectedBrokerName;
  const detectedServer = readiness.liveAccount.detectedServerName;
  async function arm() {
    setBusy("arm"); setMsg(null);
    try {
      const r = await apiJson<{ ok: boolean; error?: string; mismatches?: string[]; failedChecks?: string[] }>(
        "/api/admin/live-shared/arm-live-execution",
        { method: "POST", body: JSON.stringify({
            confirmationPhrase: required,
            accountConfirm: detectedAccount ?? "", brokerConfirm: detectedBroker ?? "", serverConfirm: detectedServer ?? "",
            reason: reason || undefined,
        })},
      );
      setMsg(r.ok
        ? "armed"
        : `${r.error}${r.mismatches ? ` :: ${r.mismatches.join("; ")}` : ""}${r.failedChecks ? ` :: ${r.failedChecks.join(",")}` : ""}`);
      onAfter();
    } finally { setBusy(null); }
  }
  async function disarm() {
    setBusy("disarm"); setMsg(null);
    try {
      const r = await apiJson<{ ok: boolean; error?: string }>(
        "/api/admin/live-shared/disarm-live-execution",
        { method: "POST", body: JSON.stringify({ reason: reason || undefined }) },
      );
      setMsg(r.ok ? "DISARMED — server live broker execution disabled." : (r.error ?? "failed"));
      onAfter();
    } finally { setBusy(null); }
  }
  return (
    <Card data-testid="arm-execution-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm">Server live broker execution — arm / disarm</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="text-[11px] text-muted-foreground space-y-1">
          {settingsUnreadDetail(g) ? (
            <div data-testid="arm-db-flag-unread">
              DB flag <code className="font-mono">liveBrokerExecutionArmed</code>: could not be read ({settingsUnreadDetail(g)}).
            </div>
          ) : (
            <div>
              DB flag: <code className="font-mono">liveBrokerExecutionArmed = {String(g.liveBrokerExecutionArmedDb)}</code>
              {g.liveBrokerExecutionArmedAt && <> · armed at <code className="font-mono">{g.liveBrokerExecutionArmedAt}</code></>}
              {g.liveBrokerExecutionArmedBy != null && <> · by admin #{g.liveBrokerExecutionArmedBy}</>}
            </div>
          )}
          <div data-testid="arm-env-line">
            Env <code className="font-mono">ARX_LIVE_BROKER_EXECUTION_ENABLED</code>: {String(g.serverMasterSwitchEnvOnly)} (must be true for live execution: effective = env AND operator arm; unset = off. Set on the server, not on this page.)
          </div>
        </div>
        {state === "LOCKED" && (
          <Alert className="py-2 border-rose-500/40 bg-rose-500/10">
            <AlertTitle className="text-xs text-rose-200">Pre-arm checks failing — the server refuses Arm.</AlertTitle>
            <AlertDescription className="text-[11px] text-rose-200/80">Resolve the failing checks in the checklist above, then return here.</AlertDescription>
          </Alert>
        )}
        {state === "KILL_SWITCH_ACTIVE" && (() => {
          const stops = installWideStops(g);
          if (stops.emergencyStop) {
            return stops.emergencyStopUnread ? (
              <Alert className="py-2 border-rose-500/60 bg-rose-500/10" data-testid="arm-emergency-stop">
                <AlertTitle className="text-xs text-rose-200">Platform emergency stop could not be read — treated as engaged; the server refuses Arm.</AlertTitle>
                <AlertDescription className="text-[11px] text-rose-200/80">
                  The settings were not read ({stops.emergencyStopDetail}), so the stop is treated as
                  engaged, not observed engaged. There is nothing to release until it can be read:
                  Refresh, and check the server logs if it persists.
                </AlertDescription>
              </Alert>
            ) : (
              <Alert className="py-2 border-rose-500/60 bg-rose-500/10" data-testid="arm-emergency-stop">
                <AlertTitle className="text-xs text-rose-200">Platform emergency stop engaged — the server refuses Arm.</AlertTitle>
                <AlertDescription className="text-[11px] text-rose-200/80">Release it (Wizard step 9) before arming.</AlertDescription>
              </Alert>
            );
          }
          return stops.safetyCoreUnread ? (
            <Alert className="py-2 border-rose-500/60 bg-rose-500/10" data-testid="arm-safety-core-stop">
              <AlertTitle className="text-xs text-rose-200">Safety-core kill switch could not be read — treated as engaged.</AlertTitle>
              <AlertDescription className="text-[11px] text-rose-200/80">
                This report could not read the safety-core switch ({stops.safetyCoreDetail}), so it shows
                it as engaged (fail-closed), not as an observed engaged switch. The server's Arm check
                reads only the platform emergency stop, so it does not refuse Arm for this. The Risk
                Governor reads the switch again on every new live order. Refresh, and check the server
                logs if it persists.
              </AlertDescription>
            </Alert>
          ) : (
            <Alert className="py-2 border-rose-500/60 bg-rose-500/10" data-testid="arm-safety-core-stop">
              <AlertTitle className="text-xs text-rose-200">Safety-core kill switch engaged — no live order can go through.</AlertTitle>
              <AlertDescription className="text-[11px] text-rose-200/80">
                The Risk Governor refuses every new live order while it is engaged. The server's Arm
                check reads only the platform emergency stop, so it does not refuse Arm for this switch.
                Release it on the Emergency page.
              </AlertDescription>
            </Alert>
          );
        })()}
        {state === "LIVE_BROKER_EXECUTION_ENABLED" && (
          <Alert className="py-2 border-emerald-500/60 bg-emerald-500/10">
            <AlertTitle className="text-xs text-emerald-200">Currently ARMED.</AlertTitle>
            <AlertDescription className="text-[11px] text-emerald-200/80">Use Disarm below to fail-closed immediately. Audit row is written.</AlertDescription>
          </Alert>
        )}
        {state === "ARMED_ENV_OFF" && (
          <Alert className="py-2 border-amber-500/60 bg-amber-500/10" data-testid="arm-env-off">
            <AlertTitle className="text-xs text-amber-200">Operator armed, but ARX_LIVE_BROKER_EXECUTION_ENABLED is not set — live execution stays off.</AlertTitle>
            <AlertDescription className="text-[11px] text-amber-200/80">
              Effective live broker execution = env AND operator arm. Arming again changes nothing;
              set the env var on the server to enable it, or Disarm below.
            </AlertDescription>
          </Alert>
        )}
        {state === "READY_TO_ARM" && (
          <Alert className="py-2 border-amber-500/60 bg-amber-500/10">
            <AlertTitle className="text-xs text-amber-200">Ready to arm.</AlertTitle>
            <AlertDescription className="text-[11px] text-amber-200/80">
              Arm is one click and nothing is typed: it sends the activation phrase and the detected
              account / broker / server for you. The server compares them with the bridge it detects at
              that moment, re-validates the pre-arm checks, and refuses on any mismatch or failure.
            </AlertDescription>
          </Alert>
        )}
        <div className="grid grid-cols-1 gap-2">
          <div>
            <Label className="text-xs">Reason (optional, recorded in audit log)</Label>
            <Input data-testid="arm-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. first live test" />
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button data-testid="arm-button" disabled={busy === "arm"} onClick={arm}
            className="bg-emerald-600 hover:bg-emerald-500 text-white disabled:opacity-40">
            {busy === "arm" ? "Arming…" : "Arm live execution"}
          </Button>
          <Button data-testid="disarm-button" variant="destructive"
            disabled={!g.liveBrokerExecutionArmedDb || busy != null} onClick={disarm}>
            {busy === "disarm" ? "Disarming…" : "Disarm"}
          </Button>
        </div>
        {msg && <div className="text-xs font-mono text-amber-300" data-testid="arm-msg">{msg === "armed" ? armedMessage(g) : msg}</div>}
      </CardContent>
    </Card>
  );
}

/**
 * After a successful Arm. The arm endpoint sets the operator arm only (it does
 * not read the env var), and effective live broker execution = env
 * ARX_LIVE_BROKER_EXECUTION_ENABLED AND operator arm, so the message says what
 * the latest readiness shows instead of claiming execution is enabled.
 */
function armedMessage(g: ReadinessResp["globalSwitches"]): string {
  if (g.serverMasterSwitchEnvOnly !== true) {
    return "ARMED — operator arm set. Live broker execution stays off: ARX_LIVE_BROKER_EXECUTION_ENABLED is not true on the server (effective = env AND operator arm).";
  }
  if (g.serverMasterSwitchEnabled === true) {
    return "ARMED — operator arm set; live broker execution is enabled (env AND operator arm, as of the latest readiness).";
  }
  return "ARMED — operator arm set. Readiness does not yet report effective live broker execution as on; see the state above.";
}

// ── Activation Wizard ────────────────────────────────────────────────────────
const WIZARD_STEPS: Array<{ id: string; label: string; checks: string[] }> = [
  { id: "operator", label: "1. Confirm operator identity", checks: ["operator_auth"] },
  { id: "pin", label: "2. Pin / refresh master bridge", checks: ["bridge_pinned"] },
  { id: "hb", label: "3. Verify EA heartbeat + version", checks: ["heartbeat", "ea_version"] },
  { id: "inputs", label: "4. Verify EA live inputs", checks: ["read_only_off", "ea_on_live_chart"] },
  { id: "routing", label: "5. Set routing → SHARED_MASTER_MT5", checks: ["routing_shared"] },
  { id: "bridge_live", label: "6. Set master bridge mode → live", checks: ["master_bridge_mode_live"] },
  { id: "platform_live", label: "7. Set platform mode → LIVE", checks: ["platform_mode_live"] },
  { id: "user_limits", label: "8. Confirm user approval limits", checks: ["approved_users", "user_limits"] },
  { id: "kill", label: "9. Release kill switch", checks: ["kill_released"] },
  { id: "dry_validate", label: "10. Run dry validation (test-connection)", checks: [] },
  { id: "smoke", label: "11. Run command-queue smoke test", checks: [] },
  { id: "summary", label: "12. Confirm activation summary (use Arm card below)", checks: [] },
];

function ActivationWizard({
  readiness, loadError, checklist, onAfterStep,
}: { readiness: ReadinessResp | null; loadError: string | null; checklist: Check[]; onAfterStep: () => void }) {
  const [phrase, setPhrase] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [copyMsg, setCopyMsg] = useState<string | null>(null);
  if (!readiness) return <ReadinessPending loadError={loadError} />;
  const required = readiness.requiredConfirmationPhrases.activate;
  const phraseOk = phrase === required;
  const detectedAccount = readiness.liveAccount.detectedAccountNumber;
  const detectedBroker = readiness.liveAccount.detectedBrokerName;
  const detectedServer = readiness.liveAccount.detectedServerName;
  // The setting steps ask only for the typed phrase (the /activate-step
  // endpoint checks nothing else). The detected identity below is shown for
  // reference; this wizard does not collect or compare an identity
  // confirmation.
  const allConfirmOk = phraseOk;
  const checkOk = (id: string) => checklist.find(c => c.id === id)?.ok === true;
  async function copy(text: string | null, label: string) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      setCopyMsg(`${label} copied`);
      setTimeout(() => setCopyMsg(null), 1500);
    } catch {
      setCopyMsg(`copy failed`);
    }
  }

  async function call(body: Record<string, unknown>, label: string) {
    setBusy(label); setMsg(null);
    try {
      const r = await apiJson<{ ok: boolean; error?: string }>("/api/admin/live-shared/activate-step", {
        method: "POST", body: JSON.stringify({ confirmationPhrase: required, ...body }),
      });
      setMsg(r.ok ? `${label}: OK` : `${label}: ${r.error ?? "failed"}`);
      onAfterStep();
    } finally { setBusy(null); }
  }
  // Owner decision 1: activation never releases a stop; the release is its own
  // audited operation (POST /api/admin/trading/reset-kill, reason required).
  async function releaseStop() {
    const reason = window.prompt("Reason for releasing the emergency stop (audited, at least 4 characters). This also disarms live execution:")?.trim() ?? "";
    if (reason.length < 4) { setMsg("release-kill: a reason of at least 4 characters is required"); return; }
    setBusy("release-kill"); setMsg(null);
    try {
      const r = await apiJson<{ ok: boolean; error?: string }>("/api/admin/trading/reset-kill", {
        method: "POST", body: JSON.stringify({ reason }),
      });
      setMsg(r.ok ? "release-kill: OK — live execution disarmed; re-arm to resume live dispatch" : `release-kill: ${r.error ?? "failed"}`);
      onAfterStep();
    } finally { setBusy(null); }
  }
  async function testConnection() {
    setBusy("test-connection"); setMsg(null);
    try {
      const r = await apiJson<{ ok: boolean; preflight?: { decision: string; primaryReason?: string } }>("/api/admin/live-shared/test-connection", { method: "POST" });
      setMsg(`dry validate: decision=${r.preflight?.decision ?? "n/a"} reason=${r.preflight?.primaryReason ?? "—"}`);
    } finally { setBusy(null); }
  }
  async function smoke() {
    setBusy("smoke"); setMsg(null);
    try {
      const r = await runSmokeTest();
      setMsg("data" in r ? `smoke: ${smokeResultText(r.data)}` : `smoke: could not be loaded — ${r.error}`);
    } finally { setBusy(null); }
  }

  return (
    <Card><CardHeader className="pb-2">
      <CardTitle className="text-sm">Activation wizard</CardTitle>
    </CardHeader><CardContent className="space-y-3">
      <Alert className="py-2"><AlertTitle className="text-xs">Steps cannot be skipped.</AlertTitle>
        <AlertDescription className="text-[11px]">
          Each step writes to <code>global_trading_settings</code> through the audited
          <code> /activate-step</code> endpoint, which requires the typed phrase
          <strong> {required}</strong> on every call. Steps 10–11 are read-only dry-runs.
        </AlertDescription>
      </Alert>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 items-start">
        <div>
          <Label className="text-xs">Typed confirmation phrase</Label>
          <Input data-testid="wizard-phrase" value={phrase} onChange={(e) => setPhrase(e.target.value)}
            placeholder={required} className="font-mono" />
          <div className="text-[10px] text-muted-foreground mt-1">
            Must exactly equal <code className="font-mono">{required}</code>.
          </div>
        </div>
        <div data-testid="wizard-detected-identity">
          <Label className="text-xs">Detected master bridge (for reference — not confirmed by this wizard)</Label>
          <div className="border border-zinc-800/60 rounded p-2 space-y-1 text-[11px]">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground w-16">Account</span>
              <span className="font-mono" data-testid="detected-account">{detectedAccount ?? "—"}</span>
              <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[10px] ml-auto"
                disabled={!detectedAccount}
                onClick={() => copy(detectedAccount, "Account")}
                data-testid="copy-account">Copy</Button>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground w-16">Broker</span>
              <span className="font-mono" data-testid="detected-broker">{detectedBroker ?? "—"}</span>
              <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[10px] ml-auto"
                disabled={!detectedBroker}
                onClick={() => copy(detectedBroker, "Broker")}
                data-testid="copy-broker">Copy</Button>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground w-16">Server</span>
              <span className="font-mono" data-testid="detected-server">{detectedServer ?? "—"}</span>
              <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[10px] ml-auto"
                disabled={!detectedServer}
                onClick={() => copy(detectedServer, "Server")}
                data-testid="copy-server">Copy</Button>
            </div>
          </div>
          <div className="text-[10px] text-muted-foreground mt-1">
            The setting steps need only the typed phrase. Bridge identity is compared by the server
            only when you Arm (Readiness tab).
          </div>
          {!detectedAccount && (
            <div className="text-[10px] text-amber-300 mt-1">
              No live EA detected — earlier checklist gates will block activation.
            </div>
          )}
          {copyMsg && <div className="text-[10px] text-emerald-300 mt-1" data-testid="copy-msg">{copyMsg}</div>}
        </div>
      </div>
      {msg && <div className="text-xs font-mono text-amber-300">{msg}</div>}
      <ol className="space-y-1.5">
        {WIZARD_STEPS.map((s, idx) => {
          const ok = s.checks.length === 0 ? null : s.checks.every(checkOk);
          const prevOk = idx === 0 || WIZARD_STEPS.slice(0, idx).every(p =>
            p.checks.length === 0 || p.checks.every(checkOk));
          return (
            <li key={s.id} className="flex items-center gap-2 text-xs border border-zinc-800/40 rounded p-2">
              {ok === true && <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />}
              {ok === false && <XCircle className="h-3.5 w-3.5 text-rose-400" />}
              {ok === null && <AlertCircle className="h-3.5 w-3.5 text-zinc-500" />}
              <span className={prevOk ? "" : "text-muted-foreground"}>{s.label}</span>
              <span className="ml-auto flex gap-1">
                {s.id === "routing" && <Button size="sm" variant="outline" disabled={!allConfirmOk || !prevOk || busy != null} onClick={() => call({ accountRoutingMode: "SHARED_MASTER_MT5" }, "routing")} data-testid="wiz-routing">Apply</Button>}
                {s.id === "bridge_live" && <Button size="sm" variant="outline" disabled={!allConfirmOk || !prevOk || busy != null} onClick={() => call({ masterBridgeLiveEnabled: true, sharedLiveTradingEnabled: true }, "bridge-live")} data-testid="wiz-bridge-live">Apply</Button>}
                {s.id === "platform_live" && <Button size="sm" variant="destructive" disabled={!allConfirmOk || !prevOk || busy != null} onClick={() => call({ platformMode: "LIVE", liveEnabled: true }, "platform-live")} data-testid="wiz-platform-live">Apply</Button>}
                {s.id === "kill" && <Button size="sm" variant="destructive" disabled={!allConfirmOk || !prevOk || busy != null} onClick={() => void releaseStop()} data-testid="wiz-release-kill">Release</Button>}
                {s.id === "dry_validate" && <Button size="sm" variant="outline" disabled={busy != null} onClick={testConnection} data-testid="wiz-dry">Run</Button>}
                {s.id === "smoke" && <Button size="sm" variant="outline" disabled={busy != null} onClick={smoke} data-testid="wiz-smoke">Run</Button>}
              </span>
            </li>
          );
        })}
      </ol>
    </CardContent></Card>
  );
}

// ── Bridge / EA tab ──────────────────────────────────────────────────────────
function BridgeTab({
  readiness, loadError, onAction, setActionMsg,
}: { readiness: ReadinessResp | null; loadError: string | null; onAction: () => void; setActionMsg: (s: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  async function refresh() {
    setBusy(true); setActionMsg(null);
    try {
      const r = await apiJson<{ ok: boolean; preflight?: { decision: string; primaryReason?: string } }>("/api/admin/live-shared/test-connection", { method: "POST" });
      setActionMsg(`test-connection: ${r.preflight?.decision ?? "n/a"} ${r.preflight?.primaryReason ?? ""}`.trim());
      onAction();
    } finally { setBusy(false); }
  }
  const b = readiness?.liveAccount.pinnedBridge ?? null;
  return (
    <Card><CardHeader className="pb-2 flex flex-row items-center justify-between">
      <CardTitle className="text-sm">Bridge / EA</CardTitle>
      <Button size="sm" variant="outline" disabled={busy} onClick={refresh} data-testid="bridge-test-connection">Refresh snapshot</Button>
    </CardHeader><CardContent className="space-y-1">
      {!readiness && <ReadinessPending loadError={loadError} />}
      {readiness && !b && <Alert className="py-2"><AlertTitle className="text-xs">No master bridge pinned.</AlertTitle></Alert>}
      {b && (
        <>
          {row("Connection ID", `#${b.connectionId}`)}
          {row("Mode", b.mode)}
          {row("Account type", b.accountType, b.accountType === "live" || b.accountType === "real")}
          {row("Account (masked)", b.accountNumberMasked ?? "—")}
          {row("Broker", b.brokerName ?? "—")}
          {row("EA version", b.eaVersion ?? "—", b.eaVersion != null && b.eaVersion >= (readiness?.constants.MIN_LIVE_EA_VERSION ?? "1.27"))}
          {row("Heartbeat", `${b.heartbeatAgeSeconds ?? "—"}s`, isHeartbeatAgeSecondsFresh(b.heartbeatAgeSeconds))}
          {row("ReadOnlyMode", String(b.readOnlyMode), b.readOnlyMode === false)}
        </>
      )}
    </CardContent></Card>
  );
}

// ── Users tab ────────────────────────────────────────────────────────────────
function UsersTab({ readiness, loadError }: { readiness: ReadinessResp | null; loadError: string | null }) {
  if (!readiness) return <ReadinessPending loadError={loadError} />;
  const rows = readiness.approvedUsers.rows;
  return (
    <Card><CardHeader className="pb-2"><CardTitle className="text-sm">Approved users ({readiness.approvedUsers.approvedCount} / active {readiness.approvedUsers.activeCount})</CardTitle></CardHeader><CardContent>
      {rows.length === 0 && <div className="text-xs text-muted-foreground italic">none</div>}
      <ul className="space-y-1 text-xs">
        {rows.map(u => (
          <li key={u.userId} className="flex items-center gap-2 border-b border-zinc-800/40 py-1">
            <Badge variant={u.approved ? "default" : "outline"} className="text-[10px]">{u.status}</Badge>
            <span className="font-mono">{u.email ?? `user#${u.userId}`}</span>
            <span className="text-muted-foreground hidden sm:inline">maxLot {String(u.maxLot ?? "—")} · maxPos {u.maxOpenPositions ?? "—"} · cap ${String(u.dailyLossLimitUsd ?? "—")}</span>
            <span className="ml-auto text-[10px] text-muted-foreground hidden md:inline">{u.scannerLiveEnabled ? "scanner-live" : ""}</span>
          </li>
        ))}
      </ul>
    </CardContent></Card>
  );
}

// ── Commands tab ─────────────────────────────────────────────────────────────
function CommandsTab() {
  const [data, setData] = useState<QueueResp | null>(null);
  const [busy, setBusy] = useState(false);
  const [filters, setFilters] = useState({ status: "", symbol: "", errorOnly: false });
  const [stalePhrase, setStalePhrase] = useState("");
  const [staleMins, setStaleMins] = useState(15);
  const [msg, setMsg] = useState<string | null>(null);

  async function load() {
    setBusy(true);
    try {
      const qs = new URLSearchParams();
      if (filters.status) qs.set("status", filters.status);
      if (filters.symbol) qs.set("symbol", filters.symbol);
      if (filters.errorOnly) qs.set("errorOnly", "true");
      const r = await apiJson<QueueResp>(`/api/admin/live-shared/command-queue?${qs.toString()}`);
      setData(r);
    } finally { setBusy(false); }
  }
  useEffect(() => { void load(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function cancelStale() {
    setBusy(true); setMsg(null);
    try {
      const r = await apiJson<{ ok: boolean; cancelledCount?: number; error?: string }>("/api/admin/live-shared/cancel-stale-commands", {
        method: "POST",
        body: JSON.stringify({ confirmationPhrase: stalePhrase, olderThanMinutes: staleMins }),
      });
      setMsg(r.ok ? `cancelled ${r.cancelledCount}` : `failed: ${r.error}`);
      await load();
    } finally { setBusy(false); }
  }

  const required = data?.requiredConfirmationPhrases.cancelStale ?? "CANCEL STALE COMMANDS";

  return (
    <Card><CardHeader className="pb-2">
      <CardTitle className="text-sm">Command queue</CardTitle>
    </CardHeader><CardContent className="space-y-3">
      <div className="flex flex-wrap gap-2 items-end">
        <div><Label className="text-[10px]">Status</Label>
          <Input className="h-8 w-40" value={filters.status} onChange={e => setFilters({ ...filters, status: e.target.value })} placeholder="LIVE_BLOCKED…" data-testid="q-status" /></div>
        <div><Label className="text-[10px]">Symbol</Label>
          <Input className="h-8 w-28" value={filters.symbol} onChange={e => setFilters({ ...filters, symbol: e.target.value })} placeholder="EURUSD" data-testid="q-symbol" /></div>
        <label className="text-xs flex items-center gap-1">
          <input type="checkbox" checked={filters.errorOnly} onChange={e => setFilters({ ...filters, errorOnly: e.target.checked })} data-testid="q-error-only" /> errors only
        </label>
        <Button size="sm" variant="outline" onClick={load} disabled={busy} data-testid="q-apply">Apply</Button>
      </div>

      {data && (
        <div className="flex flex-wrap gap-1 text-[10px]">
          {Object.entries(data.counts).map(([s, n]) => (
            <Badge key={s} variant="outline" className="font-mono">{s}: {n}</Badge>
          ))}
        </div>
      )}

      <details className="text-xs border border-zinc-800/60 rounded p-2">
        <summary className="cursor-pointer text-amber-300">Cancel stale queued commands</summary>
        <div className="mt-2 flex flex-wrap items-end gap-2">
          <div><Label className="text-[10px]">Older than (min)</Label>
            <Input className="h-8 w-24" type="number" value={staleMins} onChange={e => setStaleMins(Number(e.target.value) || 15)} data-testid="stale-mins" /></div>
          <div className="flex-1 min-w-[200px]"><Label className="text-[10px]">Confirmation phrase</Label>
            <Input className="h-8 font-mono" value={stalePhrase} onChange={e => setStalePhrase(e.target.value)} placeholder={required} data-testid="stale-phrase" /></div>
          <Button size="sm" variant="destructive" disabled={stalePhrase !== required || busy} onClick={cancelStale} data-testid="stale-cancel">Cancel stale</Button>
        </div>
        {msg && <div className="mt-1 text-amber-300 font-mono text-[10px]">{msg}</div>}
      </details>

      <ul className="space-y-1 text-xs">
        {(data?.rows ?? []).map(r => (
          <li key={r.id} className="flex items-center gap-2 border-b border-zinc-800/40 py-1">
            <Badge variant={r.status === "LIVE_BLOCKED" || r.status === "LIVE_REJECTED" ? "destructive" : "outline"} className="text-[10px]">{r.status}</Badge>
            <span className="font-mono">u#{r.userId} {r.symbol ?? "—"} {r.side ?? ""} {String(r.requestedVolume ?? "")}</span>
            {r.brokerTicket && <span className="font-mono text-emerald-300">#{r.brokerTicket}</span>}
            {r.rejectionReason && (
              <details className="text-rose-300"><summary className="cursor-pointer">why?</summary>
                <div className="font-mono text-[10px] mt-1">{r.rejectionReason}</div>
              </details>
            )}
            <span className="ml-auto text-[10px] text-muted-foreground hidden md:inline">{r.createdAt ?? ""}</span>
          </li>
        ))}
        {data && data.rows.length === 0 && <li className="text-muted-foreground italic">no rows</li>}
      </ul>
    </CardContent></Card>
  );
}

// ── Smoke tests tab ──────────────────────────────────────────────────────────
function SmokeTab() {
  const [data, setData] = useState<SmokeResp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function run() {
    setBusy(true);
    try {
      const r = await runSmokeTest();
      if ("data" in r) { setData(r.data); setError(null); }
      else { setData(null); setError(r.error); }
    } finally { setBusy(false); }
  }
  return (
    <Card><CardHeader className="pb-2 flex flex-row items-center justify-between">
      <CardTitle className="text-sm">Activation smoke test</CardTitle>
      <Button size="sm" disabled={busy} onClick={run} data-testid="smoke-run">{busy ? "Running…" : "Run smoke test"}</Button>
    </CardHeader><CardContent className="space-y-2">
      {!data && !error && <div className="text-xs text-muted-foreground italic">Read-only probe: 11 sub-checks, some of which it cannot exercise (shown as not checked). No EA contact, no DB writes (except audit row).</div>}
      {error && <div className="text-xs text-rose-300" data-testid="smoke-error">Smoke test could not be loaded: {error}</div>}
      {data && (
        <>
          <div className="text-xs" data-testid="smoke-result">Result: <strong>{smokeResultText(data)}</strong> · bridge gate: <code>{data.bridgeGate.decision}</code></div>
          <ul className="space-y-1 text-xs">
            {data.checks.map(c => (
              <li key={c.id} className="flex items-center gap-2" data-testid={`smoke-check-${c.id}`} data-status={smokeStatus(c)}>
                {smokeStatus(c) === "pass" ? <CheckCircle2 className="h-3 w-3 text-emerald-400" />
                  : smokeStatus(c) === "not_checked" ? <AlertCircle className="h-3 w-3 text-zinc-500" aria-label="not checked" />
                  : <XCircle className="h-3 w-3 text-rose-400" />}
                <span>{c.label}</span>
                {smokeStatus(c) === "not_checked" && <span className="text-[10px] text-muted-foreground">(not checked)</span>}
                <span className="ml-auto font-mono text-[10px] text-muted-foreground">{c.detail}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </CardContent></Card>
  );
}

// ── Micro test tab ───────────────────────────────────────────────────────────
// The validate/execute endpoints route through the SESSION user (`uid(req)`)
// — there is no admin asUserId override (deliberate: it would be a per-user
// isolation bypass). The operator must therefore be an APPROVED MASTER LIVE
// user themselves to run the micro test. If you need to test as someone
// else, use their session.
function MicroTestTab({ readiness }: { readiness: ReadinessResp | null }) {
  const [symbol, setSymbol] = useState("EURUSD");
  const [lot, setLot] = useState("0.01");
  const [sl, setSL] = useState("");
  const [tp, setTP] = useState("");
  const [phrase, setPhrase] = useState("");
  const [validated, setValidated] = useState<unknown | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const REQUIRED_QUEUE = "QUEUE MICRO LIVE TEST";
  const REQUIRED_EXECUTE = "EXECUTE LIVE SHARED";

  async function validate() {
    setBusy(true); setMsg(null); setValidated(null);
    try {
      const r = await apiJson<{ ok: boolean; stage?: string; primaryReason?: string }>("/api/trades/live-shared/validate", {
        method: "POST",
        body: JSON.stringify({ symbol, side: "BUY", lotSize: Number(lot), stopLoss: Number(sl), takeProfit: Number(tp) || null, sourcePage: "admin-micro-test" }),
      });
      setValidated(r);
      setMsg(r.ok ? `validate: ${r.stage}` : `validate blocked: ${r.primaryReason ?? "unknown"}`);
    } finally { setBusy(false); }
  }
  async function execute() {
    if (phrase !== REQUIRED_QUEUE) { setMsg(`type "${REQUIRED_QUEUE}" first`); return; }
    setBusy(true); setMsg(null);
    try {
      const r = await apiJson<{ ok: boolean; commandId?: string; primaryReason?: string }>("/api/trades/live-shared/execute", {
        method: "POST",
        body: JSON.stringify({
          symbol, side: "BUY", lotSize: Number(lot), stopLoss: Number(sl), takeProfit: Number(tp) || null,
          sourcePage: "admin-micro-test",
          confirmationIntent: REQUIRED_EXECUTE,
        }),
      });
      setMsg(r.ok ? `queued: ${r.commandId}` : `blocked: ${r.primaryReason}`);
    } finally { setBusy(false); }
  }

  const canExec = validated != null && phrase === REQUIRED_QUEUE && sl !== "" && Number(lot) <= 0.01;
  // Only a loaded readiness can say there are no approved users.
  const noApproved = readiness != null && readiness.approvedUsers.approvedCount === 0;

  return (
    <Card><CardHeader className="pb-2"><CardTitle className="text-sm">Micro live test (operator runs as self)</CardTitle></CardHeader><CardContent className="space-y-2">
      <Alert className="py-2">
        <AlertTitle className="text-xs">Reuses the full validate→execute pipeline.</AlertTitle>
        <AlertDescription className="text-[11px]">
          The endpoints route through the current session, so the operator must be an APPROVED master-live user
          themselves. Per-user isolation is preserved — there is no admin <code>asUserId</code> override.
          Cannot bypass any of the 16 gates, kill switch, env hard-kill, or per-user limits.
          {noApproved && <span className="block mt-1 text-rose-300">No approved users on the system yet.</span>}
        </AlertDescription>
      </Alert>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
        <div><Label className="text-[10px]">Symbol</Label><Input className="h-8" value={symbol} onChange={e => setSymbol(e.target.value)} data-testid="micro-symbol" /></div>
        <div><Label className="text-[10px]">Lot (≤0.01)</Label><Input className="h-8" type="number" step="0.01" value={lot} onChange={e => setLot(e.target.value)} data-testid="micro-lot" /></div>
        <div><Label className="text-[10px]">SL (required)</Label><Input className="h-8" type="number" step="0.0001" value={sl} onChange={e => setSL(e.target.value)} data-testid="micro-sl" /></div>
        <div><Label className="text-[10px]">TP</Label><Input className="h-8" type="number" step="0.0001" value={tp} onChange={e => setTP(e.target.value)} data-testid="micro-tp" /></div>
      </div>
      <div className="flex gap-2 items-end">
        <Button size="sm" variant="outline" disabled={busy || sl === ""} onClick={validate} data-testid="micro-validate">Validate</Button>
        <div className="flex-1"><Label className="text-[10px]">Confirmation phrase</Label>
          <Input className="h-8 font-mono" value={phrase} onChange={e => setPhrase(e.target.value)} placeholder={REQUIRED_QUEUE} data-testid="micro-phrase" /></div>
        <Button size="sm" variant="destructive" disabled={busy || !canExec} onClick={execute} data-testid="micro-execute"><Zap className="h-3 w-3 mr-1" /> Queue micro test</Button>
      </div>
      {msg && <div className="text-xs font-mono text-amber-300">{msg}</div>}
    </CardContent></Card>
  );
}

// ── Rollback tab ─────────────────────────────────────────────────────────────
function RollbackTab({ onDone, setActionMsg }: { onDone: () => void; setActionMsg: (s: string | null) => void }) {
  const [phrase, setPhrase] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const REQUIRED = "ROLL BACK LIVE SHARED TRADING";
  async function rollback() {
    if (phrase !== REQUIRED) return;
    if (!confirm("Engage rollback? This disables shared live + engages kill switch + cancels queued commands.")) return;
    setBusy(true);
    try {
      const r = await apiJson<{ ok: boolean; rollback?: { cancelledCommandsCount: number }; error?: string }>("/api/admin/live-shared/rollback", {
        method: "POST", body: JSON.stringify({ confirmationPhrase: REQUIRED, reason: reason || undefined }),
      });
      setActionMsg(r.ok ? `rollback: cancelled ${r.rollback?.cancelledCommandsCount} command(s); kill switch engaged` : `rollback failed: ${r.error}`);
      onDone();
    } finally { setBusy(false); }
  }
  return (
    <Card><CardHeader className="pb-2"><CardTitle className="text-sm flex items-center gap-2"><RotateCcw className="h-4 w-4 text-rose-400" /> Emergency rollback</CardTitle></CardHeader><CardContent className="space-y-2">
      <Alert variant="destructive" className="py-2"><AlertTitle className="text-xs">Engages kill switch, disables shared live, cancels queued commands the EA hasn't picked up.</AlertTitle>
        <AlertDescription className="text-[11px]">Audit logs, trade history, demo/paper, already-picked commands are preserved.</AlertDescription>
      </Alert>
      <Label className="text-xs">Reason (audited)</Label>
      <Input value={reason} onChange={e => setReason(e.target.value)} placeholder="why are you rolling back?" data-testid="rb-reason" />
      <Label className="text-xs">Confirmation phrase</Label>
      <Input className="font-mono" value={phrase} onChange={e => setPhrase(e.target.value)} placeholder={REQUIRED} data-testid="rb-phrase" />
      <Button variant="destructive" disabled={busy || phrase !== REQUIRED} onClick={rollback} data-testid="rb-execute">Roll back live shared trading</Button>
    </CardContent></Card>
  );
}

// ── Audit tab ────────────────────────────────────────────────────────────────
function AuditTab({ readiness, loadError }: { readiness: ReadinessResp | null; loadError: string | null }) {
  if (!readiness) return <ReadinessPending loadError={loadError} />;
  return (
    <Card><CardHeader className="pb-2"><CardTitle className="text-sm">Recent admin actions (last 50)</CardTitle></CardHeader><CardContent>
      <ul className="space-y-1 text-xs">
        {readiness.recentAudit.map(a => (
          <li key={a.id} className="flex items-center gap-2 border-b border-zinc-800/40 py-1">
            <Badge variant="outline" className="text-[10px]">{a.adminRole}</Badge>
            <span className="font-mono">{a.action}</span>
            <span className="ml-auto text-[10px] text-muted-foreground">admin#{a.adminId} · {a.createdAt ?? ""}</span>
          </li>
        ))}
        {readiness.recentAudit.length === 0 && <li className="text-muted-foreground italic">no entries</li>}
      </ul>
    </CardContent></Card>
  );
}
