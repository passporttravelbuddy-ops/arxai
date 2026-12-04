import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { read, rel, reportResult, ROOT, type CheckResult } from "./_lib.js";

// Unscoped write-route tripwire (roadmap 2026-12-02, B1).
//
// The global gate only rejects anonymous callers, and the product-role gate
// covers only the /admin namespace. A POST/PUT/PATCH/DELETE handler with no
// user or role check is therefore callable by EVERY signed-in user. That is
// fine for a pure calculator (body in, result out) and wrong for anything that
// writes state other users read: PATCH /strategies changed the strategy table
// every user shares, and feature announcements were keyed by a client header.
//
// Every such handler must either carry a guard (route middleware, a
// router-level `router.use(<path>, require…)`, or a role/user read inside the
// handler) or be listed in unscoped-write-routes.allowlist.json with the
// reviewed reason it is safe. New unguarded handlers and stale allowlist
// entries both fail, so the list stays the reviewed truth.
//
// Static scan: it proves a guard is referenced, not that it is correct.

const ROUTES = join(ROOT, "artifacts/api-server/src/routes");
const ALLOWLIST = join(ROOT, "scripts/src/ci/unscoped-write-routes.allowlist.json");

export const GUARD = /\.authUser\b|\b(requireAdmin|requireOperator|requireOwner|requireUser|requireRole|requireAuth\w*|requireBridge\w*|bridgeAuth\w*|readRoleFromRequest|checkPermission|authUserOf|getUserId|userIdFrom\w*|requireInvestor\w*|denyInvestor\w*|requireSignedIn\w*|requireAdminProductRole|ownerScope\w*|userIdOf\w*|resolveUserId\w*|currentUserId\w*)\b/;
const HANDLER = /router\.(post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g;

export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").split("\n").map((l) => {
    const i = l.indexOf("//");
    return i >= 0 && !/["'`][^"'`]*\/\//.test(l.slice(0, i + 2)) ? l.slice(0, i) : l;
  }).join("\n");
}

/**
 * Path prefixes guarded for the whole router by `router.use("<prefix>", require…)`
 * or `router.use(PATHS, require…)` where PATHS is a string-array constant in
 * the same file.
 */
