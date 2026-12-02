// Strategy Settings shows only measured numbers and does not pretend its
// switches drive the scanner. The table used to be seeded with constant win
// rates (for example 53.4% over 28 signals) that this page showed as results.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Strategy } from "@workspace/api-client-react";

const state = vi.hoisted(() => ({ strategies: [] as unknown[], role: "TRADER" }));
vi.mock("@workspace/api-client-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useGetStrategies: () => ({ data: state.strategies, isLoading: false }),
  useUpdateStrategy: () => ({ mutate: vi.fn(), isPending: false }),
  useResetStrategies: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ user: { id: 1, role: state.role }, isSignedIn: true, isLoading: false }),
}));
import StrategySettings from "./strategy-settings";

// jsdom has no ResizeObserver; the parameter sliders need one to mount.
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;

const base: Strategy = {
  id: 1, name: "Session Breakout", description: "Opening-range breakout.", enabled: true,
  parameters: {}, winRate: null, totalSignals: null, edgeDetected: null, measurementSource: null,
};

function renderPage() {
  return render(<QueryClientProvider client={new QueryClient()}><StrategySettings /></QueryClientProvider>);
}

afterEach(() => cleanup());

describe("Strategy Settings truth", () => {
  it("an unmeasured strategy shows 'not measured', never a win rate", () => {
    state.strategies = [base]; state.role = "TRADER";
    renderPage();
    expect(screen.getByText("not measured")).toBeTruthy();
    expect(screen.getByTestId("strategy-measurement").textContent).toBe("Not measured: no graded calls for this strategy yet.");
    expect(document.body.textContent).not.toMatch(/Win Rate/);
  });

  it("a measured strategy shows the fit's rate, sample, source and edge verdict", () => {
    state.strategies = [{ ...base, winRate: 41.3, totalSignals: 812, edgeDetected: false, measurementSource: "historical_replay" }];
    renderPage();
    expect(screen.getByText("41.3% measured")).toBeTruthy();
    expect(screen.getByTestId("strategy-measurement").textContent).toBe(
      "Measured hit rate 41.3% over 812 graded calls (historical_replay). The fit found no measured edge.");
  });

  it("says the scanner does not read the switches, and a trader cannot change them", () => {
    state.strategies = [base]; state.role = "TRADER";
    renderPage();
    const note = screen.getByTestId("strategy-settings-not-read").textContent ?? "";
    expect(note).toMatch(/The scanner and Eleanor do not read them/);
    expect(note).toMatch(/Only an admin can change them/);
    expect(screen.getByRole("switch", { name: "Session Breakout on or off" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("button", { name: /Apply Preset/ }).hasAttribute("disabled")).toBe(true);
  });

  it("an admin can still change them", () => {
    state.strategies = [base]; state.role = "ADMIN";
    renderPage();
    expect(screen.getByRole("switch", { name: "Session Breakout on or off" }).hasAttribute("disabled")).toBe(false);
    expect(screen.getByTestId("strategy-settings-not-read").textContent).not.toMatch(/Only an admin/);
  });
});
