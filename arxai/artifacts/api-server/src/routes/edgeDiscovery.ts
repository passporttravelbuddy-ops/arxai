// (W) Build W — AI Edge Discovery Engine routes.
//
// ISOLATION: reads trade_journal + paper_orders + post_trade_debriefs.
// Never references live trades / mt5_* / safetyCore / canPlaceTrades / risk
// mutation surfaces. Reports are advisory historical analytics, not signals.
//
// OWNERSHIP: reports and warnings are built from, stamped with, and read by
// req.authUser only.

import { Router } from "express";
import {
  db, edgeDiscoveryReportsTable, edgeWarningsTable,
  tradeJournalTable, paperOrdersTable, postTradeDebriefsTable,
  vaultEventsTable,
} from "@workspace/db";
import { and, desc, eq } from "drizzle-orm";
import { requireUser } from "../lib/auth/middleware.js";
import { z } from "zod/v4";

const router = Router();
const EDGE_DISCLAIMER =
  "Edge reports are historical probability summaries. Past performance is NOT predictive — no setup is a proven strategy or a guarantee of future profit. Always weigh sample size and confidence.";

function ok(res: import("express").Response, body: Record<string, unknown>) {
  return res.json({ ...body, system: "edge", disclaimer: EDGE_DISCLAIMER });
}
function fail(res: import("express").Response, status: number, error: string, extra?: Record<string, unknown>) {
  return res.status(status).json({ error, ...(extra ?? {}), system: "edge", disclaimer: EDGE_DISCLAIMER });
}
async function vaultEdge(kind: string, severity: "INFO"|"WARN", payload: Record<string, unknown>) {
  await db.insert(vaultEventsTable).values({
    kind, severity, source: "SYSTEM", truthDomain: "BEHAVIOR",
    summary: kind, payload: { ...payload, edge: true },
    reasons: [], blockers: [], generatedAtIso: new Date().toISOString(),
  }).catch(() => { /* non-fatal */ });
}

// ── Status thresholds (intentionally conservative) ─────────────────────────
// Per spec: STRONG_EDGE only with adequate sample, INSUFFICIENT_DATA when low,
// negative expectancy → WEAK or NO edge.
const MIN_SAMPLE_FOR_LABEL    = 10;   // below this → INSUFFICIENT_DATA always
const MIN_SAMPLE_FOR_STRONG   = 30;
const STRONG_PF               = 1.6;
const DEVELOPING_PF           = 1.2;
// STRONG_EDGE also needs the average decisive trade to sit at least this many
// standard errors above zero (one-sided, about 2.5% by chance on a normal
// approximation). A profit factor of 1.6 over 30 trades alone is often luck.
const MIN_T_FOR_STRONG        = 2;

const GroupBy = z.enum(["symbol","strategy","emotion","direction"]);
const GenerateBody = z.object({
  groupBy: GroupBy.default("symbol"),
  symbol: z.string().optional(),         // optional pre-filter
  strategy: z.string().optional(),
});

interface TradeLike {
  id: number; symbol: string; strategy: string | null;
  direction: string | null; emotion: string | null;
  pnl: number; entryPrice?: number | null; exitPrice?: number | null;
  stopLoss?: number | null; takeProfit?: number | null;
  source: "JOURNAL" | "PAPER";
}

// Aggregator stats per bucket
interface Bucket {
  trades: TradeLike[];
  wins: number; losses: number;
  grossWin: number; grossLoss: number;
  rrSum: number; rrCount: number;
}
const newBucket = (): Bucket => ({ trades: [], wins: 0, losses: 0, grossWin: 0, grossLoss: 0, rrSum: 0, rrCount: 0 });

function classify(pnl: number): "WIN"|"LOSS"|"BE" {
  if (pnl > 0.0001) return "WIN";
  if (pnl < -0.0001) return "LOSS";
  return "BE";
}
function bucketKey(t: TradeLike, by: z.infer<typeof GroupBy>): string {
  switch (by) {
    case "symbol":    return t.symbol || "UNKNOWN";
    case "strategy":  return t.strategy || "UNKNOWN";
    case "emotion":   return t.emotion || "UNTAGGED";
    case "direction": return t.direction || "UNKNOWN";
  }
}

