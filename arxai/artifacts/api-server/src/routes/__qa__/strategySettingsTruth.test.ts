// Strategy Settings API (roadmap 2026-12-02, B1):
//   1. PATCH /strategies and POST /strategies/reset write the table every user
//      shares, so only an admin may call them (POST/DELETE already required it).
//   2. GET never serves the seeded constant win rates (for example 53.4% over
//      28 signals). The rate, sample, edge verdict and source come from the
//      strategy's pooled calibration fit, or are null.
//
// Run: DATABASE_URL=postgres://nobody@127.0.0.1:1/none node --import tsx --test --test-force-exit \
//        src/routes/__qa__/strategySettingsTruth.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import strategiesRouter from "../strategies.js";
import { strategyMeasurement, toStrategyView, type MeasuredFitReader } from "../../lib/strategies/strategyView.js";
import { cachedFitReader, replaceCalibrationCache, clearCalibrationCache, strategyCalibrationKey } from "../../lib/calibration/cache.js";
import { CALIBRATION_METHOD, fitKey, POOLED } from "@workspace/domain/calibration";

async function call(method: "PATCH" | "POST", path: string, role: string, body: unknown) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { authUser: unknown }).authUser = { id: 2, role }; next(); });
  app.use("/api", strategiesRouter);
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

test("a trader cannot change or reset the shared strategy settings", async () => {
  for (const role of ["TRADER", "VIEWER"]) {
    const patch = await call("PATCH", "/strategies", role, { id: 1, enabled: false });
    assert.equal(patch.status, 403, `${role} PATCH`);
    assert.equal(patch.body.requiredRole, "ADMIN");
    const reset = await call("POST", "/strategies/reset", role, { marketType: "forex" });
    assert.equal(reset.status, 403, `${role} reset`);
  }
});

const row = {
  id: 3, name: "Session Breakout", description: "d", enabled: true, parameters: { a: 1 },
  // The seeded constants that must never be served:
  winRate: 53.4, totalSignals: 28,
};
const lookup = (entry: ReturnType<MeasuredFitReader["get"]>): MeasuredFitReader => ({
  get: (key) => (key === fitKey(strategyCalibrationKey("Session Breakout"), POOLED, POOLED) ? entry : undefined),
});

test("no fit: rate, sample, edge and source are null, not the seeded 53.4% over 28", () => {
  const view = toStrategyView(row, lookup(undefined));
  assert.deepEqual(
    { winRate: view.winRate, totalSignals: view.totalSignals, edgeDetected: view.edgeDetected, measurementSource: view.measurementSource },
    { winRate: null, totalSignals: null, edgeDetected: null, measurementSource: null },
  );
  assert.deepEqual(view.parameters, { a: 1 });
});

test("a fit with too few graded calls gives the sample but no rate or edge verdict", () => {
  const m = strategyMeasurement("Session Breakout", lookup({ fit: { status: "unmeasured", n: 12, baseRate: 0.58, edgeDetected: false }, source: "live_outcomes" }));
  assert.deepEqual(m, { winRate: null, totalSignals: 12, edgeDetected: null, measurementSource: "live_outcomes" });
});

test("a measured fit gives its hit rate (one decimal), sample, edge verdict and source", () => {
  const m = strategyMeasurement("Session Breakout", lookup({ fit: { status: "measured", n: 812, baseRate: 0.41274, edgeDetected: false }, source: "historical_replay" }));
  assert.deepEqual(m, { winRate: 41.3, totalSignals: 812, edgeDetected: false, measurementSource: "historical_replay" });
});

test("the API reads the real calibration cache, pooled over markets and timeframes", () => {
  const key = fitKey(strategyCalibrationKey("Session Breakout"), POOLED, POOLED);
  const fit = { method: CALIBRATION_METHOD, status: "measured", n: 640, baseRate: 0.375, edgeDetected: true } as never;
  replaceCalibrationCache([[key, { fit, version: 4, source: "historical_replay", fittedAt: "2026-12-02T00:00:00Z" }]]);
  try {
    assert.deepEqual(strategyMeasurement("Session Breakout", cachedFitReader),
      { winRate: 37.5, totalSignals: 640, edgeDetected: true, measurementSource: "historical_replay" });
    // A per-market fit is not the pooled one.
    assert.equal(strategyMeasurement("Trend Continuation", cachedFitReader).winRate, null);
  } finally {
    clearCalibrationCache();
  }
});
