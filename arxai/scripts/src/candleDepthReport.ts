// Stored-candle depth report (roadmap C4). READ-ONLY.
//
// Reads one aggregate row per stored series from `market_candles` and prints
// how deep each series reaches, how dense it is, whether it meets its depth
// target and whether it is still being written to. Writes nothing to the DB.
//
//   pnpm --filter @workspace/scripts run report:candle-depth
//   pnpm --filter @workspace/scripts run report:candle-depth -- --json out.json --md out.md
//
// Run it against the database whose depth you want measured (DATABASE_URL).
// The numbers describe that database only.

import { writeFileSync } from "node:fs";
import { listStoredSeries } from "../../artifacts/api-server/src/lib/data/candleCache.js";
import {
  renderCandleDepthMarkdown,
  summarizeCandleDepth,
} from "../../artifacts/api-server/src/lib/data/candleDepthSummary.js";

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] ?? null : null;
}

async function main(): Promise<void> {
  const rows = await listStoredSeries();
  const summary = summarizeCandleDepth(rows, Date.now());
  const md = renderCandleDepthMarkdown(summary);
  const jsonPath = arg("--json");
  const mdPath = arg("--md");
  if (jsonPath) writeFileSync(jsonPath, JSON.stringify(summary, null, 2));
  if (mdPath) writeFileSync(mdPath, md);
  process.stdout.write(md);
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error("candle depth report failed:", err instanceof Error ? err.message : err);
    process.exit(1);
  },
);