// Stored in profit_factor when a slice has wins but no losing trade (gross
// loss 0 → the ratio is undefined). It is a storage marker, never a measured
// value: it must not qualify a slice for STRONG_EDGE, must not lift
// confidence, and must never be printed as "PF 999.00".
export const PF_NO_LOSSES_MARKER = 999;

interface Stats {
  sampleSize: number; winRate: number; averageRr: number;
  expectancy: number; profitFactor: number;
  /** false when there is no losing trade, so profitFactor is the marker. */
  profitFactorMeasured: boolean;
  /**
   * Mean P&L of the decisive trades (wins and losses) divided by its standard
   * error: how many standard errors the average trade sits above zero. null
   * with fewer than two decisive trades. Infinity when every one is the same
   * positive amount.
   */
  tStat: number | null;
}

function meanPnlT(b: Bucket): number | null {
  const pnls = b.trades.map((t) => t.pnl).filter((p) => classify(p) !== "BE");
  const n = pnls.length;
  if (n < 2) return null;
  const mean = pnls.reduce((a, c) => a + c, 0) / n;
  const variance = pnls.reduce((a, c) => a + (c - mean) ** 2, 0) / (n - 1);
  if (variance === 0) return mean > 0 ? Number.POSITIVE_INFINITY : mean < 0 ? Number.NEGATIVE_INFINITY : 0;
  return mean / Math.sqrt(variance / n);
}

function computeStats(b: Bucket): Stats {
  const sample = b.wins + b.losses;       // ignore breakevens for win-rate base
  if (sample === 0) return { sampleSize: 0, winRate: 0, averageRr: 0, expectancy: 0, profitFactor: 0, profitFactorMeasured: false, tStat: null };
  const winRate = b.wins / sample;
  const avgWin  = b.wins   ? b.grossWin / b.wins   : 0;
  const avgLoss = b.losses ? b.grossLoss / b.losses : 0;
  const expectancy = (winRate * avgWin) - ((1 - winRate) * avgLoss);
  const profitFactor = b.grossLoss > 0 ? b.grossWin / b.grossLoss
                     : b.grossWin > 0  ? PF_NO_LOSSES_MARKER : 0;
  const averageRr = b.rrCount ? b.rrSum / b.rrCount : 0;
  return { sampleSize: sample, winRate, averageRr, expectancy, profitFactor,
    profitFactorMeasured: b.grossLoss > 0, tStat: meanPnlT(b) };
}

function classifyStatus(s: Stats):
  "STRONG_EDGE"|"DEVELOPING_EDGE"|"WEAK_EDGE"|"NO_EDGE"|"INSUFFICIENT_DATA" {
  if (s.sampleSize < MIN_SAMPLE_FOR_LABEL) return "INSUFFICIENT_DATA";
  if (s.expectancy < 0)  return s.expectancy < -0.5 * Math.max(1, Math.abs(s.expectancy)) ? "NO_EDGE" : "WEAK_EDGE";
  if (s.expectancy === 0) return "WEAK_EDGE";
  // No losing trade recorded: expectancy is positive but the profit factor is
  // undefined, so the PF-based STRONG_EDGE test cannot be passed. Cap at
  // DEVELOPING_EDGE until a loss is on record.
  if (!s.profitFactorMeasured) return "DEVELOPING_EDGE";
  if (s.sampleSize >= MIN_SAMPLE_FOR_STRONG && s.profitFactor >= STRONG_PF) {
    // Strong only when the average trade is also clear of luck.
    return s.tStat != null && s.tStat >= MIN_T_FOR_STRONG ? "STRONG_EDGE" : "DEVELOPING_EDGE";
  }
  if (s.profitFactor >= DEVELOPING_PF) return "DEVELOPING_EDGE";
  return "WEAK_EDGE";
}

function confidence(s: Stats, status: string): number {
  if (status === "INSUFFICIENT_DATA") return Math.min(40, s.sampleSize * 3);
  // Logistic-ish growth on sample size, modulated by profit factor proximity.
  const sampleFactor = Math.min(1, s.sampleSize / 100);          // 0..1
  // An unmeasured profit factor adds nothing (never saturates on the marker).
  const pfFactor     = s.profitFactorMeasured
    ? Math.min(1, Math.max(0, (s.profitFactor - 1) / 1.5))
    : 0;
  return Math.round(30 + sampleFactor * 50 + pfFactor * 20);
}

