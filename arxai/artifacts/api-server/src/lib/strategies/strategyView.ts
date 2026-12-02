// What the Strategy Settings API shows for one strategy row.
//
// The `strategies` table was seeded with constant win rates and signal counts
// (for example 53.4% over 28 signals) that were never measured. Those columns
// are not served. The hit rate, sample size and edge verdict come from the
// strategy's pooled calibration fit (graded calls), or are null when there is
// no measured fit. `enabled` and `parameters` are stored settings that no
// signal engine reads.

import { fitKey, POOLED } from "@workspace/domain/calibration";
import { strategyCalibrationKey } from "../calibration/cache.js";

export interface StrategyRowLike {
  id: number;
  name: string;
  description: string;
  enabled: boolean;
  parameters: unknown;
}

export interface StrategyMeasurement {
  winRate: number | null;
  totalSignals: number | null;
  edgeDetected: boolean | null;
  measurementSource: string | null;
}

export const UNMEASURED: StrategyMeasurement = Object.freeze({
  winRate: null, totalSignals: null, edgeDetected: null, measurementSource: null,
});

export interface MeasuredFitReader {
  get(key: string): { fit: { status: string; n: number; baseRate: number | null; edgeDetected: boolean }; source: string } | undefined;
}

/** Pooled (all markets, all timeframes) fit for this strategy, read as a measurement. */
export function strategyMeasurement(name: string, lookup: MeasuredFitReader): StrategyMeasurement {
  const entry = lookup.get(fitKey(strategyCalibrationKey(name), POOLED, POOLED));
  if (!entry) return { ...UNMEASURED };
  const measured = entry.fit.status === "measured";
  return {
    winRate: measured && typeof entry.fit.baseRate === "number" && Number.isFinite(entry.fit.baseRate) ? Math.round(entry.fit.baseRate * 1000) / 10 : null,
    totalSignals: Number.isFinite(entry.fit.n) ? entry.fit.n : null,
    edgeDetected: measured ? entry.fit.edgeDetected : null,
    measurementSource: entry.source,
  };
}

export function toStrategyView(row: StrategyRowLike, lookup: MeasuredFitReader) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    enabled: row.enabled,
    parameters: (row.parameters ?? {}) as Record<string, unknown>,
    ...strategyMeasurement(row.name, lookup),
  };
}
