// POST /risk-locks/:id/release (roadmap 2026-12-02, B1).
//
// The defect this locks: the route had no user check. Any signed-in user could
// release any user's risk lock by id (ids are sequential), and the release was
// recorded under a "releasedBy" the body supplied. GET and POST /risk-locks were
// already owner-scoped; release now follows the same rule:
//   - your own lock: released;
//   - another user's lock: 404, as if it did not exist;
//   - a lock with no owner (applies to every user): admin only.
//
// The database handle is an in-memory stub that evaluates `id = $n`. The real
// router runs. No network.
//
// Run: node --import tsx --experimental-test-module-mocks --test --test-force-exit \
//        src/routes/__qa__/riskLockReleaseOwnership.test.ts

import { mock, test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const database = await import("@workspace/db");
const dialect = new PgDialect();
type Lock = { id: number; userId: number | null; isActive: boolean; overrideAllowed: boolean; lockType: string; reason: string;
  startTime: Date; endTime: Date | null; relatedTradeId: number | null; releasedAt: Date | null; releasedBy: string | null; createdAt: Date };
let locks: Lock[] = [];
const vault: Record<string, unknown>[] = [];

function idOf(where: SQL): number {
  const q = dialect.sqlToQuery(where);
  const m = /"id" = \$(\d+)/.exec(q.sql);
  if (!m) throw new Error(`unexpected predicate: ${q.sql}`);
  return Number(q.params[Number(m[1]) - 1]);
}
const fakeDb = {
  select: () => {
    let id = -1;
    const q: Record<string, unknown> = {};
    q.from = () => q;
    q.where = (w: SQL) => { id = idOf(w); return q; };
    q.limit = () => Promise.resolve(locks.filter((l) => l.id === id));
    return q;
  },
  update: () => ({
    set: (patch: Partial<Lock>) => ({
      where: (w: SQL) => ({
        returning: async () => {
          const l = locks.find((x) => x.id === idOf(w))!;
          Object.assign(l, patch);
          return [l];
        },
      }),
    }),
  }),
  insert: () => ({ values: (v: Record<string, unknown>) => { vault.push(v); return Promise.resolve(); } }),
};
mock.module("@workspace/db", { namedExports: { ...database, db: fakeDb } });

const { default: express } = await import("express");
const { default: router } = await import("../permission.js");

async function release(user: { id: number; role: string }, id: number) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { authUser: unknown }).authUser = user; next(); });
  app.use(router);
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/risk-locks/${id}/release`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ acknowledgement: "I understand", releasedBy: "someone-else" }),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const A = { id: 701, role: "USER" };
const B = { id: 702, role: "USER" };
const ADMIN = { id: 1, role: "ADMIN" };
const lock = (id: number, userId: number | null): Lock => ({
  id, userId, isActive: true, overrideAllowed: true, lockType: "DAILY_LOSS", reason: "limit hit",
  startTime: new Date("2026-12-02T08:00:00Z"), endTime: null, relatedTradeId: null, releasedAt: null, releasedBy: null,
  createdAt: new Date("2026-12-02T08:00:00Z"),
});

beforeEach(() => { locks = [lock(10, A.id), lock(11, null)]; vault.length = 0; });

test("another user's lock cannot be released and reads as not found", async () => {
  const r = await release(B, 10);
  assert.equal(r.status, 404);
  assert.equal(locks[0]!.isActive, true, "A's lock is still active");
  assert.equal(vault.length, 0, "no release recorded");
});

test("the owner can release their own lock, and the vault records who did", async () => {
  const r = await release(A, 10);
  assert.equal(r.status, 200);
  assert.equal(r.json.isActive, false);
  assert.equal(locks[0]!.isActive, false);
  assert.equal((vault[0]!.payload as { releasedByUserId: number }).releasedByUserId, A.id);
});

test("a lock with no owner applies to everyone: a trader cannot release it, an admin can", async () => {
  const denied = await release(A, 11);
  assert.equal(denied.status, 403);
  assert.equal(denied.json.requiredRole, "ADMIN");
  assert.equal(locks[1]!.isActive, true);
  const ok = await release(ADMIN, 11);
  assert.equal(ok.status, 200);
  assert.equal(locks[1]!.isActive, false);
});

test("a signed-out caller is refused before any lock is read", async () => {
  const app = express();
  app.use(express.json());
  app.use(router);
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/risk-locks/10/release`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ acknowledgement: "x" }),
    });
    assert.equal(res.status, 401);
    assert.equal(locks[0]!.isActive, true);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