interface Warning { warningType: string; message: string; severity: "INFO"|"WARN"|"DANGER" }
function warnings(b: Bucket, s: Stats): Warning[] {
  const w: Warning[] = [];
  if (s.sampleSize < MIN_SAMPLE_FOR_LABEL && s.sampleSize > 0)
    w.push({ warningType: "LOW_SAMPLE", severity: "WARN",
      message: `Sample size ${s.sampleSize} is below the threshold (${MIN_SAMPLE_FOR_LABEL}) — treat all numbers as preliminary.` });
  if (s.winRate >= 0.7 && s.averageRr > 0 && s.averageRr < 0.8)
    w.push({ warningType: "HIGH_WR_LOW_RR", severity: "WARN",
      message: `High win rate (${(s.winRate*100).toFixed(0)}%) but R:R is low (${s.averageRr.toFixed(2)}) — one bad streak can erase the edge.` });
  // Lucky-trade dependency: single largest win contributes >50% of gross win.
  if (b.trades.length >= 5) {
    const wins = b.trades.filter((t) => t.pnl > 0).map((t) => t.pnl).sort((a,b)=>b-a);
    if (wins.length > 0) {
      const top = wins[0]!;
      const gross = wins.reduce((a,c)=>a+c,0);
      if (gross > 0 && top / gross >= 0.5)
        w.push({ warningType: "LUCKY_TRADE_DEPENDENCY", severity: "DANGER",
          message: `One trade contributes ${((top/gross)*100).toFixed(0)}% of gross profit — the edge may not be real.` });
    }
  }
  if (s.profitFactor > 0 && s.profitFactor < 1)
    w.push({ warningType: "NEGATIVE_PF", severity: "DANGER",
      message: `Profit factor ${s.profitFactor.toFixed(2)} is below 1.00 — losses outweigh wins on this slice.` });
  if (!s.profitFactorMeasured && s.sampleSize > 0)
    w.push({ warningType: "NO_LOSSES_RECORDED", severity: "INFO",
      message: `No losing trade is recorded in this slice (${s.sampleSize} trade(s)), so profit factor cannot be measured. Check that losing trades are journaled with their P&L.` });
  if (s.profitFactorMeasured && s.sampleSize >= MIN_SAMPLE_FOR_STRONG && s.profitFactor >= STRONG_PF &&
      s.expectancy > 0 && (s.tStat == null || s.tStat < MIN_T_FOR_STRONG))
    w.push({ warningType: "NOT_CLEAR_OF_LUCK", severity: "WARN",
      message: `Profit factor ${s.profitFactor.toFixed(2)} over ${s.sampleSize} trades, but the average trade is only ` +
        `${s.tStat == null ? "an unmeasured number of" : s.tStat.toFixed(1)} standard errors above zero (STRONG_EDGE needs ${MIN_T_FOR_STRONG}). ` +
        "A result this size can come from luck." });
  if (s.profitFactorMeasured && s.sampleSize >= MIN_SAMPLE_FOR_LABEL && s.sampleSize < MIN_SAMPLE_FOR_STRONG && s.profitFactor >= STRONG_PF)
    w.push({ warningType: "PROMISING_BUT_THIN", severity: "INFO",
      message: `Profit factor looks strong but sample size (${s.sampleSize}) is too small for STRONG_EDGE.` });
  return w;
}

function summarize(name: string, status: string, s: Stats): string {
  const lines: string[] = [];
  const pf = s.profitFactorMeasured
    ? `PF ${s.profitFactor.toFixed(2)}`
    : "profit factor not measurable — no losing trade recorded";
  if (status === "INSUFFICIENT_DATA") {
    lines.push(`${name}: not enough data yet (${s.sampleSize} trade(s)). Keep paper trading and journaling — confidence grows with sample size, not certainty.`);
  } else if (status === "NO_EDGE" || status === "WEAK_EDGE") {
    lines.push(`${name}: ${status === "NO_EDGE" ? "no measurable" : "a weak"} edge in your data (${pf}, expectancy ${s.expectancy.toFixed(2)}). Consider a paper-only reset for this slice.`);
  } else if (status === "DEVELOPING_EDGE") {
    lines.push(`${name}: developing edge (${pf}, ${s.sampleSize} trades). Promising — keep the conditions consistent and re-evaluate in 20 more trades.`);
  } else {
    const t = s.tStat == null ? "" : Number.isFinite(s.tStat) ? `, average trade ${s.tStat.toFixed(1)} standard errors above zero` : ", every decisive trade the same win";
    lines.push(`${name}: a measurable historical edge (${pf}, win rate ${(s.winRate*100).toFixed(0)}%, ${s.sampleSize} trades${t}). Past results do not guarantee future results.`);
  }
  return lines.join(" ");
}

