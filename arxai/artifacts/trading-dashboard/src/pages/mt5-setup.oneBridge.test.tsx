// One MT5 connection per trader: when the server refuses a second one, the
// setup page shows the server's explanation, not "HTTP 409".
import { describe, expect, it } from "vitest";

const { refusalMessage } = await import("./mt5-setup");

describe("refusalMessage", () => {
  it("shows the server's one-connection explanation", async () => {
    const r = new Response(JSON.stringify({
      error: "ONE_BRIDGE_PER_TRADER", activeConnectionId: 4,
      message: "You already have an MT5 connection. A trader can have one: remove it first, or regenerate its token to reconnect.",
    }), { status: 409 });
    expect(await refusalMessage(r)).toMatch(/A trader can have one/);
  });

  it("falls back to the status when the body has no message", async () => {
    expect(await refusalMessage(new Response("oops", { status: 500 }))).toBe("HTTP 500");
  });
});
