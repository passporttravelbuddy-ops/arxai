// A4 — mission figures say what they are.
//
// The feasibility and risk scores are fixed formulas of the required pace, not
// a measured chance of reaching the target, and "locked profit" is closed-trade
// profit floored at zero, not money held aside. This file proves (1) the
// formulas behave the way the on-screen basis lines describe them and (2) the
// basis lines render next to the figures.

import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup, within } from "@testing-library/react";
import { evaluateFeasibility } from "@workspace/domain/profit-mission";

vi.mock("@workspace/api-client-react", () => ({
  usePauseProfitMission: () => ({ mutate: vi.fn(), isPending: false }),
  useResumeProfitMission: () => ({ mutate: vi.fn(), isPending: false }),
  useCancelProfitMission: () => ({ mutate: vi.fn(), isPending: false }),
  getListProfitMissionsQueryKey: () => ["profit-missions"],
  getListProfitMissionEventsQueryKey: (id: number) => ["mission-events", id],
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

import {
  FeasibilityPanel,
  ProtectionPanel,
  FEASIBILITY_SCORE_BASIS,
  LOCKED_PROFIT_BASIS,
} from "./profit-missions";

afterEach(() => cleanup());

function makeMath(over: Record<string, unknown> = {}) {
  return {
    startingAmount: 1000,
    targetAmount: 1300,
    currentValue: 1000,
    requiredProfit: 300,
    requiredReturnPct: 30,
    remainingProfit: 300,
    totalDays: 30,
    tradingDays: 22,
    elapsedDays: 0,
    remainingDays: 30,
    requiredDailyProfit: 10,
    requiredSessionProfit: 10,
    requiredHourlyProfit: 1,
    requiredDailyReturnPct: 0.88,
    timeframeMinutes: 30 * 1440,
    requiredReturnPerHourPct: 0.04,
    requiredDailyEquivalentReturnPct: 0.88,
    progressPct: 0,
    progressPctClamped: 0,
    timeElapsedPct: 0,
    currentDailyProfit: 0,
    paceRatio: 0,
    onTrack: false,
    invalid: false,
    invalidReasons: [],
    ...over,
  } as never;
}

describe("feasibility score is a fixed formula of the required daily return", () => {
  it("the same required daily return gives the same feasibility, whatever the profile, account size or timeframe", () => {
    const a = evaluateFeasibility({ math: makeMath(), riskProfile: "conservative" });
    const b = evaluateFeasibility({ math: makeMath({ startingAmount: 50, targetAmount: 65 }), riskProfile: "extreme" });
    const c = evaluateFeasibility({ math: makeMath({ totalDays: 1, timeframeMinutes: 1440 }), riskProfile: "aggressive" });
    expect(a.feasibilityScore).toBe(Math.round(100 * Math.exp(-0.88 / 3.5)));
    expect(b.feasibilityScore).toBe(a.feasibilityScore);
    expect(c.feasibilityScore).toBe(a.feasibilityScore);
  });

  it("risk adds fixed points for the profile, a small account and a short timeframe", () => {
    const base = evaluateFeasibility({ math: makeMath(), riskProfile: "balanced" }).riskScore;
    const aggressive = evaluateFeasibility({ math: makeMath(), riskProfile: "aggressive" }).riskScore;
    const extreme = evaluateFeasibility({ math: makeMath(), riskProfile: "extreme" }).riskScore;
    expect(aggressive - base).toBe(6);
    expect(extreme - base).toBe(14);
    expect(base).toBe(100 - evaluateFeasibility({ math: makeMath(), riskProfile: "balanced" }).feasibilityScore);
  });
});

describe("mission figures render their basis", () => {
  it("the feasibility card says the scores are formulas, not a measured chance", () => {
    const f = evaluateFeasibility({ math: makeMath(), riskProfile: "balanced" });
    render(<FeasibilityPanel f={f as never} math={makeMath()} />);
    const card = screen.getByTestId("card-feasibility");
    const basis = within(card).getByTestId("feasibility-score-basis");
    expect(basis.textContent).toBe(FEASIBILITY_SCORE_BASIS);
    expect(basis.textContent).toMatch(/not a measured chance/);
  });

  it("the protection panel says locked profit is not held aside", () => {
    render(
      <ProtectionPanel
        protection={{
          milestone: {
            milestone: 25,
            lockedProfit: 80,
            realisedProfit: 80,
            peakRealisedProfit: 90,
            minSetupTier: "B",
            riskMultiplier: 1,
            suggestedMode: "shadow",
            stopAndLock: false,
            givebackTriggered: false,
            reasons: [],
            dailyGoalReached: false,
            warnings: [],
          },
          compounding: {
            active: false,
            multiplier: 1,
            reinvestibleProfit: 0,
            reasons: [],
            blockers: [],
            mode: "off",
            realisedProfit: 80,
            realisedTradeCount: 3,
          },
          missionCompleted: false,
        } as never}
      />,
    );
    const panel = screen.getByTestId("protection-panel");
    expect(within(panel).getByTestId("locked-profit-basis").textContent).toBe(LOCKED_PROFIT_BASIS);
    expect(LOCKED_PROFIT_BASIS).toMatch(/later trades can still lose it/);
  });
});