type ReportRow = typeof edgeDiscoveryReportsTable.$inferSelect;

/** Sentence a STRONG_EDGE summary carries once the luck test ran (see summarize). */
const LUCK_TESTED = /standard errors above zero|every decisive trade the same win/;
export const UNTESTED_STRONG_NOTE =
  "This report was made before ARX tested whether the result is clear of luck, so it is shown as a developing edge. Generate a new report to test it.";

// A STRONG_EDGE row stored before the luck test (roadmap A2) cannot be
// re-tested: rows keep no per-trade P&L. Present it as DEVELOPING_EDGE and
// say why, so the mentor never plans a day around an untested "strongest edge".
function presentUntestedStrong(r: ReportRow): ReportRow {
  if (r.status !== "STRONG_EDGE" || LUCK_TESTED.test(r.aiSummary)) return r;
  return { ...r, status: "DEVELOPING_EDGE", aiSummary: `${r.aiSummary} ${UNTESTED_STRONG_NOTE}` };
}

// Rows written before the marker fix carry PF 999 with a STRONG_EDGE status,
// a saturated confidence and a "PF 999.00" summary. Re-derive status,
// confidence and summary from the stored numbers so no read presents the
// marker as a measured profit factor. Rows with a measured PF are unchanged.
// The stored behaviour sentence (behaviourSentence, always last in the
// summary) is kept: it is what behaviourBasisOf reads, and dropping it made a
// slice measured from its own debriefs read as an older account-wide report.
// Exported so every reader of edge reports (mentor, trade decision, analytics)
// presents the same status and confidence as the edge board.
export function presentReport(r: ReportRow): ReportRow {
  if (r.profitFactor < PF_NO_LOSSES_MARKER) return presentUntestedStrong(r);
  const s: Stats = {
    sampleSize: r.sampleSize, winRate: r.winRate, averageRr: r.averageRr,
    expectancy: r.expectancy, profitFactor: r.profitFactor, profitFactorMeasured: false, tStat: null,
  };
  const status = classifyStatus(s);
  const eqAt = r.edgeName.indexOf("=");
  const name = eqAt >= 0 ? r.edgeName.slice(eqAt + 1) : r.edgeName;
  const behaviour = storedBehaviourSentence(r.aiSummary);
  const summary = summarize(name, status, s);
  return {
    ...r, status, confidenceScore: confidence(s, status),
    aiSummary: behaviour ? `${summary} ${behaviour}` : summary,
  };
}

/** The behaviour sentence a POST appended to a stored summary, or null (older rows have none). */
function storedBehaviourSentence(summary: string | null | undefined): string | null {
  const text = String(summary ?? "");
  const at = text.indexOf("Behaviour scores");
  return at >= 0 ? text.slice(at).trim() : null;
}

// Every POST inserts a fresh row per slice and never supersedes the old ones.
// The boards describe the CURRENT edge picture, so they show only the newest
// generation of each slice (by createdAt, then id). Ordering is done here, not
// trusted to SQL, so a past run can never be presented as current.
// Cap on rows scanned when building the latest-per-slice view.
const SLICE_SCAN_LIMIT = 1000;
function createdMs(r: ReportRow): number {
  const t = r.createdAt instanceof Date ? r.createdAt.getTime() : Date.parse(String(r.createdAt));
  return Number.isFinite(t) ? t : 0;
}
function latestPerSlice(rows: ReportRow[]): ReportRow[] {
  const sorted = [...rows].sort((a, b) => (createdMs(b) - createdMs(a)) || (b.id - a.id));
  const seen = new Set<string>();
  const out: ReportRow[] = [];
  for (const r of sorted) {
    if (seen.has(r.edgeName)) continue;
    seen.add(r.edgeName);
    out.push(r);
  }
  return out;
}
/** The edge board's current picture: newest generation of each slice, re-derived. */
export async function loadLatestSlices(userId: number): Promise<ReportRow[]> {
  const rows = await db.select().from(edgeDiscoveryReportsTable)
    .where(eq(edgeDiscoveryReportsTable.userId, userId))
    .orderBy(desc(edgeDiscoveryReportsTable.createdAt)).limit(SLICE_SCAN_LIMIT);
  return latestPerSlice(rows).map(presentReport);
}

