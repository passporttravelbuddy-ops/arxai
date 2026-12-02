// Integration test runner access (roadmap 2026-12-02, write/read route audit).
//
// The defect this locks: POST /integration-tests/run required admin:health_check,
// but POST /integration-tests/demo ran the same runner for any signed-in user
// (writing run rows, returning unscrubbed results), and GET /integration-tests/runs
// and /runs/:id/results showed every security-control result to anyone. The
// whole runner now needs admin:health_check; the static group list stays open.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { createFakeDb, withRouter } from "./_fakeRouteDb.js";

const database = await import("@workspace/db");
const { db } = createFakeDb({ integration_test_runs: [{ testRunId: "r1" }], integration_test_results: [{ testRunId: "r1", name: "x" }] });
mock.module("@workspace/db", { namedExports: { ...database, db } });

let runs = 0;
const runner = await import("../../lib/readiness/runner.js");
mock.module(new URL("../../lib/readiness/runner.ts", import.meta.url).href, {
  namedExports: { ...runner, runTestGroups: async () => { runs++; return { runId: "r2", counts: { pass: 1 }, results: [{ name: "a" }] }; } },
});
const denied: string[] = [];
const permissions = await import("../../lib/security/permissions.js");
const events = await import("../../lib/security/events.js");
mock.module(new URL("../../lib/security/permissions.ts", import.meta.url).href, {
  namedExports: { ...permissions, checkPermission: async (role: string) => ({ allowed: role === "ADMIN" || role === "OWNER" }) },
});
mock.module(new URL("../../lib/security/events.ts", import.meta.url).href, {
  namedExports: { ...events, recordSecurityEvent: async (e: { route: string }) => { denied.push(e.route); } },
});

const { default: router } = await import("../integrationTests.js");

const calls: Array<[string, string]> = [
  ["POST", "/integration-tests/run"],
  ["POST", "/integration-tests/demo"],
  ["GET", "/integration-tests/runs"],
  ["GET", "/integration-tests/runs/r1"],
  ["GET", "/integration-tests/runs/r1/results"],
];

test("a trader is refused on every runner path, and the runner never runs", async () => {
  runs = 0; denied.length = 0;
  await withRouter(router, { id: 701, role: "USER" }, async (base) => {
    for (const [method, path] of calls) {
      const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
      assert.equal(r.status, 403, `${method} ${path}`);
    }
  });
  assert.equal(runs, 0);
  assert.equal(denied.length, calls.length, "each refusal is recorded as a security event");
});

test("an admin can run and read the suite", async () => {
  runs = 0;
  await withRouter(router, { id: 1, role: "ADMIN" }, async (base) => {
    for (const [method, path] of calls) {
      const r = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
      assert.equal(r.status, 200, `${method} ${path}`);
    }
  });
  assert.equal(runs, 2, "run and demo each ran the suite once");
});

test("the static group list stays open to every signed-in user", async () => {
  await withRouter(router, { id: 701, role: "USER" }, async (base) => {
    const r = await fetch(`${base}/integration-tests/groups`);
    assert.equal(r.status, 200);
  });
});
