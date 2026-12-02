// GET /risk-events (roadmap 2026-12-02, follow-up to B1).
//
// The defect this locks: /risk-events returned every user's risk events to any
// signed-in user. They are rows of vault_events, which has no owner column, and
// the full vault is operator-only (/system/vault, PR #102) because payloads
// carry other traders' ids, symbols and decisions. Lock summaries also carry the
// trader's own free-text reason. Now:
//   - an operator sees every risk event (scope all_users);
//   - a trader sees platform safety events and lock events for their own or
//     platform-wide locks; trade-gate decisions stay operator-only.
//
// The database handle is an in-memory stub that evaluates the `kind in (...)`
// and `id in (...)` predicates the route sends. The real router runs.

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL, type Table } from "drizzle-orm";

const database = await import("@workspace/db");
const dialect = new PgDialect();

const vault = [
  { id: 1, kind: "RISK_LOCK_CREATED", severity: "INFO", summary: "Risk lock created: USER_MANUAL — A needs a break", payload: { lockId: 10 } },
  { id: 2, kind: "RISK_LOCK_CREATED", severity: "WARN", summary: "Risk lock created: DAILY_LOSS — B lost too much", payload: { lockId: 20 } },
  { id: 3, kind: "RISK_LOCK_CREATED", severity: "WARN", summary: "Risk lock created: NEWS — platform", payload: { lockId: 30 } },
  { id: 4, kind: "TRADE_GATE", severity: "WARN", summary: "HARD_BLOCK BUY EURUSD 2.5 (B's strategy)", payload: { symbol: "EURUSD", lot: 2.5 } },
  { id: 5, kind: "KILL_SWITCH", severity: "CRITICAL", summary: "Kill switch engaged", payload: {} },
  { id: 6, kind: "RISK_LOCK_RELEASED", severity: "INFO", summary: "Risk lock released: DAILY_LOSS — B ack", payload: { lockId: 20 } },
  { id: 7, kind: "RISK_LOCK_CREATED", severity: "INFO", summary: "Risk lock created: orphan", payload: { lockId: 99 } },
  { id: 8, kind: "STATEMENT_SENT", severity: "INFO", summary: "not a risk kind", payload: {} },
].map((r) => ({ source: "USER", reasons: [], blockers: [], operationalMode: null, globalState: null, generatedAtIso: "2026-12-02T08:00:00Z", createdAt: new Date("2026-12-02T08:00:00Z"), ...r }));
const locks = [{ id: 10, userId: 701 }, { id: 20, userId: 702 }, { id: 30, userId: null }];

function inParams(where: SQL, column: string): unknown[] {
  const q = dialect.sqlToQuery(where);
  const m = new RegExp(`"${column}" in \\(([^)]*)\\)`).exec(q.sql);
  if (!m) throw new Error(`unexpected predicate: ${q.sql}`);
  return m[1]!.split(",").map((p) => q.params[Number(p.trim().slice(1)) - 1]);
}
const queries: string[] = [];
const fakeDb = {
  select: () => {
    let table = "";
    let rows: unknown[] = [];
    const q: Record<string, unknown> = {};
    q.from = (t: Table) => { table = getTableName(t); queries.push(table); return q; };
    q.where = (w: SQL) => {
      rows = table === "vault_events"
        ? vault.filter((r) => inParams(w, "kind").includes(r.kind))
        : locks.filter((l) => inParams(w, "id").includes(l.id));
      return q;
    };
    q.orderBy = () => q;
    q.limit = () => Promise.resolve(rows);
    q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(rows).then(ok, bad);
    return q;
  },
};
mock.module("@workspace/db", { namedExports: { ...database, db: fakeDb } });

const { default: express } = await import("express");
const { default: router, TRADER_RISK_EVENTS_NOTE } = await import("../permission.js");

async function get(user: { id: number; role: string } | null) {
  const app = express();
  app.use((req, _res, next) => {
    if (user) (req as unknown as { authUser: unknown }).authUser = user;
    (req as unknown as { log: unknown }).log = { info() {}, warn() {}, error() {} };
    next();
  });
  app.use(router);
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/risk-events?limit=50`);
    return { status: res.status, json: (await res.json()) as { events?: Array<{ id: number }>; scope?: string; scopeNote?: string } };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}
const ids = (j: { events?: Array<{ id: number }> }) => (j.events ?? []).map((e) => e.id).sort((a, b) => a - b);

test("a trader sees their own lock, platform-wide locks and platform safety events — not another trader's lock or trade gates", async () => {
  const r = await get({ id: 701, role: "USER" });
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r.json), [1, 3, 5]);
  assert.equal(r.json.scope, "own_and_platform");
  assert.equal(r.json.scopeNote, TRADER_RISK_EVENTS_NOTE);
});

test("the other trader sees their own lock events instead", async () => {
  const r = await get({ id: 702, role: "USER" });
  assert.deepEqual(ids(r.json), [2, 3, 5, 6]);
});

test("an operator sees every risk event, including trade gates and orphan locks, but no non-risk kinds", async () => {
  const r = await get({ id: 1, role: "ADMIN" });
  assert.equal(r.status, 200);
  assert.deepEqual(ids(r.json), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(r.json.scope, "all_users");
});

test("a signed-out caller is refused before the vault is read", async () => {
  queries.length = 0;
  const r = await get(null);
  assert.equal(r.status, 401);
  assert.deepEqual(queries, []);
});
