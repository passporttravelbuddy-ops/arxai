// Sniper Watchlist: the scores are rules, not measured predictions (roadmap
// 2026-12-02, A2). The page shows the server's basis sentence, and a fallback
// with the same meaning when an older server sends none.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import SniperWatchlistPage, { SNIPER_SCORE_BASIS_FALLBACK } from "./sniper-watchlist";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function serve(body: unknown) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
}
const BASE = { items: [], routingMode: "SHARED_MASTER", scannedVenues: ["SHARED_MASTER"], scannedCount: 0 };

describe("Sniper Watchlist score basis", () => {
  it("shows the server's sentence", async () => {
    serve({ ...BASE, scoreBasis: "These scores are rules over each trade's own P&L. Not predictions." });
    render(<SniperWatchlistPage />);
    expect((await screen.findByTestId("watchlist-score-basis")).textContent).toBe("These scores are rules over each trade's own P&L. Not predictions.");
  });

  it("an older server without the field still gets the plain statement", async () => {
    serve(BASE);
    render(<SniperWatchlistPage />);
    const basis = (await screen.findByTestId("watchlist-score-basis")).textContent ?? "";
    expect(basis).toBe(SNIPER_SCORE_BASIS_FALLBACK);
    expect(basis).toMatch(/no graded record/);
    expect(basis).toMatch(/not as predictions/);
  });
});
