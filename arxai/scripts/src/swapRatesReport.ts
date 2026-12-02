// Read-only report: the broker's swap per lot per night, from the file the
// read-only MT5 script ARX_SwapRates_ReadOnly.mq5 writes.
//
//   pnpm --filter @workspace/scripts run report:swap-rates -- <swap-rates.json> [--json out.json]
//
// Exit 0 when every symbol and side is measured, 3 when some are unconvertible
// or missing (listed, never shown as 0), 1 on a bad or missing file.

import { readFileSync, writeFileSync } from "node:fs";
import { parseSwapRatesExport, summarizeSwapExport, type SwapReading } from "@workspace/risk";

export function renderSwapReport(readings: SwapReading[], accountCurrency: string, exportedAtUtc: string): string {
  const lines = [
    `Swap per 1 lot per night, ${accountCurrency} (+ credit, - charge). Exported ${exportedAtUtc}.`,
    "symbol\tside\tstatus\tper-lot-night\ttriple-day\tmode/reason",
  ];
  for (const r of readings) {
    lines.push(r.status === "measured"
      ? `${r.symbol}\t${r.side}\tmeasured\t${r.perLotNight.toFixed(2)}\t${r.tripleDay ?? "?"}\t${r.mode}`
      : `${r.symbol}\t${r.side}\t${r.status}\t-\t-\t${r.reason}`);
  }
  const unmeasured = readings.filter((r) => r.status !== "measured").length;
  lines.push(`${readings.length - unmeasured}/${readings.length} measured.`);
  return lines.join("\n");
}

function main(argv: string[]): number {
  const args = argv.filter((a) => a !== "--");
  const file = args.find((a) => !a.startsWith("--"));
  const jsonAt = args.indexOf("--json");
  const jsonOut = jsonAt >= 0 ? args[jsonAt + 1] : undefined;
  if (!file || (jsonAt >= 0 && !jsonOut)) {
    console.error("usage: report:swap-rates <swap-rates.json> [--json out.json]");
    return 1;
  }
  let exp;
  try {
    // The EA writes UTF-8; strip a BOM if one is present.
    exp = parseSwapRatesExport(JSON.parse(readFileSync(file, "utf8").replace(/^﻿/, "")));
  } catch (e) {
    console.error(`swap export unreadable: ${(e as Error).message}`);
    return 1;
  }
  const readings = summarizeSwapExport(exp);
  console.log(renderSwapReport(readings, exp.accountCurrency, exp.exportedAtUtc));
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ accountCurrency: exp.accountCurrency, exportedAtUtc: exp.exportedAtUtc, readings }, null, 2));
  return readings.every((r) => r.status === "measured") ? 0 : 3;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main(process.argv.slice(2)));
