// The direction-edge source guard fails when the verdict could be bypassed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RULES, directionEdgeViolations } from "./check-direction-edge-source.js";

const real = Object.fromEntries(RULES.map((r) => [r.file, readFileSync(r.file, "utf8")]));
const aiBrain = RULES.find((r) => r.label === "aiBrain")!.file;
const brain = RULES.find((r) => r.label === "marketBrain")!.file;
const spec = RULES.find((r) => r.label === "openapi")!.file;

test("the real tree passes", () => {
  assert.deepEqual(directionEdgeViolations(real), []);
});

test("exporting the raw analysis builder fails (a route could skip the verdict)", () => {
  const src = real[aiBrain]!.replace("function analyzeMarketFromCandlesRaw(", "export function analyzeMarketFromCandlesRaw(");
  assert.ok(directionEdgeViolations({ ...real, [aiBrain]: src }).some((v) => v.startsWith("aiBrain: forbidden")));
});

test("making directionEdge optional on a result type fails", () => {
  const src = real[brain]!.replace(/(interface MarketBrainResult\b[\s\S]*?\n\s+)directionEdge: DirectionEdge;/, "$1directionEdge?: DirectionEdge;");
  assert.notEqual(src, real[brain]);
  assert.ok(directionEdgeViolations({ ...real, [brain]: src }).some((v) => v.startsWith("marketBrain: expected")));
});

test("dropping directionEdge from the API contract's required list fails", () => {
  const src = real[spec]!.replace("required: [symbol, category, direction, directionEdge,", "required: [symbol, category, direction,");
  assert.notEqual(src, real[spec]);
  assert.ok(directionEdgeViolations({ ...real, [spec]: src }).some((v) => v.startsWith("openapi:")));
});

test("analyzeMarketFromCandles that stops attaching the verdict fails", () => {
  const src = real[aiBrain]!.replace(/analysisDirectionEdge\(/g, "noVerdict(");
  assert.ok(directionEdgeViolations({ ...real, [aiBrain]: src }).some((v) => v.startsWith("aiBrain: expected")));
});
