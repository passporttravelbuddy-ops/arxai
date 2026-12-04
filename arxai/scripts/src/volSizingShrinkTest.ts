// Test: volatility sizing measured fairly (exposure-matched), on real markets.
//
// Claims:
//   1. The candidate rule can only shrink a trade: shrinkScale is in [0.5, 1]
//      for every input, and a missing forecast shrinks to the floor.
//   2. The pre-registered verdict (vol-sizing-20261202, sha bf7d5768…) holds:
//      at the SAME average size, shrink-only vol sizing does NOT cut drawdowns
//      (it is no better than a smaller fixed size), so it is not wired into
//      sizing. docs/RISK_TOOLS_RESULTS.md states this; the earlier "15% less
//      drawdown" came from risking less on average.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runVolSizingShrink, shrinkScale } from "./research/volSizingShrinkResearch.js";

const HERE = dirname(fileURLToPath(import.meta.url));
let passed = 0;
const ok = (name: string, fn: () => void) => { fn(); passed++; console.log(`  ✓ ${name}`); };

ok("shrinkScale never enlarges and floors at 0.5", () => {
  for (const r of [0, 0.1, 0.5, 0.75, 1, 1.5, 10, Number.POSITIVE_INFINITY, Number.NaN, -1]) {
    const s = shrinkScale(r);
    assert.ok(s >= 0.5 && s <= 1, `ratio ${r} -> ${s}`);
  }
  assert.equal(shrinkScale(Number.NaN), 0.5);
  assert.equal(shrinkScale(3), 1);
});

const r = runVolSizingShrink(join(HERE, "..", "fixtures"));

ok("pre-registered verdict is FAIL, for the stated reasons", () => {
  assert.equal(r.series, 28);
  assert.equal(r.trades, 17582);
  assert.equal(r.verdict, "FAIL");
  assert.ok(r.ratio > 0.95, `drawdown ratio vs exposure-matched ${r.ratio}`);
  assert.ok(r.signP >= 0.05, `sign test p ${r.signP}`);
  // The old 0.5-2x rule is no better than its own exposure-matched control either.
  assert.ok(r.oldRuleDescriptive.ratio > 0.95);
  // Its whole drawdown cut vs FIXED size 1 is explained by smaller average size.
  assert.ok(r.sumDShrink < r.sumDFixed && r.meanShrinkSize < 0.85);
});

ok("docs/RISK_TOOLS_RESULTS.md reports the exposure-matched result", () => {
  const doc = readFileSync(join(HERE, "..", "..", "docs", "RISK_TOOLS_RESULTS.md"), "utf8");
  assert.match(doc, /same average size/);
  assert.match(doc, /volSizingShrinkResearch\.ts/);
});

console.log(`vol sizing (exposure-matched): ${passed} checks passed; verdict ${r.verdict}, drawdown ratio ${r.ratio.toFixed(3)}, sign ${r.signWins}/${r.signN}`);
