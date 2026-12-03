// Broker Hub — the one answer to "is this MT5 connection demo or live?".
//
// The account type the EA reports decides. The stored mode is used only when
// the EA has not reported a type, so a demo account is never labelled LIVE (and
// a real-money account never DEMO) because of a stored mode. A label only: it
// grants and refuses nothing.
//
// Pure: no IO, no imports.

export type MT5ConnectionEnvironment = "MOCK" | "LIVE" | "DEMO" | "UNKNOWN";

export function mt5ConnectionEnvironment(
  mode: string | null | undefined,
  accountType: string | null | undefined,
): MT5ConnectionEnvironment {
  const m = mode?.trim().toUpperCase() ?? "";
  const t = accountType?.trim().toLowerCase() ?? "";
  if (m === "MOCK") return "MOCK";
  if (t === "live" || t === "real") return "LIVE";
  if (t === "demo" || t === "contest") return "DEMO";
  if (m === "LIVE") return "LIVE";
  if (m === "DEMO") return "DEMO";
  return "UNKNOWN";
}

/** The read contract has no MOCK environment: a mock connection is UNKNOWN there. */
export function brokerReadEnvironment(
  mode: string | null | undefined,
  accountType: string | null | undefined,
): "UNKNOWN" | "DEMO" | "LIVE" {
  const e = mt5ConnectionEnvironment(mode, accountType);
  return e === "MOCK" ? "UNKNOWN" : e;
}
