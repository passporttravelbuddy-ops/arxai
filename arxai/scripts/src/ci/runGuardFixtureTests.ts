// Runs every guard self-test (scripts/src/ci/check-*.test.ts) in the offline
// `ci` lane.
//
// Why: the guards run on every commit through ci:guards (run-all.ts), but
// their negative-fixture self-tests prove that a guard can still FAIL. On
// 2026-12-02, 24 of 39 self-tests ran nowhere (allowlisted as manual-only in
// check-test-scripts-wired.ts), so a guard could have gone vacuous unnoticed.
// The Tier-1 domain docs cite several of them as proof. Globbing means a new
// guard's self-test joins automatically.
//
// Each file runs in its own process (several call process.exit). Any non-zero
// exit fails the run; zero files found fails too (a broken glob must not pass).

import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./_lib.js";

const DIR = join(ROOT, "scripts", "src", "ci");

export function guardFixtureFiles(dir = DIR): string[] {
  return readdirSync(dir).filter((f) => /^check-.+\.test\.ts$/.test(f)).sort();
}

function main(): number {
  const files = guardFixtureFiles();
  if (files.length === 0) {
    console.error("guard-fixtures: no check-*.test.ts files found");
    return 1;
  }
  const failed: string[] = [];
  for (const f of files) {
    const r = spawnSync(process.execPath, ["--import", "tsx", join(DIR, f)], {
      cwd: join(ROOT, "scripts"),
      encoding: "utf8",
      env: process.env,
    });
    const tail = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n").slice(-1)[0] ?? "";
    if (r.status !== 0) {
      failed.push(f);
      console.error(`[FAIL] ${f} (exit ${r.status ?? r.signal})\n${r.stdout ?? ""}${r.stderr ?? ""}`);
    } else {
      console.log(`[PASS] ${f} :: ${tail.slice(0, 120)}`);
    }
  }
  console.log(`guard-fixtures: ${files.length - failed.length}/${files.length} guard self-tests passed`);
  return failed.length === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(main());
