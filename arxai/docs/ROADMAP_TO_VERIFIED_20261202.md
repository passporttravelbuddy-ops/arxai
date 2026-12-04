# Roadmap: every system to "works, verified" (2026-12-02)

Base: `ati/candidate-review-v1` @ f1c33c6ac. This list replaces the
percentages given on 2026-12-02. Those were judgements. This is a checklist of
concrete gaps, each with a stated proof. An item counts as **works, verified**
only when its proof is a test in the `ci` chain, or recorded evidence that names
the exact commit.

Owner: **ENG** means it can be fixed in the repo. **OWNER** means it needs the
owner by rule. AGENTS.md forbids broker orders, production migrations,
deployment and merging to `main` in agent work. Tokens are typed by the owner
only.

## Status (updated 2026-12-02, after the merges)

"Verified" means the change and its proof merged into
`ati/candidate-review-v1` with both CI checks green, and CI passed again on the
merged head (fe9a89786). Nothing here is on `main` or deployed (C1).

| ID | State | PR | What the audit found |
|---|---|---|---|
| A1 | Verified | #171, guard #180 | Every raw BUY/SELL now carries `directionEdge` at its source. #180 adds a guard that fails CI if a builder drops it, and makes `directionEdge` required in the `MarketBrainResult` schema. |
| A2 | Verified | #172 | Decision surfaces say when a call or edge is not measured. The AI mentor reads through the same presenter. |
| A3 | Verified | #173 | Pattern copy describes shape and says it does not predict. |
| A4 | Verified | #174 | Feasibility score and locked profit state their formulas. Feasibility is the same across profile, size and timeframe, so it is not a measured chance. |
| A5 | Fixed, not verified | #177, #185, #186, #189 | Live evals on 9cc78f09b, 9fa75af2e and e71d49583 passed. The two since FAILED on one zero-tolerance flag each: e30aebd9a (run 46924862642, 104/105 claims) and fe9a89786 (run 47058911186, 94/97 claims). No ungrounded claim reached the user in any run. Both flags are checker false positives on an offer to report the "lot filled" or "filled size" later; #189 fixed the first wording only. The checker removed a correct sentence from the fe9a89786 answer. |
| B1 | Verified | #170, #179 | #179: `GET /risk-events` returned every user's lock and trade-gate events to any signed-in user (the table has no owner column, so the static scan could not see it). The integration-test runner, including `/integration-tests/demo`, had no role check. The write-route guard missed router-level and helper guards (false negatives). It now also has a read-route guard. |
| B2 | Owner | runbook §5 | The script and runbook are ready. |
| B3 | Owner | — | The harness is ready. The owner types the app id and token. |
| B4 | Reclassified; verifier ready | #181 | Partly **not built**. `arx_live_positions` has no realised P&L column, and the absence reconcile stamps only the close. Its write path is off unless `BROKER_ABSENCE_AUTO_RECONCILE_ENABLED=true`. The broker's figure is in bridge-v2 `DEAL_HISTORY`. Added a read-only `verify:broker-sl-close` and runbook §5.1. |
| B5 | Owner | — | Follows C1. |
| C1 | Owner | #165 | Refreshed to the merged candidate (bc3495892). Approval, migrations, deploy and the EA compile are the owner's. |
| C2 | Ready for owner | #182 | The named swap script did not exist, so it was written: read-only, SymbolInfo only. Swap converts to account money per lot per night, or says why it cannot. Mission net profit had `holdsOvernight: false` hard-coded, which hid the swap of swing trades. Runbook §5.2. |
| C3 | Owner first | — | Comes from demo fills. The B4 verifier reports exit vs stop for a broker-side SL close. |
| C4 | Verified | #176 | Stored candles are never deleted by the server. They accumulate only for markets someone requests: there is no background collector. Adding one is a product decision. `report:candle-depth` reports depth per market. |
| C5 | Measured, not complete | `scripts/arx-scorecard/results/2026-12-03-bc349589` | At `bc3495892` (#190-#204 merged): verification 3/3 PASS. Architecture: 4 PASS (platform-safety authority, source, contract, proof), 1 FAIL (platform-safety.callers; fixed by #205, merged after this commit) and 20 UNKNOWN of 25. Operations: 5 UNKNOWN, 1 FAIL (not deployed). |
| C6 | Time | — | Forward SPX VolExp test, T0 2026-12-01. |

Also fixed: a 1 ms clock race that failed a dashboard test at random (#175).
24 of the 39 guard self-tests (the fixtures proving a guard can still fail) ran
in no CI step, though some were cited as proof; #184 runs all 39 on every build.
28 more test files (217 tests) were named by no script, runner or glob; #188 runs them.

A partial architecture review (2026-12-02/03) found the defects below. #187 (pending orders
dropped from exposure) is merged, within the limits named in its PR. The rest were
present in `fe9a89786` and are merged since (#190-#193; F10 is #195):

| # | Defect | PR |
|---|---|---|
| F1, F2 | Held manual closes never settle; an order operation checks a different account than it targets | #190 |
| F3 | Demo payload aliases could make the EA act on a size or stop the governor had not judged | #191 |
| F4 | Demo orders sending only `volume` were blocked | #191 |
| F5 | A live pending order drafted with only `entry` was judged at the market quote | #191 |
| F6 | Live drafts accepted server-only payload keys | #191 |
| F7 | Expired demo pending orders counted as exposure for ever | #191 |
| F8 | The Bridge v2 command channel skipped pickup checks the other transports make | #192 |
| F9 | One live account's sweep hid another live account's open positions | #193 |

Read since: the EA sources, the ATI files, the platform-safety files and most of Position Guardian.
Not yet read: much of self-trade, the rest of Position Guardian's tests and every changed guard.
Until a full source review covers them, 20 gates stay UNKNOWN.
#178 merges #170–#177 together because they all add a step to the one-line
root `ci` script.

## What "works" can and cannot mean for trading signals

The strategy families have no measured edge. On real data 0 of 1,512 cells
survived FDR, net and gross of cost (`docs/RISK_TOOLS_RESULTS.md`,
`scripts/src/research/*`). No code change can create an edge. For these
systems, "works, verified" means the product never presents an unmeasured
direction as a recommendation. Each signal is still produced and recorded so
shadow and paper measurement keep running. The winning-trades grade stays
where the evidence puts it. A real edge has to come from the forward test (C6),
not from relabelling.

## A. Built but wrong

| ID | System | Gap (measured) | Fix | Proof | Owner |
|---|---|---|---|---|---|
| A1 | Signals: aiBrain, strategies | `analyzeMarket*` turns strategy output into BUY/SELL `recommendedAction`. Only the scanner final read and mission selection pass the measured-edge gate (#163). Raw calls go out through `/brain/analyze`, `/brain/symbol/:symbol`, `/ai/market-analysis`, `/ai/generate-trade-card`, `/ai/entry-sniper-score`, scanner single-symbol analysis and the selected-market read. | Attach a `directionEdge` status at the source. Every user-facing BUY/SELL from an unmeasured strategy becomes a watch-only call that names the missing edge. The raw signal is kept for shadow/paper measurement. | Behavioural tests per endpoint, plus a guard: no route returns BUY/SELL without `directionEdge`. | ENG |
| A2 | Decision surfaces | `tradeDecision`, `decisionIntelligence`, the AI mentor daily briefing, the sniper watchlist, one-click/instant-trade previews and chart AI overlays read directional fields. Their edge disclosure has not been audited. | Route each through A1's status. Show "no measured edge" where it applies. | Per-surface tests (API and dashboard). | ENG |
| A3 | Pattern library | Detection is verified (3,200/3,200 planted). Forward outcomes: 0 of 32 cells beat driftless. The pattern-intelligence copy has not been audited for predictive claims. | Audit copy and API fields. Make any predictive claim say "describes shape, does not predict". | Copy test. | ENG |
| A4 | Profit mission | Chance of target is now "Unmeasured" (#157). Expected-profit and progress figures have not been audited against measured data. | Audit every mission figure: measured, unmeasured, or removed. | Mission evidence tests. | ENG |
| A5 | Eleanor | The live eval passes 95.9–100% across runs. The claims checker can still raise false positives on new phrasings. | Re-run the live eval on the candidate and fix any new false positives or true failures. | `eleanor-live-eval` workflow green on the candidate commit. | ENG (needs `OPENAI_API_KEY`, already set) |

## B. Built but unproven

| ID | System | Gap | Fix | Proof | Owner |
|---|---|---|---|---|---|
| B1 | Tenant isolation | 32 route files have no user/role check. Most are pure calculators (body in, result out). `PATCH /strategies` and `POST /strategies/reset` write the shared `strategies` table with no role check, while `POST/DELETE /strategies` need admin. | `requireAdmin` on both. Add a guard that lists every write route without a user/role check against a reviewed allowlist of pure calculators. | Guard in `ci:guards` plus a behavioural test. | ENG |
| B2 | Trade engine, guardian, broker hub | Scorecard `operations.demo-validation`: the 7 scenarios on a real demo bridge are UNKNOWN. | Runbook and verification script ready. The owner runs the EA on demo. | Scorecard evidence for the measured commit. | OWNER (MT5) + ENG (script) |
| B3 | Deriv execution | One guided order was certified (Aug). Reject, partial and requote are unexercised live; the fault-injection suite covers them offline. | The harness is ready in terminal tab c1. The owner types the app id and token. | Run evidence archived. | OWNER |
| B4 | Broker-side SL close P&L | Absence reconcile is built (`runBrokerAbsenceReconcile`). Realised P&L of a broker-side SL close is unproven on demo. | Include an SL hit in the B2 scenarios. | B2 evidence. | OWNER + ENG |
| B5 | Safety, stops, chart fidelity | Verified in tests, not in a running deployment. | Covered by C1 plus the post-deploy preflight. | Preflight output on the deployed commit. | OWNER |

## C. Not built

| ID | System | Gap | Fix | Proof | Owner |
|---|---|---|---|---|---|
| C1 | Deployment | Replit runs 2026-08-31 code. The candidate is not on `main` (#165 waits for approval). Ops scorecard: 5 UNKNOWN, 1 FAIL. | Approve #165. Choose the Replit switch path (live-money env, schema drift). Apply migrations. Compile the EA. | Ops scorecard rows PASS. | OWNER |
| C2 | Swap cost | No swap feed. The mode is inferred from the spec page. | The owner runs `ARX_SwapRates_ReadOnly.mq5`. Then wire swap into the cost model. | Cost tests with measured swaps. | OWNER then ENG |
| C3 | Slippage | Not measured. | Measure requested vs filled price from demo fills (B2/B3). | Measured slippage table. | OWNER then ENG |
| C4 | History depth | Deriv serves about 1 year. The MT5 backfill is patchy. | Check that stored candles are retained and accumulate, then report depth per market. | Depth report test. | ENG |
| C5 | Repo scorecard | Last run 2026-10-26 on another commit. | Re-measure on the candidate with fresh evidence. | `scripts/arx-scorecard/results/<date>`. | ENG |
| C6 | Edge | No tested edge. Forward SPX VolExp test started 2026-12-01. | Wait for the pre-registered decision (274 trades or 2028-03-31). | Pre-registered verdict. | Time |

## Already works (reclassified after the audit)

- **Direction forecast:** honest, not wrong. The panel shows skill against the base rate and says the analogs "have no verified edge". It has near-zero skill and says so.
- **Volatility forecast:** the one measured edge (about 27% QLIKE cut). Shown with measured coverage.

## Order

B1 → A1 → A2 → A3 → A4 → A5 → C4 → C5. Then the OWNER items, with
everything prepared up to the owner's step.
