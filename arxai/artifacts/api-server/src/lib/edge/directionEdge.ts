// Direction-edge verdict (roadmap 2026-12-02, A1).
//
// One rule for every surface that shows a BUY or SELL call: a call is a trade
// idea only when its engine's own graded outcome record shows
//   (a) a measured probability that calls like it work,
//   (b) a score that beat the base rate out of sample (`edgeDetected`), and
//   (c) a win rate above what the plan's reward-to-risk needs to break even
//       after the spread: (1 + c) / (rr + 1), with c the spread in R.
// Otherwise the call is a watch idea, not a trade. "Works" is the calibration
// outcome: target touched before stop (lib/domain calibration/outcomeLabels).
//
// The verdict is display-only. It never changes the raw call (that call is
// what gets graded, so it must stay as the engine made it), never raises a
// read, and never touches an execution gate.

import type { CalibrationStamp } from "../calibration/cache.js";

export type DirectionEdgeStatus =
  /** The engine made no BUY or SELL call. */
  | "no_call"
  /** The call came from simulated candles. */
  | "simulated"
  /** No measured record for calls like this one. */
  | "unmeasured"
  /** Measured, but the score did not pick better calls than the base rate. */
  | "no_edge"
  /** The plan has no valid stop and target distance to check against. */
  | "no_plan"
  /** Measured edge, but the win rate is not above break-even for this plan. */
  | "below_breakeven"
  /** Measured edge above break-even: a trade idea. */
  | "measured_edge";

export interface DirectionEdge {
  status: DirectionEdgeStatus;
  /** True only for "measured_edge". */
  actionable: boolean;
  /** Plain-English sentence; null only when actionable or there is no call. */
  reason: string | null;
  /** Measured probability (0-1) behind the verdict, or null. */
  probability: number | null;
  /** Graded calls behind the verdict (0 when none were read). */
  n: number;
  /** Win rate this plan needs to break even, or null when not computed. */
  breakEven: number | null;
  /** Where N came from (the fit's source), or "none". */
  source: string;
}

export interface DirectionEdgeInput {
  side: string;
  symbol: string;
  timeframe: string;
  calibration: CalibrationStamp | null | undefined;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  /** Spread as a fraction of the risk, when it was observed. */
  costR?: number | null;
  /** Engine name for the sentence ("Scanner", "Market Brain"). */
  engine?: string;
  /** True when the call was made on simulated candles. */
  simulated?: boolean;
}

const WATCH = "Treat it as a watch idea, not a trade.";
const pct = (x: number) => `${Math.round(x * 100)}%`;

export function directionEdgeVerdict(input: DirectionEdgeInput): DirectionEdge {
  const side = input.side;
  const cal = input.calibration ?? null;
  const base = {
    probability: cal?.status === "measured" && cal.probability != null && Number.isFinite(cal.probability) ? cal.probability : null,
    n: cal && Number.isFinite(cal.n) ? cal.n : 0,
    breakEven: null as number | null,
    source: cal?.source ?? "none",
  };
  if (side !== "BUY" && side !== "SELL") {
    return { status: "no_call", actionable: false, reason: null, ...base };
  }
  const setups = `${side} setups on ${input.symbol} ${input.timeframe}`;
  if (input.simulated) {
    return {
      status: "simulated", actionable: false, ...base, probability: null, n: 0, source: "none",
      reason: `This ${side} call was made on simulated candles, and ARX has no record that simulated calls win. ${WATCH}`,
    };
  }
  if (!cal || cal.status !== "measured" || cal.probability == null || !Number.isFinite(cal.probability)) {
    return {
      status: "unmeasured", actionable: false, ...base,
      reason: `ARX has no measured record that ${setups} like this one win (${cal?.label ?? "unmeasured (N=0)"}). ${WATCH}`,
    };
  }
  if (!cal.edgeDetected) {
    const engine = input.engine ?? "Scanner";
    return {
      status: "no_edge", actionable: false, ...base,
      reason: `${engine} calls like this won ${pct(cal.probability)} of the time (N=${cal.n}), the base rate for all of them: ` +
        `the score did not pick better ones out of sample. ${WATCH}`,
    };
  }
  const risk = Math.abs(input.entry - input.stopLoss);
  const reward = Math.abs(input.takeProfit - input.entry);
  if (!(risk > 0) || !(reward > 0) || !Number.isFinite(risk) || !Number.isFinite(reward)) {
    return {
      status: "no_plan", actionable: false, ...base,
      reason: `The measured win rate ${cal.label} cannot be checked against this plan: it has no valid stop and target distance. ${WATCH}`,
    };
  }
  const rr = reward / risk;
  const costR = input.costR;
  const cost = costR != null && Number.isFinite(costR) && costR > 0 ? costR : 0;
  const needed = (1 + cost) / (rr + 1);
  if (cal.probability <= needed) {
    const after = cost > 0 ? ` after a spread costing ${pct(cost)} of the risk` : "";
    return {
      status: "below_breakeven", actionable: false, ...base, breakEven: needed,
      reason: `The measured win rate ${cal.label} is not above the ${pct(needed)} this ${rr.toFixed(1)}R plan needs to break even${after}. ${WATCH}`,
    };
  }
  return { status: "measured_edge", actionable: true, reason: null, ...base, breakEven: needed };
}
