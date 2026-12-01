#!/usr/bin/env node
// Fails when the committed generated API code (lib/api-client-react and
// lib/api-zod, produced by orval from lib/api-spec/openapi.yaml) differs from
// what the pinned generator produces now. Catches two kinds of drift:
//   - the spec changed but codegen was not re-run (stale generated types), and
//   - generated files were edited by hand ("Do not edit manually").
//
// It regenerates IN PLACE (orval's config cleans and rewrites the folders),
// so run it on a clean checkout, as CI does. On a dirty tree it refuses rather
// than overwrite local edits. Fix a failure with:
//   pnpm --filter @workspace/api-spec run codegen
// then commit the result.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const GENERATED = ["lib/api-client-react/src/generated", "lib/api-zod/src/generated"];
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: root, encoding: "utf8", ...opts });
const status = () => run("git", ["status", "--porcelain", "--untracked-files=all", "--", ...GENERATED]).trim();

if (status()) {
  console.error("check:api-codegen: generated API folders already have uncommitted changes; refusing to regenerate over them:\n" + status());
  process.exit(2);
}

run("pnpm", ["--filter", "@workspace/api-spec", "exec", "orval", "--config", "./orval.config.ts"], { stdio: ["ignore", "ignore", "inherit"] });
// orval's own formatter cannot resolve the root prettier from lib/api-spec;
// the committed output is prettier 3 (root devDependency) formatted.
run("pnpm", ["exec", "prettier", "--log-level", "warn", "--write", ...GENERATED], { stdio: ["ignore", "ignore", "inherit"] });

const drift = status();
if (drift) {
  const files = drift.split("\n");
  console.error(`check:api-codegen: FAIL. ${files.length} generated file(s) differ from orval's output for lib/api-spec/openapi.yaml:`);
  console.error(files.slice(0, 40).join("\n") + (files.length > 40 ? `\n... and ${files.length - 40} more` : ""));
  console.error(run("git", ["diff", "--stat", "--", ...GENERATED]).split("\n").slice(-2).join("\n"));
  console.error("Regenerate with: pnpm --filter @workspace/api-spec run codegen, then commit.");
  process.exit(1);
}
console.log(`check:api-codegen: OK. Generated API code matches lib/api-spec/openapi.yaml (${GENERATED.join(", ")}).`);
