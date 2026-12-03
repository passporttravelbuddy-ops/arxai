// A broker ticket is unique only within one account. Which position a request
// changes must not be decided by the ticket alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseGovernedPosition, type GovernedPosition } from "../governedOps.js";

const pos = (over: Partial<GovernedPosition> = {}): GovernedPosition =>
  ({ venue: "DEMO", ticket: "100", symbol: "EURUSD", side: "BUY", lots: 0.1, ...over });
const live = pos({ venue: "LIVE", lots: 0.5 });
const demo = pos();

test("a ticket on both venues with nothing to decide by is refused, never LIVE first", () => {
  assert.equal(chooseGovernedPosition([live, demo]), null);
  assert.equal(chooseGovernedPosition([live, demo], { symbol: "EURUSD", side: "BUY" }), null);
});

test("the caller's venue decides when both match", () => {
  assert.equal(chooseGovernedPosition([live, demo], { venue: "DEMO" })?.venue, "DEMO");
  assert.equal(chooseGovernedPosition([live, demo], { venue: "LIVE" })?.venue, "LIVE");
});

test("a lone match on the other venue is still returned, so the pipeline can name it and refuse", () => {
  assert.equal(chooseGovernedPosition([demo], { venue: "LIVE" })?.venue, "DEMO");
});

test("a colliding ticket on another instrument or side is never the position on screen", () => {
  assert.equal(chooseGovernedPosition([pos({ venue: "LIVE", symbol: "XAUUSD" }), demo], { symbol: "EURUSD", side: "BUY" })?.venue, "DEMO");
  assert.equal(chooseGovernedPosition([pos({ venue: "LIVE", symbol: "XAUUSD" })], { symbol: "EURUSD", side: "BUY" }), null);
  assert.equal(chooseGovernedPosition([pos({ side: "SELL" })], { symbol: "EURUSD", side: "BUY" }), null);
});

test("a broker's symbol decoration is the same instrument", () => {
  assert.equal(chooseGovernedPosition([demo], { symbol: "EURUSDm", side: "buy" })?.venue, "DEMO");
});

test("no candidate is null", () => assert.equal(chooseGovernedPosition([], { venue: "DEMO" }), null));
