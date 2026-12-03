// Demo command payload — one reading for the Risk Governor and the EA (pure, no I/O).
//
// POST /me/demo-commands accepts a free-form payload, and several readers take
// the same fact from different keys: the Risk Governor and the attribution row
// read `lotSize`, EA v1.31+ reads `lotSize` then `volume` / `lot`, EA v1.26-1.29
// reads `volume` then `lot`, and the dashboard sends `volume`, `lotSize` or
// both. The EA also finds a field by searching the command text for its name,
// so a nested object, or a key such as `commandId`, is read as if it were the
// command's own.
//
//   canonicaliseDemoPayload — at draft: every alias of one field must agree, and
//     the canonical key is what the governor judges. A conflict is refused.
//   demoEaPayload — at poll: only the fields the EA executes, flat, with every
//     alias an EA build reads set to the one governed value.

import { ticketString } from "./demoPendingOrder.js";

const SIZE_KEYS = ["lotSize", "volume", "lot"] as const;
const STOP_KEYS = ["stopLoss", "sl"] as const;
const TARGET_KEYS = ["takeProfit", "tp"] as const;
const ENTRY_KEYS = ["entry", "price"] as const;
const POSITION_TICKET_KEYS = ["ticket", "positionTicket", "brokerPositionId", "brokerTicket"] as const;
const ORDER_TICKET_KEYS = ["orderTicket", "ticket"] as const;

export type DemoPayloadResult =
  | { ok: true; payload: Record<string, unknown> }
  | { ok: false; reason: string };

/** A number, or a plain decimal string. Anything else is not a number. */
function numeric(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) return Number(v);
  return null;
}

const present = (p: Record<string, unknown>, k: string) => Object.hasOwn(p, k) && p[k] != null && p[k] !== "";

/** The one value the aliases agree on: undefined when none is set, null when unreadable or in conflict. */
function agreed<T>(p: Record<string, unknown>, keys: readonly string[], read: (v: unknown) => T | null): T | null | undefined {
  let out: T | undefined;
  for (const k of keys) {
    if (!present(p, k)) continue;
    const v = read(p[k]);
    if (v == null || (out !== undefined && out !== v)) return null;
    out = v;
  }
  return out;
}

const positive = (v: unknown) => { const n = numeric(v); return n != null && n > 0 ? n : null; };
const nonNegative = (v: unknown) => { const n = numeric(v); return n != null && n >= 0 ? n : null; };

/** Plain broker symbol text: no quote, backslash or control character can reach the EA's text reader. */
function symbolText(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return s.length > 0 && s.length <= 64 && !/["\\\u0000-\u001f]/.test(s) ? s : null;
}

/**
 * Resolve the aliases to the keys the governor reads. Fields that are not set
 * stay unset (the governor and the EA decide whether they are required); a
 * field that is set but unreadable, or set to two values, is refused.
 */
export function canonicaliseDemoPayload(commandType: string, payload: Record<string, unknown>): DemoPayloadResult {
  const out: Record<string, unknown> = { ...payload };
  if (Object.hasOwn(payload, "symbol") && payload["symbol"] != null && payload["symbol"] !== "") {
    const symbol = symbolText(payload["symbol"]);
    if (symbol == null) return { ok: false, reason: "INVALID_SYMBOL" };
    out["symbol"] = symbol;
  }
  const fields: Array<[canonical: string, keys: readonly string[], read: (v: unknown) => number | null, reason: string]> = [
    ["lotSize", SIZE_KEYS, positive, "INVALID_OR_CONFLICTING_ORDER_SIZE"],
    ["stopLoss", STOP_KEYS, nonNegative, "INVALID_OR_CONFLICTING_STOP_LOSS"],
    ["takeProfit", TARGET_KEYS, nonNegative, "INVALID_OR_CONFLICTING_TAKE_PROFIT"],
    ...(commandType === "PLACE_PENDING_ORDER"
      ? [["price", ENTRY_KEYS, positive, "INVALID_OR_CONFLICTING_PENDING_PRICE"] as [string, readonly string[], typeof positive, string]]
      : []),
  ];
  for (const [canonical, keys, read, reason] of fields) {
    const v = agreed(payload, keys, read);
    if (v === null) return { ok: false, reason };
    // Aliases the caller set stay, with the agreed value (screens read them back).
    if (v !== undefined) for (const k of [canonical, ...keys.filter((key) => present(payload, key))]) out[k] = v;
  }
  if (commandType === "CLOSE_POSITION" || commandType === "MODIFY_SLTP") {
    const ticket = agreed(payload, POSITION_TICKET_KEYS, ticketString);
    if (ticket === null) return { ok: false, reason: "INVALID_OR_CONFLICTING_POSITION_TICKET" };
    if (ticket === undefined) return { ok: false, reason: "POSITION_TICKET_REQUIRED" };
    for (const k of ["ticket", ...POSITION_TICKET_KEYS.filter((key) => present(payload, key))]) out[k] = ticket;
  } else if (commandType === "CANCEL_PENDING_ORDER") {
    const ticket = agreed(payload, ORDER_TICKET_KEYS, ticketString);
    if (ticket === null) return { ok: false, reason: "INVALID_OR_CONFLICTING_ORDER_TICKET" };
  }
  return { ok: true, payload: out };
}

/**
 * The payload an EA is served: the executable fields only, flat, each alias
 * carrying the same governed value. Audit data on the stored row (readiness
 * snapshot, notes, signal context) is never part of the command text. A stored
 * row whose aliases disagree is not served (null).
 */
export function demoEaPayload(commandType: string, payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const p = payload as Record<string, unknown>;
  const canonical = canonicaliseDemoPayload(commandType, p);
  if (!canonical.ok) return null;
  const c = canonical.payload;
  const out: Record<string, unknown> = {};
  const put = (keys: readonly string[], v: unknown) => { for (const k of keys) out[k] = v; };
  if (typeof c["symbol"] === "string" && c["symbol"]) out["symbol"] = c["symbol"];
  const side = String(c["side"] ?? "").toUpperCase();
  if (side === "BUY" || side === "SELL") out["side"] = side;
  if (c["lotSize"] != null) put(SIZE_KEYS, c["lotSize"]);
  if (c["stopLoss"] != null) put(STOP_KEYS, c["stopLoss"]);
  if (c["takeProfit"] != null) put(TARGET_KEYS, c["takeProfit"]);
  if (commandType === "PLACE_PENDING_ORDER") {
    if (c["price"] != null) put(ENTRY_KEYS, c["price"]);
    if (typeof c["orderType"] === "string" && /^[A-Z_]{1,32}$/.test(c["orderType"])) out["orderType"] = c["orderType"];
    const limit = positive(c["stopLimitPrice"]);
    if (limit != null) out["stopLimitPrice"] = limit;
    const expiry = positive(c["expirationEpoch"]);
    if (expiry != null) out["expirationEpoch"] = Math.floor(expiry);
  }
  if (commandType === "CLOSE_POSITION" || commandType === "MODIFY_SLTP") put(["ticket", "positionTicket"], c["ticket"]);
  if (commandType === "CANCEL_PENDING_ORDER") {
    const ticket = ticketString(c["orderTicket"]) ?? ticketString(c["ticket"]);
    if (ticket != null) put(ORDER_TICKET_KEYS, ticket);
  }
  return out;
}
