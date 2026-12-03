// An operation on an existing order / position goes to its own account only.
// Run: pnpm --filter @workspace/api-server run test:mt5-order-controls-20261104
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { connectionsForOpsTarget } from "../opsTargetAccount.js";

const A = { id: 1, accountNumber: "1001", brokerName: "Broker A" };
const B = { id: 2, accountNumber: "2002", brokerName: "Broker B" };
const target = { bridgeConnectionId: 1, accountLogin: "1001", brokerServer: "Broker A" };
const ids = (r: ReturnType<typeof connectionsForOpsTarget>) => (r.ok ? r.pool.map((c) => c.id) : "BLOCKED");

test("two live terminals: only the target's account is eligible, whatever the order", () => {
  assert.deepEqual(ids(connectionsForOpsTarget([A, B], target)), [1]);
  assert.deepEqual(ids(connectionsForOpsTarget([B, A], target)), [1]);
});
test("a re-paired terminal (new connection id, same account) stays eligible", () => {
  assert.deepEqual(ids(connectionsForOpsTarget([{ ...A, id: 9 }, B], target)), [9]);
});
test("the same connection switched to another account is refused, as is only another account connected", () => {
  assert.equal(ids(connectionsForOpsTarget([{ ...A, accountNumber: "3003" }], target)), "BLOCKED");
  assert.equal(ids(connectionsForOpsTarget([B], target)), "BLOCKED");
  assert.equal(ids(connectionsForOpsTarget([{ ...A, brokerName: "Broker B" }], target)), "BLOCKED", "same login number at another broker");
});
test("an account that is not stated falls back to the connection id", () => {
  assert.deepEqual(ids(connectionsForOpsTarget([{ ...A, accountNumber: null }, B], target)), [1]);
  assert.deepEqual(ids(connectionsForOpsTarget([A, B], { ...target, accountLogin: null })), [1]);
  assert.equal(ids(connectionsForOpsTarget([{ ...B, accountNumber: null }], target)), "BLOCKED");
});
test("an unknown target and an empty pool change nothing", () => {
  assert.deepEqual(ids(connectionsForOpsTarget([A, B], null)), [1, 2]);
  assert.deepEqual(ids(connectionsForOpsTarget([A, B], { bridgeConnectionId: null, accountLogin: null, brokerServer: null })), [1, 2]);
  assert.deepEqual(ids(connectionsForOpsTarget([], target)), []);
});
test("dispatch picks its bridge from the target-account pool and refuses before any send", () => {
  const src = readFileSync(new URL("../liveCommandPipeline.ts", import.meta.url), "utf8");
  const at = src.search(/connectionsForOpsTarget\(\s*rawBridgePool/);
  assert.ok(at > 0);
  const tail = src.slice(at, src.indexOf("LIVE PARTIAL CLOSE PRE-GATE"));
  assert.match(tail, /if \(!targetPool\.ok\)[\s\S]*OPS_TARGET_ACCOUNT_NOT_CONNECTED[\s\S]*const bridgePool = targetPool\.pool/);
  assert.match(tail, /const nonRevoked = bridgePool\.filter/);
  assert.ok(at < src.lastIndexOf("claimLiveCommandForDispatch("), "before the dispatch claim");
});