// ── Behaviour basis ─────────────────────────────────────────────────────────
// SLICE_DEBRIEFS: discipline/emotional averaged over debriefs linked to the
//   slice's own trades (summary names the count).
// NOT_MEASURED: no debrief is linked to a trade in the slice; stored 0s are
//   placeholders.
// ACCOUNT_WIDE_LEGACY: a report generated before per-slice scoring, whose
//   numbers were averaged over every debrief the user has (or 0 with none).
type BehaviourBasis = "SLICE_DEBRIEFS" | "NOT_MEASURED" | "ACCOUNT_WIDE_LEGACY";
const BEHAVIOUR_NOT_MEASURED = "BEHAVIOUR_NOT_MEASURED";
const BEHAVIOUR_NOT_MEASURED_MESSAGE =
  "No post-trade debrief is linked to a trade in this slice, so discipline and emotional scores were not measured. The stored 0s are placeholders, not scores.";
const BEHAVIOUR_SLICE_RE = /post-trade debriefs? on trades in this slice/;
function behaviourSentence(linked: number): string {
  return linked > 0
    ? `Behaviour scores come from ${linked} post-trade debrief${linked === 1 ? "" : "s"} on trades in this slice; execution is not measured by debriefs.`
    : "Behaviour scores: not measured — no post-trade debrief is linked to a trade in this slice.";
}
function behaviourBasisOf(
  r: { aiSummary: string },
  ws: ReadonlyArray<{ warningType: string }>,
): BehaviourBasis {
  if (ws.some((w) => w.warningType === BEHAVIOUR_NOT_MEASURED) || /Behaviour scores: not measured/.test(r.aiSummary)) return "NOT_MEASURED";
  if (BEHAVIOUR_SLICE_RE.test(r.aiSummary)) return "SLICE_DEBRIEFS";
  return "ACCOUNT_WIDE_LEGACY";
}

// ── Source loader (READ-ONLY) ──────────────────────────────────────────────
async function loadTrades(userId: number): Promise<TradeLike[]> {
  const [journals, papers, debriefs] = await Promise.all([
    db.select().from(tradeJournalTable).where(eq(tradeJournalTable.userId, userId)).limit(2000),
    db.select().from(paperOrdersTable).where(eq(paperOrdersTable.userId, userId)).limit(2000),
    db.select().from(postTradeDebriefsTable).where(eq(postTradeDebriefsTable.userId, userId)).limit(2000),
  ]);
  // Map debriefs by trade id for emotion lookup on paper orders.
  const debriefByTrade = new Map<number, { emotion: string | null }>();
  for (const d of debriefs) debriefByTrade.set(d.tradeId, { emotion: d.traderEmotionAfter });

  const out: TradeLike[] = [];
  for (const j of journals) {
    out.push({
      id: j.id, symbol: j.symbol, strategy: j.strategy ?? null,
      direction: j.direction ?? null, emotion: j.emotionTag ?? null,
      pnl: j.pnl ?? 0, source: "JOURNAL",
    });
  }
  for (const p of papers) {
    if (p.status === "OPEN") continue;       // only closed trades count
    out.push({
      id: p.id, symbol: p.symbol, strategy: null,
      direction: p.direction, emotion: debriefByTrade.get(p.id)?.emotion ?? null,
      pnl: p.profitLoss, entryPrice: p.entryPrice, exitPrice: p.exitPrice,
      stopLoss: p.stopLoss, takeProfit: p.takeProfit, source: "PAPER",
    });
  }
  return out;
}

