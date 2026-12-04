// Market Brain direction edge (roadmap 2026-12-02, A1). The Brain's BUY or
// SELL has no graded record, so the page must say it is a watch idea, not a
// trade, with the server's reason. Only a measured edge removes the line.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const h = vi.hoisted(() => ({
  analysis: null as unknown,
  fail: false,
}));

vi.mock("@workspace/api-client-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getRunBrainAnalysisMutationOptions: () => ({
    mutationFn: async () => {
      if (h.fail) throw new Error("HTTP 500");
      return h.analysis;
    },
  }),
  getGetBrainSymbolsQueryKey: () => ["brain-symbols"],
  getBrainSymbols: async () => [{ symbol: "EURUSD", displayName: "EUR/USD", brokerSymbol: "EURUSD" }],
}));

const { default: BrainAnalysis } = await import("./brain-analysis");

// Exactly the shape refuseInsufficientRealData() returns.
const REFUSAL = {
  available: false,
  reason: "INSUFFICIENT_REAL_DATA",
  symbol: "EURUSD",
  direction: "WAIT",
  confidence: 0,
  riskApproved: false,
  blockedReason: "INSUFFICIENT_REAL_DATA: only 12/60 real closed candles available from deriv",
  reasons: [
    "INSUFFICIENT_REAL_DATA: only 12/60 real closed candles available from deriv",
    "ARX does not analyze fabricated candles — analysis is withheld until a real feed serves enough closed bars.",
  ],
  timestamp: new Date().toISOString(),
};

const FULL = {
  available: true,
  symbol: "EURUSD", category: "forex", direction: "BUY", confidence: 72,
  entry: 1.08512, stopLoss: 1.08401, takeProfit: 1.08697, riskReward: 1.67,
  strategy: "Trend Continuation", marketCondition: "Strong Uptrend",
  technicalBias: "Bullish", macroBias: "Neutral", session: "London", newsRisk: "Medium",
  riskApproved: true, blockedReason: "", reasons: ["Trend up"], timestamp: new Date().toISOString(),
  scoring: {
    confidence: 72,
    breakdown: {
      technicalContrib: 36, macroContrib: 10, sessionContrib: 9, strategyContrib: 12.8,
      newsDeduction: 8, volatilityDeduction: 0, spreadDeduction: 0,
      formula: "technicalScore×0.45 + macro×0.20 + session×0.10 + strategy×0.15 − penalties",
    },
  },
  symbolInfo: null,
  technicalDetails: {
    trendDirection: "Bullish", trendStrength: 70, emaAlignment: "Full Bull", rsiState: "Bullish",
    rsiValue: 61, atrState: "Normal", atrValue: 0.0007, structure: "Higher Highs", liquiditySweep: "None",
    chopScore: 30, volatilityExpansion: false, supportLevels: [], resistanceLevels: [],
  },
  macroDetails: {
    type: "unavailable", providerConnected: false, macroBias: "Neutral", macroScore: 50,
    safetyNote: "No live macro/fundamentals provider is connected.", notes: [],
  },
  sessionDetails: { session: "London", liquidityLevel: "High", recommendedMarkets: [], caution: "None", sessionScore: 90 },
  newsDetails: { majorNewsSoon: true, riskLevel: "Medium", blockTrading: false, reason: "CPI in 3h", providerConnected: true },
  candleSource: "deriv",
  candleCount: 250,
};

async function run(analysis: unknown, fail = false) {
  h.analysis = analysis;
  h.fail = fail;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={qc}><BrainAnalysis /></QueryClientProvider>);
  await screen.findByText("EUR/USD (EURUSD)");
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "EURUSD" } });
  fireEvent.click(screen.getByText("Run Brain Analysis"));
}

afterEach(cleanup);


const UNMEASURED = {
  status: "unmeasured", actionable: false, probability: null, n: 0, breakEven: null, source: "none",
  reason: "ARX has no measured record that BUY setups on EURUSD M1 like this one win (unmeasured (N=0)). Treat it as a watch idea, not a trade.",
};

describe("Market Brain direction edge", () => {
  it("an unmeasured BUY is shown as a watch idea with the server's reason", async () => {
    await run({ ...FULL, directionEdge: UNMEASURED });
    const line = (await screen.findByTestId("brain-direction-edge")).textContent ?? "";
    expect(line).toMatch(/Watch idea, not a trade/);
    expect(line).toMatch(/no measured record that BUY setups on EURUSD M1/);
  });

  it("a server without the verdict is read as unmeasured, never as a trade", async () => {
    await run(FULL);
    const line = (await screen.findByTestId("brain-direction-edge")).textContent ?? "";
    expect(line).toMatch(/Watch idea, not a trade/);
  });

  it("a measured edge above break-even shows no watch line", async () => {
    await run({ ...FULL, directionEdge: { status: "measured_edge", actionable: true, reason: null, probability: 0.48, n: 900, breakEven: 0.375, source: "historical_replay" } });
    await screen.findByTestId("brain-provenance");
    expect(screen.queryByTestId("brain-direction-edge")).toBeNull();
  });

  it("a WAIT decision has no watch line", async () => {
    await run({ ...FULL, direction: "WAIT", stopLoss: 0, takeProfit: 0, riskReward: 0, directionEdge: { ...UNMEASURED, status: "no_call", reason: null } });
    await screen.findByTestId("brain-provenance");
    expect(screen.queryByTestId("brain-direction-edge")).toBeNull();
  });
});
