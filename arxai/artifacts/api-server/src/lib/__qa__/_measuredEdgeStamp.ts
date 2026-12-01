// Test-only calibration stamps for the scanner's EDGE-EVIDENCE CAP
// (computeFinalRead step 9). Fixtures that test OTHER caps carry
// MEASURED_EDGE so a clean row can still reach TRADE_WATCH; the edge cap's own
// tests use the others. Constructed values, not measured outcomes.
import type { CalibrationStamp } from "../calibration/cache.js";
import { toStampProvenance } from "../calibration/provenance.js";

const base: CalibrationStamp = {
  probability: null, status: "unmeasured", n: 0, scope: "none", model: "none",
  fitKey: null, fitVersion: null, baseRate: null, edgeDetected: false,
  label: "unmeasured (N=0)", reason: null, source: "none", provenance: toStampProvenance(null),
};

/** 60% win rate (N=400), edge out of sample: clears a 2R plan's 33% break-even. */
export const MEASURED_EDGE: CalibrationStamp = {
  ...base, probability: 0.6, status: "measured", n: 400, scope: "exact", model: "isotonic",
  fitKey: "scanner|EURUSD|M5", fitVersion: 1, baseRate: 0.45, edgeDetected: true,
  label: "60% (N=400)", source: "historical_replay",
};

/** Measured base rate only: the score did not beat it out of sample. */
export const BASE_RATE_ONLY: CalibrationStamp = {
  ...base, probability: 0.41, status: "measured", n: 900, scope: "pooled_all", model: "base_rate",
  fitKey: "scanner|*|*", fitVersion: 1, baseRate: 0.41, edgeDetected: false,
  label: "41% (N=900)", source: "historical_replay",
};

/** Edge detected, but 30% does not clear a 2R plan's 33% break-even. */
export const EDGE_BELOW_BREAKEVEN: CalibrationStamp = {
  ...MEASURED_EDGE, probability: 0.3, baseRate: 0.22, label: "30% (N=400)",
};

export const UNMEASURED: CalibrationStamp = { ...base, n: 12, label: "unmeasured (N=12)", reason: "too few graded outcomes" };
