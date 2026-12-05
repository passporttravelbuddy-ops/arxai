// One reading of a demo command payload (demoCommandPayload.ts): the Risk
// Governor judges `lotSize` / `stopLoss`, and the EA can only execute those.
// Offline, pure. The EA reader below repeats the search rule of the MQL5
// source (JsonReadDouble / JsonReadString: first match of `"field":`).
// Run: pnpm --filter @workspace/api-server run test:demo-pending-orders

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canonicaliseDemoPayload, demoEaPayload } from "../demoCommandPayload.js";
import { buildDemoPollCommands } from "../demoBridgeContract.js";
import { demoPendingExpired } from "../demoPendingOrder.js";

const readNumber = (text: string, field: string): number => {
  const at = text.indexOf(`"${field}":`);
  if (at < 0) return 0;
  return Number(/^ *([0-9eE.+-]+)/.exec(text.slice(at + field.length + 3))?.[1] ?? 0);
};
const eaV131Size = (text: string) => text.includes('"lotSize":') ? readNumber(text, "lotSize")
  : text.includes('"volume":') ? readNumber(text, "volume") : readNumber(text, "lot");
const eaV128Size = (text: string) => readNumber(text, "volume") > 0 ? readNumber(text, "volume") : readNumber(text, "lot");

const now = new Date("2026-12-03T08:00:00Z");
const serve = (payload: Record<string, unknown>, commandType = "PLACE_MARKET_ORDER") =>
  buildDemoPollCommands([{ commandId: "dmcmd_1", commandType, payload, sentAt: new Date(now.getTime() - 5000), eaVersionAtDispatch: "1.35" }], now, 120_000);
const text = (payload: Record<string, unknown>, commandType?: string) => JSON.stringify({ ok: true, commands: serve(payload, commandType) });
const order = { symbol: "EURUSD", side: "BUY", stopLoss: 1.09, takeProfit: 1.12 };

test("the dashboard's `volume` is the size the governor reads", () => {
  for (const key of ["volume", "lot", "lotSize"]) {
    const r = canonicaliseDemoPayload("PLACE_MARKET_ORDER", { ...order, [key]: 0.02 });
    assert.ok(r.ok);
    assert.equal(r.payload["lotSize"], 0.02, key);
    assert.equal(r.payload[key], 0.02, "screens read their own key back");
  }
});

test("a size, stop or target set to two values is refused, never resolved", () => {
  const refuse = (p: Record<string, unknown>, type = "PLACE_MARKET_ORDER") => {
    const r = canonicaliseDemoPayload(type, { ...order, lotSize: 0.01, ...p });
    return r.ok ? "OK" : r.reason;
  };
  assert.equal(refuse({ volume: 0.01, lot: "0.01" }), "OK");
  assert.equal(refuse({ volume: 5 }), "INVALID_OR_CONFLICTING_ORDER_SIZE");
  assert.equal(refuse({ lot: 5 }), "INVALID_OR_CONFLICTING_ORDER_SIZE");
  assert.equal(refuse({ lotSize: 0 }), "INVALID_OR_CONFLICTING_ORDER_SIZE");
  assert.equal(refuse({ lotSize: "1e9" }), "INVALID_OR_CONFLICTING_ORDER_SIZE");
  assert.equal(refuse({ sl: 1.05 }), "INVALID_OR_CONFLICTING_STOP_LOSS");
  assert.equal(refuse({ stopLoss: "tight" }), "INVALID_OR_CONFLICTING_STOP_LOSS");
  assert.equal(refuse({ tp: 1.3 }), "INVALID_OR_CONFLICTING_TAKE_PROFIT");
  assert.equal(refuse({ price: 1.1, entry: 1.2 }, "PLACE_PENDING_ORDER"), "INVALID_OR_CONFLICTING_PENDING_PRICE");
  assert.equal(refuse({ ticket: "42", positionTicket: "43" }, "CLOSE_POSITION"), "INVALID_OR_CONFLICTING_POSITION_TICKET");
  assert.equal(refuse({}, "CLOSE_POSITION"), "POSITION_TICKET_REQUIRED");
  assert.equal(refuse({ orderTicket: "1", ticket: "2" }, "CANCEL_PENDING_ORDER"), "INVALID_OR_CONFLICTING_ORDER_TICKET");
  assert.equal(refuse({ symbol: 'EURUSD","lotSize":5' }), "INVALID_SYMBOL");
});

test("a text stop becomes the number the EA can read (EA number reader sees 0 for text)", () => {
  assert.equal(readNumber('{"stopLoss":"1.09"}', "stopLoss"), 0, "why: text reads as no stop at all");
  assert.equal(readNumber(text({ ...order, lotSize: 0.01, stopLoss: "1.09" }), "stopLoss"), 1.09);
});

