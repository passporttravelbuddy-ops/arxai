// Tests for the unscoped write/read route tripwires (roadmap 2026-12-02).
import { test } from "node:test";
import assert from "node:assert/strict";
import { localGuardHelperNames, routerLevelGuards, findUnscopedWriteRoutes, unscopedWritesIn } from "./check-unscoped-write-routes.js";
import { ownedTables, unscopedReadsIn, findUnscopedReadRoutes } from "./check-unscoped-read-routes.js";

test("a helper defined above a guarded handler is not itself a guard", () => {
  // The old helper body ran to the next definition, so `fail` "contained" the
  // requireUser of the handler below it and every route calling fail() passed.
  const code = [
    "function fail(res) { return res.status(500).json({}); }",
    'router.post("/x/guarded", requireUser, async (req, res) => { fail(res); });',
    'router.post("/x/open", async (req, res) => { fail(res); });',
    "const uid = (req) => req.authUser?.id;",
  ].join("\n");
  const names = localGuardHelperNames(code);
  assert.equal(names.has("fail"), false);
  assert.equal(names.has("uid"), true);
});

test("router-level guards: string prefix, string-array constant, and a local guard helper", () => {
  const code = [
    'const OPS = ["/ops/run", "/ops/runs"];',
    "async function requireHealth(req, res, next) { const role = readRoleFromRequest(req); next(); }",
    "router.use(OPS, requireHealth);",
    'router.use("/me", requireUser);',
    'router.use(OTHER, logRequests);',
  ].join("\n");
  assert.deepEqual(routerLevelGuards(code, localGuardHelperNames(code)).sort(), ["/me", "/ops/run", "/ops/runs"]);
  assert.deepEqual(routerLevelGuards(code), ["/me"], "without the helper names only the known guard counts");
});

test("ownedTables keeps tables with an owner column only", () => {
  const schema = [
    'export const a = pgTable("a", { id: serial("id"), userId: integer("user_id") });',
    'export const b = pgTable("b", { id: serial("id"), symbol: text("symbol") });',
    'export const c = pgTable("c", { ownerUserId: integer("owner_user_id") });',
  ].join("\n");
  assert.deepEqual([...ownedTables([schema])].sort(), ["a", "c"]);
});

test("unscopedReadsIn flags an unguarded GET of an owned table, and only that", () => {
  const tables = new Set(["ownedTable"]);
  const code = [
    'router.get("/leak", async (req, res) => { res.json(await db.select().from(ownedTable)); });',
    'router.get("/scoped", async (req, res) => { const id = req.authUser.id; res.json(await db.select().from(ownedTable)); });',
    'router.get("/guarded", requireOperator, async (req, res) => { res.json(await db.select().from(ownedTable)); });',
    'router.get("/market", async (req, res) => { res.json(await db.select().from(candlesTable)); });',
    'router.get("/admin/all", async (req, res) => { res.json(await db.select().from(ownedTable)); });',
  ].join("\n");
  assert.deepEqual(unscopedReadsIn("f.ts", code, tables), ["f.ts GET /leak"]);
});

test("on the real tree: the integration-test runner and paper autopilot are guarded", () => {
  const writes = findUnscopedWriteRoutes();
  assert.ok(!writes.some((r) => r.startsWith("integrationTests.ts")), writes.filter((r) => r.startsWith("integrationTests.ts")).join(", "));
  assert.ok(!writes.some((r) => r.startsWith("paperAutopilot.ts")));
  assert.ok(!findUnscopedReadRoutes().some((r) => r.startsWith("integrationTests.ts") || r.startsWith("paperAutopilot.ts")));
});

test("a guarded GET or a helper defined after an open write does not vouch for it", () => {
  const code = [
    'router.post("/open", async (req, res) => { res.json({}); });',
    'router.get("/mine", requireUser, async (req, res) => { res.json({}); });',
    'router.put("/open2", async (req, res) => { res.json({}); });',
    "const uid = (req) => req.authUser?.id;",
    'router.patch("/ok", requireUser, async (req, res) => { res.json({}); });',
  ].join("\n");
  assert.deepEqual(unscopedWritesIn("f.ts", code), ["f.ts POST /open", "f.ts PUT /open2"]);
});

test("a helper defined after an open read does not vouch for it", () => {
  const code = [
    'router.get("/leak", async (req, res) => { res.json(await db.select().from(ownedTable)); });',
    "const uid = (req) => req.authUser?.id;",
    'router.get("/mine", requireUser, async (req, res) => { res.json({}); });',
  ].join("\n");
  assert.deepEqual(unscopedReadsIn("f.ts", code, new Set(["ownedTable"])), ["f.ts GET /leak"]);
});
