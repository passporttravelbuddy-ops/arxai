// Shrink-only volatility sizing vs exposure-matched fixed sizing, on real markets.
//
// Pre-registered (outside the repo, sha256-locked before any statistic here was
// computed): arx-ati-shadow-execution-evidence/.../vol-sizing-20261202/
// VOL-SIZING-PREREGISTRATION.md. The trade set is exactly the one
// riskToolsResearch.ts scores (same fixture, strategies, 40% training split,
// both gates, net R after the assumed spread); only the sizing comparison is new.
//
// Rules: FIXED = 1; SHRINK = min(1, max(0.5, sigmaRef/sigma)); MATCHED = the
// series' mean SHRINK size on every trade. The old 0.5–2× rule is reported
// exposure-matched too, descriptively.
//
// Run: node --import tsx ./src/research/volSizingShrinkResearch.ts [--prereg <dir>]

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  fitVolModels, forecastAt, volFeatures, roundTripCostR, costGate, quietGate, quantile, sigmaExpectedFromVariance,
  type VolBar,
} from "@workspace/risk";
import { replayStrategies, REPLAYABLE_STRATEGIES, REPLAY_WINDOW } from "../../../artifacts/api-server/src/lib/calibration/strategyReplay.js";
import { strategyCalibrationKey } from "../../../artifacts/api-server/src/lib/calibration/cache.js";
import { loadVerifiedMarketsFixture } from "./marketsHistoryFixture.js";
import { MARKETS_RUNNER_PARAMS } from "./realDataValidation.js";
import { TIMEFRAME_SECONDS } from "./intradayHistoryFixture.js";

const PREREG_SHA = "bf7d57688d6d3547e8be5802a8c595f260310bd1cd25392f184b296ac16475ca";
const TRAIN_FRACTION = 0.4;
const QUIET_QUANTILE = 0.2;
const HORIZON = 4;
const BARS_PER_DAY: Record<string, number> = { M15: 96, H1: 24 };
const MIN_SERIES_TRADES = 20;

export const shrinkScale = (ratio: number) => (Number.isFinite(ratio) ? Math.min(1, Math.max(0.5, ratio)) : 0.5);
const oldScale = (ratio: number) => (Number.isFinite(ratio) ? Math.min(2, Math.max(0.5, ratio)) : 0.5);

interface T { series: string; barIndex: number; netR: number; ratio: number }

function maxDrawdown(pnl: readonly number[]): number {
  let peak = 0, eq = 0, dd = 0;
  for (const x of pnl) { eq += x; peak = Math.max(peak, eq); dd = Math.max(dd, peak - eq); }
  return dd;
}
const mean = (xs: readonly number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sharpe = (xs: readonly number[]) => {
  const m = mean(xs);
  const sd = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / (xs.length - 1));
  return sd > 0 ? m / sd : 0;
};
/** One-sided binomial P(X >= k | n, 0.5). */
function signTestP(k: number, n: number): number {
  let p = 0;
  const lc = (a: number) => { let s = 0; for (let i = 2; i <= a; i++) s += Math.log(i); return s; };
  for (let i = k; i <= n; i++) p += Math.exp(lc(n) - lc(i) - lc(n - i) - n * Math.LN2);
  return Math.min(1, p);
}

export function scoreGatedTrades(fixturesRoot: string): T[] {
  const { instruments } = loadVerifiedMarketsFixture(fixturesRoot);
  const fnByKey = new Map(REPLAYABLE_STRATEGIES.map((s) => [s.name, s.fn]));
  const nameByKey = new Map(REPLAYABLE_STRATEGIES.map((s) => [strategyCalibrationKey(s.name), s.name]));
  const out: T[] = [];
  for (const inst of instruments) {
    const tf = inst.spec.timeframe;
    const step = TIMEFRAME_SECONDS[tf] * 1000;
    const half = MARKETS_RUNNER_PARAMS.costPerTurnover[inst.spec.assetClass as "fx" | "metal" | "index"]!;
    const vbars: VolBar[] = inst.bars.map((b, i) => ({ t: Date.parse(inst.dates[i]!), high: b.high, low: b.low, close: b.close }));
    const trainEnd = Math.floor(vbars.length * TRAIN_FRACTION);
    const fitted = fitVolModels(vbars, { horizon: HORIZON, barsPerDay: BARS_PER_DAY[tf]! }, trainEnd);
    const f = volFeatures(vbars, fitted);
    const trainFc: number[] = [];
    for (let i = 5 * BARS_PER_DAY[tf]!; i < trainEnd; i++) {
      const v = forecastAt(vbars, fitted, step, i, f).harSeasonal;
      if (v > 0 && Number.isFinite(v)) trainFc.push(v);
    }
    const quietThreshold = quantile(trainFc, QUIET_QUANTILE);
    const sigmaRef = sigmaExpectedFromVariance(quantile(trainFc, 0.5));
    const candles = inst.bars.map((b, k) => ({ time: inst.dates[k]!, open: b.open, high: b.high, low: b.low, close: b.close, volume: 0 }));
    for (const s of replayStrategies(candles, inst.spec.symbol)) {
      if (s.barIndex < trainEnd) continue;
      const name = nameByKey.get(s.strategyKey)!;
      const sig = fnByKey.get(name)!(candles.slice(s.barIndex - REPLAY_WINDOW + 1, s.barIndex + 1), inst.spec.symbol);
      const costR = roundTripCostR(sig.entryPrice, sig.stopLoss, half);
      const fc = forecastAt(vbars, fitted, step, s.barIndex, f).harSeasonal;
      if (!costGate(costR).allow || !quietGate(fc, quietThreshold).allow) continue;
      const grossR = s.outcome === 1 ? s.rr : -1;
      const sigma = sigmaExpectedFromVariance(fc);
      out.push({ series: `${inst.spec.symbol}|${tf}`, barIndex: s.barIndex, netR: grossR - costR, ratio: sigma > 0 ? sigmaRef / sigma : Number.NaN });
    }
  }
  return out;
}

