#!/usr/bin/env bun
/**
 * The one door to the checks: `bun run check <name> [args]`, and `bun run check`
 * for the list.
 *
 * A check that a workflow, a gate or a server calls by name stays in
 * package.json as `check:<name>`, and the door forwards to it. A check only a
 * person types has no entry there: its command is in `HAND_CHECKS`.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/** The checks no workflow or gate calls by name, each with why. */
export const HAND_CHECKS: Record<string, { cmd: string; why: string }> = {
  contrast: { cmd: "node scripts/landing-contrast.mjs", why: "needs the built landing" },
  field: { cmd: "node scripts/landing-field.mjs", why: "needs the built landing" },
  painted: { cmd: "node scripts/landing-painted.mjs", why: "needs the built landing" },
  landing: { cmd: "node scripts/landing-verify.mjs", why: "needs the built landing" },
  copy: { cmd: "node scripts/landing-copy.mjs", why: "needs the built landing" },
  occlusion: { cmd: "node scripts/check-occlusion.mjs", why: "needs WebKit and a built bundle" },
  "quality-bar": { cmd: "bun run scripts/quality-bar.ts", why: "reads GitHub and the local server log (qa-gate.sh)" },
  "instance-strings": {
    cmd: "bun test tests/unit/no-instance-strings.test.ts",
    why: "a shortcut: CI and the pre-push hook run the test itself",
  },
  "repo-pulito": { cmd: "bun run scripts/check-repo-pulito.ts", why: "measures this checkout, not the code" },
  sidecars: { cmd: "bun run scripts/check-tauri-sidecars.ts", why: "looks at what this machine has built" },
  "history-clean": {
    cmd: "bun run scripts/scrub-history.ts --check",
    why: "needs the whole history, which CI does not clone",
  },
  "disk-budget": { cmd: "bun run scripts/disk-budget-check.ts", why: "measures the live data folder" },
  "renderer-growth": { cmd: "bun run scripts/renderer-growth-check.ts", why: "measures the running app, on macOS" },
  "webkit-rest": { cmd: "bun run scripts/bench/webkit-rest-bar.ts", why: "needs a test server and WebKitGTK, on Linux" },
  lockfile: {
    cmd: "bun install --frozen-lockfile && cd client && bun install --frozen-lockfile && cd ../landing && bun install --frozen-lockfile",
    why: "the three lockfiles at once, which CI covers in separate steps",
  },
};

/** What to run for `name`, or null when there is no such check. */
export function commandFor(name: string, scripts: Record<string, string>): string | null {
  if (Object.hasOwn(HAND_CHECKS, name)) return HAND_CHECKS[name]!.cmd;
  return Object.hasOwn(scripts, `check:${name}`) ? `bun run check:${name}` : null;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "../..");
  const { scripts } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
    scripts: Record<string, string>;
  };
  const [name, ...args] = process.argv.slice(2);
  const cmd = name ? commandFor(name, scripts) : null;
  if (cmd === null) {
    const named = Object.keys(scripts).filter((k) => k.startsWith("check:")).map((k) => k.slice("check:".length));
    if (name) console.error(`check: no check named "${name}"`);
    console.error(`usage: bun run check <name> [args]\n  ${[...named, ...Object.keys(HAND_CHECKS)].sort().join("\n  ")}`);
    process.exit(2);
  }
  const run = spawnSync("sh", ["-c", `${cmd} "$@"`, "sh", ...args], { cwd: root, stdio: "inherit" });
  process.exit(run.status ?? 1);
}
