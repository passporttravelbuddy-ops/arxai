// Write routes that touched state shared by every user (roadmap 2026-12-02, B1).
//   - Data import: one ownerless store of uploaded candles. Admin only.
//   - Execution intel: one server-wide report history that feeds the broker
//     scorecard and learning report. Adding to it or reading reports built from
//     it is admin only; the pure pre-trade estimate stays open.
//   - Feature announcements: acknowledgements were keyed by a client-chosen
//     "x-user-key" header (default "default"), so all users shared one set.
//     They are keyed by the signed-in user now; the header is ignored.
//
// Real routers run. The announcement store is stubbed to record the key.
//
// Run: DATABASE_URL=postgres://nobody@127.0.0.1:1/none node --import tsx --experimental-test-module-mocks \
//        --test --test-force-exit src/routes/__qa__/sharedWriteRouteScope.test.ts

import { mock, test } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Router } from "express";

const keys: string[] = [];
mock.module("../../lib/featureAnnouncements/store.js", {
  namedExports: {
    listAnnouncements: async (k: string) => { keys.push(k); return []; },
    acknowledgeAnnouncement: async (_f: string, _v: number, k: string) => { keys.push(k); },
    dismissAnnouncement: async (_f: string, _v: number, k: string) => { keys.push(k); },
    remindLater: async (_f: string, _v: number, _h: number, k: string) => { keys.push(k); return new Date(); },
    resetAcknowledgements: async (k: string) => { keys.push(k); return 0; },
  },
});

const { default: express } = await import("express");
const { default: dataImport } = await import("../dataImport.js");
const { default: execIntel } = await import("../executionIntelligence.js");
const { default: announcements } = await import("../featureAnnouncements.js");

async function call(router: Router, user: { id: number; role: string } | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { if (user) (req as unknown as { authUser: unknown }).authUser = user; next(); });
  app.use("/api", router);
  const server: Server = await new Promise((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  try {
    const port = (server.address() as AddressInfo).port;
    const res = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json().catch(() => null) as Record<string, unknown> | null };
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

const TRADER = { id: 31, role: "USER" };

test("a trader cannot list, read or add to the shared data-import store", async () => {
  for (const [method, path, body] of [
    ["GET", "/data-import/imports"], ["GET", "/data-import/imports/abc"], ["GET", "/data-import/dd-fallback"],
    ["POST", "/data-import/candles", { symbol: "V75", timeframe: "M5", candles: [] }], ["POST", "/data-import/demo", {}],
  ] as const) {
    const r = await call(dataImport, TRADER, method, path, body);
    assert.equal(r.status, 403, `${method} ${path}`);
  }
});

test("a trader cannot add to or read the server-wide execution history; the pure estimate stays open", async () => {
  for (const path of ["/execution-intel/post-trade-report", "/execution-intel/broker-scorecard", "/execution-intel/learning-report", "/execution-intel/select-tactic", "/execution-intel/_test/reset-history"]) {
    const r = await call(execIntel, TRADER, "POST", path, {});
    assert.equal(r.status, 403, path);
  }
  const estimate = await call(execIntel, TRADER, "POST", "/execution-intel/pre-trade-estimate", {});
  assert.notEqual(estimate.status, 403, "pre-trade estimate is a pure calculator");
});

test("announcement acknowledgements are keyed by the signed-in user, never the client header", async () => {
  keys.length = 0;
  await call(announcements, TRADER, "GET", "/feature-announcements", undefined, { "x-user-key": "default" });
  await call(announcements, TRADER, "POST", "/feature-announcements/reset", {}, { "x-user-key": "someone-else" });
  assert.deepEqual(keys, ["user:31", "user:31"]);
  const anon = await call(announcements, null, "POST", "/feature-announcements/reset", {});
  assert.equal(anon.status, 401);
  assert.equal(keys.length, 2, "no reset for a signed-out caller");
});
