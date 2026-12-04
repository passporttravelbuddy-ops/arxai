// Edge discovery: STRONG_EDGE must be clear of luck (roadmap 2026-12-02, A2).
//
// The AI mentor's daily plan says "trade only your strongest known edge", and
// STRONG_EDGE needed only 30 trades with a profit factor of 1.6. One large win
// among many small losses passes that. STRONG_EDGE now also needs the average
// decisive trade to sit at least 2 standard errors above zero; otherwise the
// slice is DEVELOPING_EDGE with a NOT_CLEAR_OF_LUCK warning.
//
// Harness from edgeDiscoveryTruth.test.ts (fake db, real router, loopback).
//
// Run: node --import tsx --experimental-test-module-mocks --test --test-force-exit \
//        src/routes/__qa__/edgeStrongNeedsSignificance.test.ts

import { test, mock, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

type Row = Record<string, unknown>;
const store: Record<string, Row[]> = {};
let nextId = 1;
let clock = Date.parse("2026-10-01T00:00:00Z");

function tableNamed(name: string) {
  return { __name: name, id: { name: "id" }, userId: { name: "user_id" },
    createdAt: { name: "created_at" }, confidenceScore: { name: "confidence_score" },
    expectancy: { name: "expectancy" }, edgeReportId: { name: "edge_report_id" } };
}
const tables = {
  edgeDiscoveryReportsTable: tableNamed("reports"),
  edgeWarningsTable: tableNamed("warnings"),
  tradeJournalTable: tableNamed("journal"),
  paperOrdersTable: tableNamed("paper"),
  postTradeDebriefsTable: tableNamed("debriefs"),
  vaultEventsTable: tableNamed("vault"),
};

// Chainable, awaitable select that ignores filters/order (the fake returns the
// table's rows in insertion order — the route must not rely on SQL ordering
// for correctness of what it presents).
function selectChain(rowsOf: () => Row[]): unknown {
  let rows: () => Row[] = rowsOf;
  const handler: ProxyHandler<() => void> = {
    get(_t, prop) {
      if (prop === "then") return (a: (v: unknown) => unknown, b: (e: unknown) => unknown) =>
        Promise.resolve(rows()).then(a, b);
      if (prop === "from") return (t: { __name: string }) => { rows = () => [...(store[t.__name] ?? [])]; return proxy; };
      return () => proxy;
    },
  };
  const proxy: unknown = new Proxy(() => undefined, handler);
  return proxy;
}
const fakeDb = {
  select: () => selectChain(() => []),
  insert: (t: { __name: string }) => ({
    values: (v: Row) => {
      clock += 1000;
      const row: Row = { id: nextId++, createdAt: new Date(clock), ...v };
      (store[t.__name] ??= []).push(row);
      const p = Promise.resolve([row]);
      return Object.assign(p, { returning: async () => [row], catch: p.catch.bind(p) });
    },
  }),
};

mock.module("@workspace/db", { namedExports: { db: fakeDb, ...tables } });
mock.module("../../lib/auth/middleware.js", {
  namedExports: {
    requireUser: (req: { authUser?: unknown }, _res: unknown, next: () => void) => {
      req.authUser = { id: 7 }; next();
    },
  },
});

const { default: router } = await import("../edgeDiscovery.js");

let server: Server;
let base: string;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { log: unknown }).log = { error: () => undefined }; next(); });
  app.use(router);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { for (const k of Object.keys(store)) delete store[k]; });

function journal(symbol: string, pnls: number[]): void {
  store["journal"] = [
    ...(store["journal"] ?? []),
    ...pnls.map((pnl) => ({ id: nextId++, userId: 7, symbol, strategy: null, direction: "BUY", emotionTag: null, pnl })),
  ];
}
async function call(method: "GET" | "POST", path: string, body?: unknown): Promise<Row> {
  const r = await fetch(`${base}${path}`, {
    method, headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(r.status, 200, `${method} ${path} → ${r.status}`);
  return (await r.json()) as Row;
}
type Report = { id: number; edgeName: string; status: string; profitFactor: number;
  confidenceScore: number; aiSummary: string; sampleSize: number; createdAt: string };

const repeat = (n: number, v: number) => Array.from({ length: n }, () => v);

test("a steady edge (24 wins of 20, 16 losses of 10) is STRONG_EDGE and says how clear of zero it is", async () => {
  journal("EURUSD", [...repeat(24, 20), ...repeat(16, -10)]);
  const out = await call("POST", "/edge/reports", { groupBy: "symbol" });
  const [rep] = out["reports"] as Report[];
  assert.equal(rep!.status, "STRONG_EDGE");
  assert.match(rep!.aiSummary, /average trade 3\.\d standard errors above zero/);
  assert.ok(!(store["warnings"] ?? []).some((w) => w["warningType"] === "NOT_CLEAR_OF_LUCK"));
});

test("one big win among small losses (PF 1.97, 30 trades) is not STRONG_EDGE", async () => {
  journal("EURUSD", [...repeat(11, 5), 300, ...repeat(18, -10)]);
  const out = await call("POST", "/edge/reports", { groupBy: "symbol" });
  const [rep] = out["reports"] as Report[];
  assert.equal(rep!.status, "DEVELOPING_EDGE");
  const warn = (store["warnings"] ?? []).find((w) => w["warningType"] === "NOT_CLEAR_OF_LUCK");
  assert.ok(warn, "a NOT_CLEAR_OF_LUCK warning is stored");
  assert.match(String(warn!["message"]), /Profit factor 1\.97 over 30 trades, but the average trade is only 0\.\d standard errors above zero \(STRONG_EDGE needs 2\)/);
});

test("a negative or thin slice is unchanged by the new test", async () => {
  journal("EURUSD", [...repeat(10, 5), ...repeat(20, -10)]);
  journal("GBPUSD", [...repeat(8, 20), ...repeat(7, -10)]);
  const out = await call("POST", "/edge/reports", { groupBy: "symbol" });
  const by = Object.fromEntries((out["reports"] as Report[]).map((r) => [r.edgeName, r.status]));
  assert.equal(by["symbol=EURUSD"], "NO_EDGE");
  assert.equal(by["symbol=GBPUSD"], "DEVELOPING_EDGE");
});

test("a STRONG_EDGE row stored before the luck test reads as DEVELOPING_EDGE and says why", async () => {
  const { presentReport, UNTESTED_STRONG_NOTE } = await import("../edgeDiscovery.js");
  const old = {
    id: 1, userId: 7, edgeName: "symbol=GBPUSD", symbol: "GBPUSD", sessionName: null, marketCondition: null,
    timeframe: null, strategyId: null, sampleSize: 40, winRate: 0.6, averageRr: 0, expectancy: 4, profitFactor: 2,
    disciplineScoreAvg: 0, executionScoreAvg: 0, emotionalScoreAvg: 0, confidenceScore: 90, status: "STRONG_EDGE",
    aiSummary: "GBPUSD: a measurable historical edge (PF 2.00, win rate 60%, 40 trades). Past results do not guarantee future results.",
    createdAt: new Date("2026-09-01T00:00:00Z"),
  };
  const shown = presentReport(old as never);
  assert.equal(shown.status, "DEVELOPING_EDGE");
  assert.ok(shown.aiSummary.endsWith(UNTESTED_STRONG_NOTE));
  const tested = { ...old, aiSummary: "GBPUSD: a measurable historical edge (PF 2.00, win rate 60%, 40 trades, average trade 3.1 standard errors above zero)." };
  assert.equal(presentReport(tested as never).status, "STRONG_EDGE", "a tested row is unchanged");
});
