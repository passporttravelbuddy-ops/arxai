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