// ── POST /edge/reports — generate ──────────────────────────────────────────
router.post("/edge/reports", requireUser, async (req, res): Promise<void> => {
  try {
    const userId = req.authUser!.id;
    const b = GenerateBody.parse(req.body ?? {});
    const all = await loadTrades(userId);
    const filtered = all.filter((t) =>
      (!b.symbol   || t.symbol   === b.symbol) &&
      (!b.strategy || t.strategy === b.strategy));

    // Group
    const groups = new Map<string, Bucket>();
    for (const t of filtered) {
      const k = bucketKey(t, b.groupBy);
      const g = groups.get(k) ?? newBucket();
      g.trades.push(t);
      const c = classify(t.pnl);
      if (c === "WIN")  { g.wins++;   g.grossWin  += t.pnl; }
      if (c === "LOSS") { g.losses++; g.grossLoss += -t.pnl; }
      // R:R only computable for paper trades with stops
      if (t.source === "PAPER" && t.stopLoss != null && t.takeProfit != null && t.entryPrice != null) {
        const risk = Math.abs(t.entryPrice - t.stopLoss);
        const rew  = Math.abs(t.takeProfit - t.entryPrice);
        if (risk > 0) { g.rrSum += rew / risk; g.rrCount += 1; }
      }
      groups.set(k, g);
    }

    // Behavior overlays come from the debriefs linked to THIS slice's trades
    // (debriefs key on paper_orders.id; journal rows have none). A slice with
    // no linked debrief is "not measured": the columns are NOT NULL, so they
    // hold 0 as a placeholder, and a BEHAVIOUR_NOT_MEASURED warning plus the
    // summary say so. There is no execution measure in a debrief, so
    // executionScoreAvg is never derived (it stays 0, read as not measured).
    const debriefs = await db.select().from(postTradeDebriefsTable)
      .where(eq(postTradeDebriefsTable.userId, userId)).limit(2000);
    const debriefByPaperId = new Map<number, (typeof debriefs)[number]>();
    for (const d of debriefs) debriefByPaperId.set(d.tradeId, d);

    // Build reports, persist, and persist per-report warnings.
    const created: typeof edgeDiscoveryReportsTable.$inferSelect[] = [];
    for (const [name, bucket] of groups) {
      const stats  = computeStats(bucket);
      if (stats.sampleSize === 0) continue;
      const status = classifyStatus(stats);
      const conf   = confidence(stats, status);
      const linked = bucket.trades
        .filter((t) => t.source === "PAPER")
        .map((t) => debriefByPaperId.get(t.id))
        .filter((d): d is (typeof debriefs)[number] => d != null);
      const measured = linked.length > 0;
      const followed = linked.filter((d) => d.followedPlan === 1).length;
      const calmish  = linked.filter((d) => ["CALM","RELIEVED","NEUTRAL"].includes(d.traderEmotionAfter ?? "")).length;
      const disciplineAvg = measured ? Math.round((followed / linked.length) * 100) : 0;
      const emotionalAvg  = measured ? Math.round((calmish  / linked.length) * 100) : 0;
      const executionAvg  = 0;
      const summary = `${summarize(name, status, stats)} ${behaviourSentence(linked.length)}`;
      const ins = await db.insert(edgeDiscoveryReportsTable).values({
        userId,
        edgeName:  `${b.groupBy}=${name}`,
        symbol:    b.groupBy === "symbol"   ? name : (b.symbol ?? null),
        sessionName: null,
        marketCondition: null,
        timeframe: null,
        sampleSize: stats.sampleSize,
        winRate: stats.winRate, averageRr: stats.averageRr,
        expectancy: stats.expectancy, profitFactor: stats.profitFactor,
        disciplineScoreAvg: disciplineAvg, executionScoreAvg: executionAvg,
        emotionalScoreAvg: emotionalAvg,
        confidenceScore: conf, status, aiSummary: summary,
      }).returning();
      const rep = ins[0]!;
      created.push(rep);
      const ws = warnings(bucket, stats);
      if (!measured) ws.push({ warningType: BEHAVIOUR_NOT_MEASURED, severity: "INFO", message: BEHAVIOUR_NOT_MEASURED_MESSAGE });
      for (const w of ws) {
        await db.insert(edgeWarningsTable).values({
          userId,
          edgeReportId: rep.id, warningType: w.warningType,
          message: w.message, severity: w.severity,
        });
      }
      await vaultEdge(`EDGE_REPORT_${status}`, status === "STRONG_EDGE" ? "INFO" : "WARN",
        { reportId: rep.id, name: rep.edgeName, sampleSize: stats.sampleSize,
          profitFactor: stats.profitFactor, expectancy: stats.expectancy });
    }

    ok(res, {
      reports: created.map((r) => ({ ...r, behaviourBasis: behaviourBasisOf(r, []) })),
      generated: created.length, groupBy: b.groupBy,
    });
  } catch (err) {
    if (err instanceof z.ZodError) { fail(res, 400, "Invalid", { issues: err.issues }); return; }
    req.log.error({ err: String(err) }, "POST /edge/reports failed");
    fail(res, 500, "Failed to generate edge reports");
  }
});

