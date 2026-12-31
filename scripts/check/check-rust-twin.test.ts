/**
 * The gate on the Rust twin, on a real repository: what it refuses, what it
 * accepts, and that the line which excuses a change is a line, not a mention.
 *
 * @covers RUSTSRV-12
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { check, isBunProduction } from "./check-rust-twin";

const repos: string[] = [];
afterAll(() => repos.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** A repository with a `base` tag, then one commit that writes `files`. */
function repo(files: string[], message = "change"): string {
  const root = mkdtempSync(join(tmpdir(), "rust-twin-"));
  repos.push(root);
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd: root, env: gitEnv() });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.invalid");
  write("native/server-tasks/src/goals.rs", "//! `server/services/goals.ts` in Rust.\n");
  git("add", "-A");
  git("commit", "-qm", "base");
  git("tag", "base");
  for (const path of files) write(path, "// changed\n");
  git("add", "-A");
  git("commit", "-qm", message);
  return root;
}

const run = (files: string[], message?: string) => check(repo(files, message), "base", "HEAD");

describe("the Rust twin gate", () => {
  test("a Bun change alone is red, names the file and its twin", () => {
    const { code, report } = run(["server/services/goals.ts"]);
    expect(code).toBe(1);
    expect(report).toContain("server/services/goals.ts");
    expect(report).toContain("twin: native/server-tasks/src/goals.rs");
  });

  test("with no citation, the twin is the Rust file laid out like the Bun one", () => {
    expect(run(["server/routes/goals.ts"]).report).toContain("twin: native/server-tasks/src/goals.rs");
  });

  test("a .rs file in native/ or server-rs/ makes it green", () => {
    expect(run(["server/services/goals.ts", "native/server-tasks/src/other.rs"]).code).toBe(0);
    expect(run(["server/routes/fork.ts", "server-rs/src/lib.rs"]).code).toBe(0);
  });

  test("a manifest is not a twin", () => {
    expect(run(["server/routes/fork.ts", "native/Cargo.toml"]).code).toBe(1);
  });

  test("`Bun-only: <reason>` on a line of its own excuses the change", () => {
    expect(run(["runtime/bridges/ai-bridge.mjs"], "fix\n\nBun-only: sidecar of the installed app").code).toBe(0);
    expect(run(["runtime/bridges/ai-bridge.mjs"], "fix\n\nBun-only:\n").code).toBe(1);
    expect(run(["runtime/bridges/ai-bridge.mjs"], "fix: no Bun-only: line here").code).toBe(1);
  });

  test("tests, fixtures and migrations are not production code", () => {
    for (const path of [
      "server/lib/a.test.ts",
      "server/lib/a.heavy.test.ts",
      "server/lib/partial-turn-fixture.ts",
      "server/routes/tasks-test-support.ts",
      "server/services/__fixtures__/run.json",
      "runtime/db/migrations/20260101000000-x.sql",
      "scripts/lib/db/migrations-embedded.ts",
      "client/src/a.ts",
    ]) expect(isBunProduction(path)).toBe(false);
    expect(isBunProduction("server/context/startup-harnesses.ts")).toBe(true);
  });

  test("a range git cannot read is not a green", () => {
    expect(() => check(repo(["server/a.ts"]), "no-such-ref", "HEAD")).toThrow();
  });

  test("the step is in `gates`, for pull requests and merge groups", () => {
    const ci = readFileSync(join(import.meta.dir, "../..", ".github/workflows/ci.yml"), "utf8");
    const gates = ci.split(/^ {2}(?=[a-z0-9-]+:$)/m).find((part) => part.startsWith("gates:")) ?? "";
    expect(gates).toContain('bun run check:rust-twin -- "$BASE"');
  });
});
