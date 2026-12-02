import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { read, rel, reportResult, ROOT, type CheckResult } from "./_lib.js";
import { GUARD, localGuardHelperNames, localGuardHelpers, routerLevelGuards, stripComments } from "./check-unscoped-write-routes.js";

// Unscoped per-user read tripwire (roadmap 2026-12-02, read-side twin of B1).
//
// The global gate only rejects anonymous callers, so a GET handler with no user
// or role check answers EVERY signed-in user. That is fine for market data and
// wrong for rows that belong to one user. This check flags a GET handler with
// no guard (route middleware, router-level `router.use(<path(s)>, guard)`, or a
// user/role read in the handler or a same-file helper) whose body queries a
// table that has an owner column (userId / ownerUserId / ownerId / investorId /
// traderId). Each finding must get a guard or a reviewed allowlist entry.
//
// Static scan, with known limits: it cannot see a query made inside a helper
// in another file, and a table with no owner column (vault_events behind
// GET /risk-events) is invisible to it. It proves a guard is referenced, not
// that the guard scopes rows correctly.

const ROUTES = join(ROOT, "artifacts/api-server/src/routes");
const SCHEMA = join(ROOT, "lib/db/src/schema");
const ALLOWLIST = join(ROOT, "scripts/src/ci/unscoped-read-routes.allowlist.json");
const OWNER_COLUMN = /\b(userId|ownerUserId|ownerId|investorId|traderId)\s*:/;

/** Exported drizzle table constants whose definition has an owner column. */
export function ownedTables(schemaSources: string[]): Set<string> {
  const out = new Set<string>();
  for (const src of schemaSources) {
    const defs = [...src.matchAll(/export const (\w+)\s*=\s*pgTable\(/g)];
    defs.forEach((m, i) => {
      const body = src.slice(m.index!, i + 1 < defs.length ? defs[i + 1]!.index! : src.length);
      if (OWNER_COLUMN.test(body)) out.add(m[1]!);
    });
  }
  return out;
}

/** Unguarded GET handlers in one route file that query an owned table. */
export function unscopedReadsIn(fileName: string, source: string, tables: Set<string>): string[] {
  const code = stripComments(source);
  const names = localGuardHelperNames(code);
  const helpers = localGuardHelpers(code);
  const prefixGuards = routerLevelGuards(code, names);
  const fileWide = /router\.use\(\s*(require\w+|bridgeAuth\w*)\s*\)/.test(code);
  const handlers = [...code.matchAll(/router\.(\w+)\(\s*["'`]([^"'`]+)["'`]/g)];
  const found: string[] = [];
  handlers.forEach((m, i) => {
    const [, method, path] = m;
    if (method !== "get" || path!.startsWith("/admin")) return;
    if (fileWide || prefixGuards.some((p) => path === p || path!.startsWith(`${p}/`))) return;
    const end = i + 1 < handlers.length ? handlers[i + 1]!.index! : code.length;
    const segment = code.slice(m.index!, end);
    if (GUARD.test(segment) || (helpers && helpers.test(segment))) return;
    const hit = [...segment.matchAll(/\.from\(\s*(\w+)\s*\)/g)].map((x) => x[1]!).filter((t) => tables.has(t));
    if (hit.length) found.push(`${fileName} GET ${path}`);
  });
  return found;
}

export function findUnscopedReadRoutes(): string[] {
  const schema = readdirSync(SCHEMA).filter((f) => f.endsWith(".ts")).map((f) => read(join(SCHEMA, f)));
  const tables = ownedTables(schema);
  return readdirSync(ROUTES).sort()
    .filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))
    .flatMap((n) => unscopedReadsIn(n, read(join(ROUTES, n)), tables));
}

export function checkUnscopedReadRoutes(): CheckResult {
  const violations: string[] = [];
  const allow = JSON.parse(readFileSync(ALLOWLIST, "utf8")) as { routes: Record<string, string> };
  for (const [route, reason] of Object.entries(allow.routes)) {
    if (!reason || reason.trim().length < 10) violations.push(`${rel(ALLOWLIST)} → "${route}" has no reviewed reason`);
  }
  const found = findUnscopedReadRoutes();
  for (const route of found) {
    if (!(route in allow.routes)) {
      violations.push(`${route} → reads a per-user table with no user or role check; add a guard, or review it and add it with a reason to ${rel(ALLOWLIST)}`);
    }
  }
  const foundSet = new Set(found);
  for (const route of Object.keys(allow.routes)) {
    if (!foundSet.has(route)) violations.push(`${rel(ALLOWLIST)} → stale entry "${route}" (now guarded or removed); delete it`);
  }
  return {
    name: "unscoped-read-routes",
    ok: violations.length === 0,
    violations,
    notes: [`${found.length} reviewed unguarded reads of tables with an owner column`],
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--list")) {
    for (const r of findUnscopedReadRoutes()) console.log(r); // eslint-disable-line no-console
  } else {
    const r = checkUnscopedReadRoutes();
    reportResult(r);
    process.exit(r.ok ? 0 : 1);
  }
}
