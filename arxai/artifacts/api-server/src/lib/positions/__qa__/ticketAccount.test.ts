import { test } from "node:test";
import assert from "node:assert/strict";
import {
  chooseSnapshotRow, chooseTicketRow, commandActsOnPosition, sameBrokerAccountRef, targetPositionFrom, type BrokerAccountRef,
} from "../ticketAccount.js";

const ref = (bridgeConnectionId: number | null, accountLogin: string | null = null, brokerServer: string | null = null): BrokerAccountRef =>
  ({ bridgeConnectionId, accountLogin, brokerServer });
const row = (id: number, a: BrokerAccountRef, over: Partial<{ closedAt: Date | null; symbol: string; side: string; entryPrice: number }> = {}) =>
  ({ id, closedAt: null, symbol: "EURUSD", side: "BUY", entryPrice: 1.1, ...a, ...over });

test("the login decides; the bridge decides only when a login is unknown", () => {
  assert.equal(sameBrokerAccountRef(ref(1, "100"), ref(2, "100")), true, "a re-paired terminal");
  assert.equal(sameBrokerAccountRef(ref(1, "100", "A"), ref(2, "100", "B")), false, "two brokers can use one login number");
  assert.equal(sameBrokerAccountRef(ref(1, "100", "A"), ref(1, "100", "B")), true, "a renamed broker on one terminal");
  assert.equal(sameBrokerAccountRef(ref(1, "100"), ref(1, "200")), false, "one terminal moved to another account");
  assert.equal(sameBrokerAccountRef(ref(1), ref(1, "200")), true);
  assert.equal(sameBrokerAccountRef(ref(1), ref(2)), null, "a missing login is not proof of another account");
  assert.equal(sameBrokerAccountRef(ref(null), ref(2)), null, "unknown is not a match and not a mismatch");
});

test("a ticket on two accounts is ambiguous without one, and exact with one", () => {
  const rows = [row(1, ref(1, "100")), row(2, ref(2, "200"))];
  assert.deepEqual(chooseTicketRow(rows), { ok: false, reason: "AMBIGUOUS_BROKER_TICKET" });
  const r = chooseTicketRow(rows, ref(2, "200"));
  assert.equal(r.ok && r.row?.id, 2);
  const none = chooseTicketRow(rows, ref(3, "300"));
  assert.equal(none.ok && none.row, null, "a third account holds neither");
});

test("the open row is the position; a closed one with the same ticket is not", () => {
  const r = chooseTicketRow([row(1, ref(1, "100"), { closedAt: new Date() }), row(2, ref(2, "200"))]);
  assert.equal(r.ok && r.row?.id, 2);
  const single = chooseTicketRow([row(1, ref(1, "100"), { closedAt: new Date() })]);
  assert.equal(single.ok && single.row?.id, 1, "a single closed row is still readable");
});

test("a command acts on the row it was signed for, else its account, else only a unique ticket", () => {
  const p = row(7, ref(1, "100"));
  const payload = (positionRowId: number) => ({ targetPositionV1: { positionRowId, bridgeConnectionId: 1 } });
  assert.equal(commandActsOnPosition({ ...ref(1, "100"), payload: payload(8) }, p, true), false);
  assert.equal(commandActsOnPosition({ ...ref(2, "200"), payload: payload(7) }, p, false), true);
  assert.equal(commandActsOnPosition({ ...ref(2, "200"), payload: {} }, p, true), false, "a close on another account never closes this row");
  assert.equal(commandActsOnPosition({ ...ref(null), payload: {} }, p, true), true);
  assert.equal(commandActsOnPosition({ ...ref(null), payload: {} }, p, false), false);
});

test("a snapshot updates its own account's row and never another account's", () => {
  const seen = { symbol: "EURUSD", side: "BUY", entryPrice: 1.1 };
  assert.equal(chooseSnapshotRow([row(1, ref(1, "100"))], ref(2, "200"), seen), null, "same ticket and price, different account: a new row");
  assert.equal(chooseSnapshotRow([row(1, ref(1, "100"))], ref(9, "100"), seen)?.id, 1, "re-paired: the same row, not a duplicate");
  assert.equal(chooseSnapshotRow([row(1, ref(1, null))], ref(2, "200"), seen)?.id, 1, "an old row with no login is adopted when it is the same position");
  assert.equal(chooseSnapshotRow([row(1, ref(1, null), { entryPrice: 1.2 })], ref(2, "200"), seen), null);
  assert.equal(chooseSnapshotRow([row(1, ref(1, "100")), row(2, ref(2, "200"))], ref(2, "200"), seen)?.id, 2);
});

test("a malformed signed target is not a target", () => {
  assert.equal(targetPositionFrom(null), null);
  assert.equal(targetPositionFrom({ targetPositionV1: { positionRowId: "7" } }), null);
  assert.equal(targetPositionFrom({ targetPositionV1: { positionRowId: 7 } })?.positionRowId, 7);
});