export function runVolSizingShrink(fixturesRoot: string) {
  const trades = scoreGatedTrades(fixturesRoot);
  const bySeries = new Map<string, T[]>();
  for (const t of trades) (bySeries.get(t.series) ?? bySeries.set(t.series, []).get(t.series)!).push(t);
  const rows: { series: string; n: number; meanShrink: number; dShrink: number; dMatched: number; dFixed: number; meanOld: number; dOld: number; dOldMatched: number }[] = [];
  const pooled = { shrink: [] as number[], matched: [] as number[], fixed: [] as number[] };
  for (const [series, xs0] of bySeries) {
    if (xs0.length < MIN_SERIES_TRADES) continue;
    const xs = [...xs0].sort((a, b) => a.barIndex - b.barIndex);
    const s = xs.map((x) => shrinkScale(x.ratio));
    const o = xs.map((x) => oldScale(x.ratio));
    const c = mean(s), co = mean(o);
    const shrink = xs.map((x, i) => x.netR * s[i]!);
    const matched = xs.map((x) => x.netR * c);
    pooled.shrink.push(...shrink); pooled.matched.push(...matched); pooled.fixed.push(...xs.map((x) => x.netR));
    rows.push({ series, n: xs.length, meanShrink: c, dShrink: maxDrawdown(shrink), dMatched: maxDrawdown(matched), dFixed: maxDrawdown(xs.map((x) => x.netR)),
      meanOld: co, dOld: maxDrawdown(xs.map((x, i) => x.netR * o[i]!)), dOldMatched: maxDrawdown(xs.map((x) => x.netR * co)) });
  }
  const sum = (k: keyof (typeof rows)[number]) => rows.reduce((a, r) => a + (r[k] as number), 0);
  const wins = rows.filter((r) => r.dShrink < r.dMatched).length;
  const ties = rows.filter((r) => r.dShrink === r.dMatched).length;
  const nNoTie = rows.length - ties;
  const result = {
    trades: trades.length, series: rows.length,
    sumDShrink: sum("dShrink"), sumDMatched: sum("dMatched"), sumDFixed: sum("dFixed"),
    ratio: sum("dShrink") / sum("dMatched"),
    signWins: wins, signN: nNoTie, signP: signTestP(wins, nNoTie),
    sharpeShrink: sharpe(pooled.shrink), sharpeMatched: sharpe(pooled.matched), sharpeFixed: sharpe(pooled.fixed),
    meanShrinkSize: mean(trades.map((t) => shrinkScale(t.ratio))),
    oldRuleDescriptive: { sumD: sum("dOld"), sumDMatched: sum("dOldMatched"), ratio: sum("dOld") / sum("dOldMatched"), wins: rows.filter((r) => r.dOld < r.dOldMatched).length },
    rows,
  };
  const checks = {
    "1 drawdown <= 0.95 x matched": result.ratio <= 0.95,
    "2 sign test p < 0.05": result.signP < 0.05,
    "3 Sharpe not worse than matched": result.sharpeShrink >= result.sharpeMatched,
  };
  return { ...result, checks, verdict: Object.values(checks).every(Boolean) ? "PASS" : "FAIL" };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const i = process.argv.indexOf("--prereg");
  if (i > 0) {
    const got = createHash("sha256").update(readFileSync(`${process.argv[i + 1]}/VOL-SIZING-PREREGISTRATION.md`)).digest("hex");
    if (got !== PREREG_SHA) { console.error("pre-registration changed since lock; refusing to run"); process.exit(2); }
  }
  const r = runVolSizingShrink(new URL("../../fixtures", import.meta.url).pathname);
  const { rows, ...summary } = r;
  console.log(JSON.stringify(summary, null, 1));
  console.log(rows.map((x) => `${x.series.padEnd(16)} n=${String(x.n).padStart(4)} size=${x.meanShrink.toFixed(3)} DD shrink ${x.dShrink.toFixed(1)} matched ${x.dMatched.toFixed(1)} fixed ${x.dFixed.toFixed(1)}`).join("\n"));
}
