/**
 * The release flow of the app builds the app and nothing else.
 *
 * A fast-forward of `main` is also a deploy: the bump workflow tags it and the
 * release workflow builds and ships it. The modules imported next to the app
 * (`harness/`, `scripts/ops/`, `services/`) have their own CI job and their own way
 * into service. If a release step started compiling or copying one of them, a
 * commit nobody released as a module would reach the machines through the app.
 *
 * What is read: the two release workflows, the scripts they call by path, the
 * sidecar build script, the Tauri config and manifest, and the `build*` scripts
 * of `package.json`. None may name a top-level `services/`, `harness/` or `scripts/ops/` path,
 * and the Tauri manifest declares no workspace that could pull one in.
 *
 * @covers MODULES-01
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const RELEASE_WORKFLOWS = [".github/workflows/tauri-release.yml", ".github/workflows/auto-bump.yml"];
const BUILD_FILES = [
  "scripts/build-server-sidecar.sh",
  "desktop-tauri/src-tauri/tauri.conf.json",
  "desktop-tauri/src-tauri/Cargo.toml",
];

// A top-level module path: `services/x`, `./harness/x`, `scripts/ops/x`, `../../services/x`, at
// the start of a token. `server/services/x` is app code and must not match.
const MODULE_PATH = /(?:^|[\s"'`=:(,[])(?:\.{1,2}\/)*(services|harness|scripts\/ops)\//m;

function read(path: string): string {
  return readFileSync(join(ROOT, path), "utf8");
}

/** Scripts a workflow runs by path, one level deep: what the release really executes. */
function scriptsCalledBy(workflow: string): string[] {
  const found = read(workflow).match(/\bscripts\/[\w./-]+\.(?:ts|sh|mjs|js)\b/g) ?? [];
  return [...new Set(found)].filter((p) => existsSync(join(ROOT, p)));
}

function releaseSources(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const w of RELEASE_WORKFLOWS) {
    out[w] = read(w);
    for (const s of scriptsCalledBy(w)) out[s] = read(s);
  }
  for (const f of BUILD_FILES) out[f] = read(f);
  const scripts = JSON.parse(read("package.json")).scripts as Record<string, string>;
  for (const [name, cmd] of Object.entries(scripts)) if (name.startsWith("build")) out[`package.json#${name}`] = cmd;
  return out;
}

function offenders(sources: Record<string, string>): string[] {
  return Object.entries(sources)
    .filter(([, text]) => MODULE_PATH.test(text))
    .map(([file, text]) => `${file}: ${text.match(MODULE_PATH)?.[0].trim()}`);
}

describe("release flow", () => {
  test("names no services/ or harness/ path", () => {
    expect(offenders(releaseSources())).toEqual([]);
  });

  test("reads the files it claims to read", () => {
    const sources = releaseSources();
    for (const f of [...RELEASE_WORKFLOWS, ...BUILD_FILES]) expect(sources[f]?.length ?? 0).toBeGreaterThan(0);
    expect(Object.keys(sources).some((k) => k.startsWith("package.json#build"))).toBe(true);
  });

  test("the Tauri manifest declares no workspace", () => {
    expect(read("desktop-tauri/src-tauri/Cargo.toml")).not.toMatch(/^\s*\[workspace\]/m);
  });

  test("the check turns red on a module build step and stays quiet on app paths", () => {
    const planted = {
      a: "run: cargo build --manifest-path services/channels/Cargo.toml",
      b: 'working-directory: "./harness/hooks"',
      c: "cp -R ../../services/hub dist/",
      f: "run: bash scripts/ops/rotate-logs.sh",
    };
    expect(offenders(planted).length).toBe(4);
    expect(offenders({ d: "bun build server/services/x.ts", e: "see client/src/harness/y.ts", g: "bun scripts/opsx.ts" })).toEqual([]);
  });
});