export function routerLevelGuards(code: string, helperNames: Set<string> = new Set()): string[] {
  const out: string[] = [];
  const isGuard = (args: string) => GUARD.test(args) || [...helperNames].some((n) => new RegExp(`\\b${n}\\b`).test(args));
  for (const m of code.matchAll(/router\.use\(\s*["'`]([^"'`]+)["'`]\s*,([^)]*)\)/g)) {
    if (isGuard(m[2]!)) out.push(m[1]!);
  }
  for (const m of code.matchAll(/router\.use\(\s*([A-Z_][A-Z0-9_]*)\s*,([^)]*)\)/g)) {
    if (!isGuard(m[2]!)) continue;
    const decl = new RegExp(`const\\s+${m[1]}\\s*(?::[^=]+)?=\\s*\\[([^\\]]*)\\]`).exec(code);
    if (decl) for (const p of decl[1]!.matchAll(/["'`]([^"'`]+)["'`]/g)) out.push(p[1]!);
  }
  return out;
}

/**
 * Local helpers that are themselves guards: a function in the same file whose
 * body references a guard (two levels deep), e.g. getTrade(id, req) calling
 * ownerScope(req), or uid(req) reading req.authUser.
 */
export function localGuardHelpers(code: string): RegExp | null {
  const names = localGuardHelperNames(code);
  return names.size ? new RegExp(`\\b(${[...names].join("|")})\\s*\\(`) : null;
}

/** Names of same-file functions whose body references a guard (two levels deep). */
export function localGuardHelperNames(code: string): Set<string> {
  // A helper's body ends at the next definition OR the next top-level router
  // call: otherwise a helper defined above a guarded handler "contains" that
  // handler's guard and every route calling the helper reads as guarded.
  const routerCalls = [...code.matchAll(/\nrouter\.\w+\(/g)].map((m) => m.index!);
  const defs = [...code.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?(?:function\s+(\w+)\s*\(|const\s+(\w+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*(?::[^=]+)?=>)/g)]
    .map((m, i, all) => {
      const nextDef = i + 1 < all.length ? all[i + 1]!.index! : code.length;
      const nextRouter = routerCalls.find((r) => r > m.index!) ?? code.length;
      return { name: (m[1] ?? m[2])!, body: code.slice(m.index!, Math.min(nextDef, nextRouter)) };
    });
  const names = new Set<string>();
  for (let depth = 0; depth < 2; depth++) {
    const local = names.size ? new RegExp(`\\b(${[...names].join("|")})\\s*\\(`) : null;
    for (const d of defs) {
      const body = d.body.replace(HANDLER, "");
      if (!names.has(d.name) && (GUARD.test(body) || (local && local.test(body)))) names.add(d.name);
    }
  }
  return names;
}

/**
 * One handler's own code: up to the next router call of ANY kind or the next
 * top-level definition. Ending a write handler at the next WRITE handler let a
 * guarded GET, or a helper defined in between, vouch for an open route.
 */
export function handlerSegment(code: string, start: number): string {
  const rest = code.slice(start + 1);
  const end = rest.search(/\brouter\.\w+\(|\n(?:export|async|function|const|let|class|interface|type)\b/);
  return end < 0 ? code.slice(start) : code.slice(start, start + 1 + end);
}

/** Unguarded write handlers in one route file. */
export function unscopedWritesIn(name: string, source: string): string[] {
  const found: string[] = [];
  const code = stripComments(source);
  const prefixGuards = routerLevelGuards(code, localGuardHelperNames(code));
  const fileWide = /router\.use\(\s*(require\w+|bridgeAuth\w*)\s*\)/.test(code);
  const helpers = localGuardHelpers(code);
  for (const m of code.matchAll(HANDLER)) {
    const [, method, path] = m;
    if (path!.startsWith("/admin")) continue; // central product-role gate
    if (fileWide || prefixGuards.some((p) => path === p || path!.startsWith(`${p}/`))) continue;
    const segment = handlerSegment(code, m.index!);
    if (GUARD.test(segment) || (helpers && helpers.test(segment))) continue;
    found.push(`${name} ${method!.toUpperCase()} ${path}`);
  }
  return found;
}

export function findUnscopedWriteRoutes(): string[] {
  return readdirSync(ROUTES).sort()
    .filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts"))
    .flatMap((n) => unscopedWritesIn(n, read(join(ROUTES, n))));
}

export function checkUnscopedWriteRoutes(): CheckResult {
  const violations: string[] = [];
  const allow = JSON.parse(readFileSync(ALLOWLIST, "utf8")) as { routes: Record<string, string> };
  for (const [route, reason] of Object.entries(allow.routes)) {
    if (!reason || reason.trim().length < 10) violations.push(`${rel(ALLOWLIST)} → "${route}" has no reviewed reason`);
  }
  const found = findUnscopedWriteRoutes();
  for (const route of found) {
    if (!(route in allow.routes)) {
      violations.push(`${route} → write route with no user or role check; add a guard, or review it and add it with a reason to ${rel(ALLOWLIST)}`);
    }
  }
  const foundSet = new Set(found);
  for (const route of Object.keys(allow.routes)) {
    if (!foundSet.has(route)) violations.push(`${rel(ALLOWLIST)} → stale entry "${route}" (now guarded or removed); delete it`);
  }
  return {
    name: "unscoped-write-routes",
    ok: violations.length === 0,
    violations,
    notes: [`${found.length} reviewed unguarded write routes (pure calculators or server-computed writes)`],
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv.includes("--list")) {
    for (const r of findUnscopedWriteRoutes()) console.log(r); // eslint-disable-line no-console
  } else {
    const r = checkUnscopedWriteRoutes();
    reportResult(r);
    process.exit(r.ok ? 0 : 1);
  }
}