// ── GET /edge/reports ──────────────────────────────────────────────────────
router.get("/edge/reports", requireUser, async (req, res): Promise<void> => {
  const raw = Number(req.query["limit"]);
  const limit = Number.isFinite(raw) ? Math.max(1, Math.min(raw, 200)) : 100;
  // ?history=1 → every past generation (newest first). Default → the latest
  // generation of each slice only, so "All slices" counts current slices.
  if (req.query["history"] === "1") {
    const rows = await db.select().from(edgeDiscoveryReportsTable)
      .where(eq(edgeDiscoveryReportsTable.userId, req.authUser!.id))
      .orderBy(desc(edgeDiscoveryReportsTable.createdAt)).limit(limit);
    ok(res, { reports: rows.map(presentReport), view: "history" });
    return;
  }
  const latest = await loadLatestSlices(req.authUser!.id);
  ok(res, { reports: latest.slice(0, limit), view: "latest_per_slice" });
});

// ── GET /edge/reports/:id ──────────────────────────────────────────────────
router.get("/edge/reports/:id", requireUser, async (req, res): Promise<void> => {
  const userId = req.authUser!.id;
  const id = Number(req.params["id"]);
  if (!Number.isFinite(id)) { fail(res, 400, "Invalid id"); return; }
  const r = (await db.select().from(edgeDiscoveryReportsTable)
    .where(and(eq(edgeDiscoveryReportsTable.id, id), eq(edgeDiscoveryReportsTable.userId, userId))).limit(1))[0];
  if (!r) { fail(res, 404, "Not found"); return; }
  const report = presentReport(r);
  const ws = await db.select().from(edgeWarningsTable)
    .where(and(eq(edgeWarningsTable.edgeReportId, id), eq(edgeWarningsTable.userId, userId)));
  ok(res, { report, warnings: ws, behaviourBasis: behaviourBasisOf(report, ws) });
});

// ── GET /edge/strongest ────────────────────────────────────────────────────
router.get("/edge/strongest", requireUser, async (req, res): Promise<void> => {
  const latest = await loadLatestSlices(req.authUser!.id);
  const strong = latest
    .filter((r) => r.status === "STRONG_EDGE" || r.status === "DEVELOPING_EDGE")
    .sort((a, b) => b.confidenceScore - a.confidenceScore)
    .slice(0, 10);
  ok(res, { reports: strong, view: "latest_per_slice" });
});

// ── GET /edge/weakest ──────────────────────────────────────────────────────
router.get("/edge/weakest", requireUser, async (req, res): Promise<void> => {
  const latest = await loadLatestSlices(req.authUser!.id);
  const weak = latest
    .filter((r) => r.status === "WEAK_EDGE" || r.status === "NO_EDGE")
    .sort((a, b) => a.expectancy - b.expectancy)
    .slice(0, 10);
  ok(res, { reports: weak, view: "latest_per_slice" });
});

// ── GET /edge/warnings ─────────────────────────────────────────────────────
router.get("/edge/warnings", requireUser, async (req, res): Promise<void> => {
  const mine = eq(edgeWarningsTable.userId, req.authUser!.id);
  const reportId = Number(req.query["reportId"]);
  if (Number.isFinite(reportId)) {
    const rows = await db.select().from(edgeWarningsTable)
      .where(and(mine, eq(edgeWarningsTable.edgeReportId, reportId)));
    ok(res, { warnings: rows }); return;
  }
  const rows = await db.select().from(edgeWarningsTable)
    .where(mine)
    .orderBy(desc(edgeWarningsTable.createdAt)).limit(100);
  ok(res, { warnings: rows });
});

export default router;
