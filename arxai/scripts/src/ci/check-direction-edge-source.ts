import { join } from "node:path";
import { read, reportResult, ROOT, type CheckResult } from "./_lib.js";

// Direction-edge at the source (roadmap 2026-12-02, A1 proof).
//
// A BUY/SELL from a strategy with no measured edge must reach users as a watch
// idea with a reason, never as a recommendation. A1 attached a `directionEdge`
// verdict where each directional read is built. This guard locks the structure
// that makes that hold for every route:
//   - the raw market-analysis builders stay private, so every MarketAnalysis
//     comes through analyzeMarketFromCandles, which attaches the verdict;
//   - the result types REQUIRE directionEdge (a new field-less return fails to
//     compile), and the API contract requires it on MarketBrainResult;
//   - each builder and the scanner's final-read gate call directionEdgeVerdict
//     (the selected-market read inherits the analysis's verdict).

const API = join(ROOT, "artifacts/api-server/src");
type Rule = { file: string; label: string; must?: RegExp[]; mustNot?: RegExp[] };

export const RULES: Rule[] = [
  {
    file: join(API, "lib/aiBrain.ts"), label: "aiBrain",
    must: [
      /interface MarketAnalysis\b[\s\S]*?\n\s+directionEdge: DirectionEdge;/,
      /export function analyzeMarketFromCandles\([\s\S]*?analysisDirectionEdge\(/,
      /directionEdgeVerdict\(/,
    ],
    mustNot: [/export\s+(?:async\s+)?function\s+(analyzeMarketFromCandlesRaw|analyzeCore)\b/],
  },
  {
    file: join(API, "brain/marketBrain.ts"), label: "marketBrain",
    must: [/interface MarketBrainResult\b[\s\S]*?\n\s+directionEdge: DirectionEdge;/, /directionEdge: directionEdgeVerdict\(/],
  },
  {
    file: join(API, "lib/scannerSelected/selectedMarket.ts"), label: "selectedMarket",
    // Inherits the verdict the MarketAnalysis already carries.
    must: [/interface SelectedMarketResult\b[\s\S]*?\n\s+directionEdge: DirectionEdge;/, /\?\s*\w+\.directionEdge\b/],
  },
  {
    file: join(API, "lib/marketScanner.ts"), label: "marketScanner",
    must: [/function edgeEvidenceShortfall\([\s\S]*?directionEdgeVerdict\(/],
  },
  {
    file: join(ROOT, "lib/api-spec/openapi.yaml"), label: "openapi",
    must: [/\n    MarketBrainResult:\n(?:      .*\n)*?      required: \[[^\]]*\bdirectionEdge\b/],
  },
];

export function directionEdgeViolations(sources: Record<string, string>, rules: Rule[] = RULES): string[] {
  const out: string[] = [];
  for (const r of rules) {
    const src = sources[r.file];
    if (src == null) { out.push(`${r.label}: file missing (${r.file})`); continue; }
    for (const re of r.must ?? []) if (!re.test(src)) out.push(`${r.label}: expected ${re.source.slice(0, 90)}`);
    for (const re of r.mustNot ?? []) if (re.test(src)) out.push(`${r.label}: forbidden ${re.source.slice(0, 90)}`);
  }
  return out;
}

export function checkDirectionEdgeSource(): CheckResult {
  const sources: Record<string, string> = {};
  for (const r of RULES) { try { sources[r.file] = read(r.file); } catch { /* reported as missing */ } }
  const violations = directionEdgeViolations(sources);
  return {
    name: "direction-edge-source",
    ok: violations.length === 0,
    violations,
    notes: [`${RULES.length} directional builders carry a required directionEdge verdict`],
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const r = checkDirectionEdgeSource();
  reportResult(r);
  process.exit(r.ok ? 0 : 1);
}
