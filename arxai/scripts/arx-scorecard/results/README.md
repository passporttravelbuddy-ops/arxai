# Latest Tier 1 measurement

**TIER 1 COMPLETE — READY FOR BROKER VALIDATION** at candidate `c57fbd7c933aa2876e1b5ca484e43f55468b29c5` (2026-12-05).

- Architecture: **25/25 PASS**. All five domains were re-attested in this pass: Risk Governor,
  Trade Engine, Position Guardian, Broker Hub and Platform Safety. Each domain's changed source since
  its last full review was read as full files or full diffs, and its suites were run on a disposable
  PostgreSQL.
- Two defects found in this pass are fixed at this commit, each with a test that fails on the old code:
  - #217: a DEMO position partly closed by ARX and finished by the broker counted only ARX's
    part in the loss limits.
  - #218: live could be armed during a safety-core stop.
- Verification: **3/3 PASS**: types, 90/90 guards (40/40 guard self-tests) and regressions, from
  CI run 47514006327 on this exact commit.
- Operations: **5 UNKNOWN, 1 FAIL (not deployed)**. All six are owner actions.
- The live-model Eleanor eval on this commit **PASSED** (run 47514009339): 51/51 answered,
  102/103 claims verified, 0 leaked. The previous run, on `fd2b4efcd`, failed on a checker false
  positive (fixed by #220); that failure is recorded.
- This is not a claim of production readiness. Residual limits, EA defects that need an owner
  recompile, and the owner-only operations gates are listed in the evidence limitations.

[Offline dashboard](2026-12-05-c57fbd7c/index.html) ·
[CSV](2026-12-05-c57fbd7c/scorecard.csv) ·
[Metrics](2026-12-05-c57fbd7c/metrics.json) ·
[Evidence and log digests](2026-12-05-c57fbd7c/evidence.json)

# Previous measurement: 2026-12-03, `bc3495892`

The text below describes that commit only.

**TIER 1 NOT COMPLETE** at candidate `bc3495892631a901f63b93795c170d555ff213dd` (2026-12-03).

- Architecture: **4 PASS, 1 FAIL, 20 UNKNOWN** of 25. PASS: `platform-safety.authority`,
  `.source`, `.contract` and `.proof`. FAIL: `platform-safety.callers`, because three readiness
  reads say live is available while dispatch refuses (fixed by #205, merged after this commit). UNKNOWN
  means the full source review the rubric asks for has not been done at this commit.
- The two earlier FAILs (`risk-governor.callers`, `broker-hub.contract`) were fixed by #191 and
  #193. They are UNKNOWN now, not PASS, for the same reason.
- Verification: **3/3 PASS** (types, 90/90 guards, regressions), from CI run 47195546083.
- Operations: **5 UNKNOWN, 1 FAIL (not deployed)**; all owner actions.
- The live-model Eleanor eval **FAILED** on `fe9a89786` (run 47058911186) and was not run on this
  commit; see the evidence limitations.

[Offline dashboard](2026-12-03-bc349589/index.html) ·
[CSV](2026-12-03-bc349589/scorecard.csv) ·
[Metrics](2026-12-03-bc349589/metrics.json) ·
[Evidence and log digests](2026-12-03-bc349589/evidence.json)

# Previous measurement: 2026-12-03, `fe9a89786`

The text below describes that commit only.

**TIER 1 NOT COMPLETE** at candidate `fe9a89786e80fc5cb47712381209a0783c05dddc` (2026-12-03).

- Architecture: **0 PASS, 2 FAIL, 23 UNKNOWN** of 25. The FAILs are `risk-governor.callers`
  and `broker-hub.contract`, on defects found at this commit (fixes open in #191 and #193).
  UNKNOWN means only part of the changed source has been reviewed since `cc0f268d`.
- Verification: **3/3 PASS** (types, 90/90 guards, regressions), from CI run 47058906261.
- Operations: **5 UNKNOWN, 1 FAIL (not deployed)**; all owner actions.
- The live-model Eleanor eval on this commit **FAILED** (run 47058911186); see the evidence limitations.

[Offline dashboard](2026-12-03-fe9a8978/index.html) ·
[CSV](2026-12-03-fe9a8978/scorecard.csv) ·
[Metrics](2026-12-03-fe9a8978/metrics.json) ·
[Evidence and log digests](2026-12-03-fe9a8978/evidence.json)

# Previous measurement: 2026-10-26, `cc0f268d`

The text below describes that commit only. It does not describe the current candidate.

**TIER 1 COMPLETE — READY FOR BROKER VALIDATION** under approved Option A.

- Architecture: **25/25 required gates PASS** across the five domains.
- Verification: **3/3 required gates PASS**.
- Operations: **5 UNKNOWN, 1 FAIL (not deployed)**.
- Physical position-table consolidation remains explicitly DEFERRED.

Measured implementation: `cc0f268d2eee439db382ce5c30b3d4becff82dc2`. The following report commit changes only
documentation and evidence; application and test source remain the measured tree.
This is not a claim of complete production readiness or a weighted percentage.
The old 68.7% score is not comparable with Scorecard v2.

[Offline dashboard](2026-10-26-cc0f268d/index.html) ·
[CSV](2026-10-26-cc0f268d/scorecard.csv) ·
[Metrics](2026-10-26-cc0f268d/metrics.json) ·
[Evidence and log digests](2026-10-26-cc0f268d/evidence.json) ·
[Architecture breakdown and responsibilities](../../../docs/ARCHITECTURE_MAP.md) ·
[Owner runbook](../../../docs/TIER1_OWNER_RUNBOOK.md)

## Fresh verification

The full configured CI aggregate passed all 308 sequential command steps,
including **87/87 guards**. Integration passed **132 entries** (121 spawned and
11 in-process) against a separate new local database. Full typechecking and both
production builds passed. Tests used isolated local databases, UTC and no
inherited provider, broker or email credentials.

A production-mode application smoke test served the actual built dashboard,
login/reset deep links and assets, retained anonymous API rejection and kept
unknown API/private/missing-asset paths out of HTML fallback. Its database was
read-only. The preflight command correctly refused incomplete controls with exit
2. Temporary harness invocation mistakes were corrected before this passing run;
no application behavior was changed to satisfy the smoke check.

Complete logs are retained as gzip files with stored and raw SHA-256 digests.
The scorecard reads explicit evidence; it does not run tests or inspect production.

## Development versus production

The user approved updates to ARX AI baseline import (@portavainc). This revision
was installed there while preserving its Replit configuration and existing work.
Development passed 73 focused regressions, 87 guards, API/dashboard typechecks
and both builds. These results are additional environment checks, not substitutes
for the local evidence above or production receipts.

The repaired adapter returned a current real EURUSD quote with bid/ask at
10:56 UTC on October 26. All three configured intraday-candle paths reported
restricted access. See [market-data readiness](../../../docs/TIER1_MARKET_DATA_READINESS.md).
No provider subscription was changed. No actual broker test, order, production
release or real email/alert send was performed. The prior request to locate the
original scorecard is retired permanently; use this repository-owned report.

## Reproduce

```sh
python3 scripts/arx-scorecard/measure.py --ref cc0f268d2eee439db382ce5c30b3d4becff82dc2 --evidence scripts/arx-scorecard/results/2026-10-26-cc0f268d/evidence.json --output /tmp/arx-scorecard/metrics.json
python3 scripts/arx-scorecard/build_csv.py /tmp/arx-scorecard/metrics.json --output-dir /tmp/arx-scorecard
```

The regenerated metrics match except for measurement time. A changed implementation
needs its own review and checks. Historical reports remain in adjacent folders.
