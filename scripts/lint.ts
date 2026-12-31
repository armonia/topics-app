#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

export type LintTarget = "client" | "relay" | "server";

/** What each target lints, from the repo root (client lints itself from client/). */
export const LINT_TARGET_PATHS: Record<Exclude<LintTarget, "client">, string[]> = {
  relay: ["relay"],
  server: ["server", "runtime", "shared", "scripts/lib", "server.ts"],
};

export function lintCachePath(root: string, target: LintTarget): string {
  // The current rules inspect individual files, without a TypeScript project.
  // Include dependencies too: not every ESLint plugin exposes its own version.
  const key = createHash("sha256");
  for (const file of ["bun.lock", "client/bun.lock"]) {
    key.update(readFileSync(resolve(root, file)));
  }
  return resolve(root, ".cache/checks", `eslint-${target}-${key.digest("hex").slice(0, 16)}.cache`);
}

/** Files whose change can alter the verdict on files the diff does not touch: lint everything. */
const LINT_WIDE = /(^|\/)(eslint\.config\.[cm]?[jt]s|package\.json|bun\.lock|\.bun-version)$/;
const SOURCE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs)$/;

/**
 * What a pull request lints: per target, the touched files it would lint on the whole tree,
 * or "wide" when the diff changes the config, the plugins or the lockfiles.
 */
export function touchedLintPlan(files: string[]): "wide" | Record<LintTarget, string[]> {
  if (files.some((f) => LINT_WIDE.test(f))) return "wide";
  const plan: Record<LintTarget, string[]> = { client: [], relay: [], server: [] };
  for (const f of files.filter((x) => SOURCE_FILE.test(x))) {
    if (f.startsWith("client/")) plan.client.push(f.slice("client/".length));
    else for (const t of ["relay", "server"] as const) {
      if (LINT_TARGET_PATHS[t].some((p) => f === p || f.startsWith(`${p}/`))) plan[t].push(f);
    }
  }
  return plan;
}

/** Runs a process the way runTouched needs it; injectable so tests can execute every branch. */
export type RunProcess = (cmd: string, args: string[], opts: { cwd: string; encoding?: "utf8"; stdio?: "inherit" }) => {
  status: number | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
};

// A failed diff must never let the PR pass unlinted: both the failure and the "wide" plan fall back to the full lint.
export function runTouched(root: string, base: string, run: RunProcess = (cmd, args, opts) => spawnSync(cmd, args, opts)): number {
  const diff = run("git", ["diff", "--name-only", "--diff-filter=d", `${base}...HEAD`], { cwd: root, encoding: "utf8" });
  if (diff.status !== 0) {
    console.error(`git diff against ${base} failed: linting everything\n${diff.stderr}`);
    return run("bun", ["run", "lint"], { cwd: root, stdio: "inherit" }).status ?? 1;
  }
  const plan = touchedLintPlan(String(diff.stdout ?? "").split("\n").filter(Boolean));
  if (plan === "wide") {
    console.log("the diff changes the lint config, a plugin or a lockfile: linting everything");
    return run("bun", ["run", "lint"], { cwd: root, stdio: "inherit" }).status ?? 1;
  }
  let status = run("bun", ["run", "scripts/check-client-deps.ts"], { cwd: root, stdio: "inherit" }).status ?? 1;
  const linter = resolve(root, "client/node_modules/.bin/eslint");
  for (const target of ["client", "relay", "server"] as const) {
    const files = plan[target];
    console.log(`eslint ${target}: ${files.length} touched file(s)`);
    if (files.length === 0) continue;
    // --no-warn-ignored: a touched file the config ignores is not an error, as on the whole tree.
    const args = [...(target === "client" ? [] : ["--config", "client/eslint.config.js"]), "--no-warn-ignored", ...files];
    const r = run(linter, args, { cwd: target === "client" ? resolve(root, "client") : root, stdio: "inherit" });
    if (r.status !== 0) status = r.status ?? 1;
  }
  return status;
}

if (import.meta.main) {
  const [target, ...args] = process.argv.slice(2);
  if (target === "touched") process.exit(runTouched(resolve(import.meta.dir, ".."), args[0] ?? "origin/main"));
  if (target !== "client" && target !== "relay" && target !== "server") {
    console.error("Usage: bun run scripts/lint.ts <client|relay|server> [eslint arguments] | touched <base>");
    process.exit(2);
  }
  const root = resolve(import.meta.dir, "..");
  const result = spawnSync(resolve(root, "client/node_modules/.bin/eslint"), [
    ...(target === "client" ? ["."] : ["--config", "client/eslint.config.js", ...LINT_TARGET_PATHS[target]]),
    "--cache", "--cache-strategy", "content", "--cache-location", lintCachePath(root, target),
    ...args,
  ], { cwd: target === "client" ? resolve(root, "client") : root, stdio: "inherit" });
  if (result.error) console.error(result.error.message);
  process.exit(result.status ?? 1);
}