test("every EA build is served the one governed size, stop and target", () => {
  const t = text({ ...order, lotSize: 0.01 });
  assert.equal(eaV131Size(t), 0.01);
  assert.equal(eaV128Size(t), 0.01);
  for (const [a, b] of [["stopLoss", "sl"], ["takeProfit", "tp"]] as const) assert.equal(readNumber(t, a), readNumber(t, b));
  assert.equal(readNumber(t, "sl"), 1.09);
});

test("nested data and command keys in a stored payload never reach the EA", () => {
  const stored = {
    ...order, lotSize: 0.01, a: { lotSize: 50, stopLoss: 0.0001 }, commandId: "injected",
    commandType: "PLACE_MARKET_ORDER", secondsUntilExpiry: 9999, bridgeReadinessAtDraft: { accountLogin: "1" }, notes: "x",
  };
  // Postgres jsonb orders keys by length, so "a" is written before "lotSize".
  assert.equal(eaV131Size(JSON.stringify({ payload: { a: stored.a, lotSize: 0.01 } })), 50, "why: the first match is the nested one");
  const t = text(stored);
  assert.equal(eaV131Size(t), 0.01);
  assert.equal(readNumber(t, "stopLoss"), 1.09);
  assert.equal(readNumber(t, "secondsUntilExpiry"), 115);
  assert.equal(t.split('"commandId":').length - 1, 1, "the EA splits commands on commandId");
  assert.ok(!t.includes("injected") && !t.includes("accountLogin"));
});

test("a stored row whose aliases disagree is not served", () => {
  assert.deepEqual(serve({ ...order, lotSize: 0.01, volume: 5 }), []);
  assert.equal(demoEaPayload("PLACE_MARKET_ORDER", null), null);
  assert.equal(serve({ ...order, lotSize: 0.01 }).length, 1, "control");
});

test("close, modify, pending and cancel keep the fields their EA handler reads", () => {
  assert.deepEqual(demoEaPayload("CLOSE_POSITION", { symbol: "EURUSD", side: "BUY", volume: 0.02, brokerTicket: "42", ticket: 42 }),
    { symbol: "EURUSD", side: "BUY", lotSize: 0.02, volume: 0.02, lot: 0.02, ticket: "42", positionTicket: "42" });
  assert.deepEqual(demoEaPayload("MODIFY_SLTP", { symbol: "EURUSD", positionTicket: "42", stopLoss: 1.1, takeProfit: 0 }),
    { symbol: "EURUSD", stopLoss: 1.1, sl: 1.1, takeProfit: 0, tp: 0, ticket: "42", positionTicket: "42" });
  assert.deepEqual(demoEaPayload("PLACE_PENDING_ORDER", { symbol: "EURUSD", side: "BUY", lotSize: 0.02, orderType: "BUY_STOP_LIMIT", price: 1.105, entry: 1.105, stopLimitPrice: 1.103, expirationEpoch: 1_800_000_000 }),
    { symbol: "EURUSD", side: "BUY", lotSize: 0.02, volume: 0.02, lot: 0.02, entry: 1.105, price: 1.105, orderType: "BUY_STOP_LIMIT", stopLimitPrice: 1.103, expirationEpoch: 1_800_000_000 });
  assert.deepEqual(demoEaPayload("CANCEL_PENDING_ORDER", { symbol: "EURUSD", ticket: 5001, orderTicket: "5001", placeCommandId: "dmcmd_0" }),
    { symbol: "EURUSD", orderTicket: "5001", ticket: "5001" });
});

test("a placed order past its own expiration is no longer pending exposure", () => {
  const at = now.getTime();
  assert.equal(demoPendingExpired({ expirationEpoch: at / 1000 - 1 }, at), true);
  assert.equal(demoPendingExpired({ expirationEpoch: at / 1000 + 1 }, at), false);
  assert.equal(demoPendingExpired({}, at), false, "good-till-cancelled stays counted");
  assert.equal(demoPendingExpired(null, at), false);
  const enforce = readFileSync(new URL("../../riskGovernor/enforce.ts", import.meta.url), "utf8");
  assert.match(enforce, /c\.status === "PLACED_DEMO" && \(demoPendingExpired\(p, now\.getTime\(\)\)/);
});

test("the draft path canonicalises before any check, and the live poll writes the payload last", () => {
  const queue = readFileSync(new URL("../demoCommandQueue.ts", import.meta.url), "utf8");
  const canonical = queue.indexOf("canonicaliseDemoPayload(args.commandType, args.payload)");
  assert.ok(canonical > 0 && canonical < queue.indexOf('args.commandType === "PLACE_PENDING_ORDER"'));
  const live = readFileSync(new URL("../../../routes/mt5Live.ts", import.meta.url), "utf8");
  assert.ok(live.indexOf("secondsUntilExpiry,\n") < live.indexOf("payload: c.payload"));
});
