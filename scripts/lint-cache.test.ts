/** @covers GATE-09, GATE-32 */
import { describe, expect, it, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { LINT_TARGET_PATHS, lintCachePath, runTouched, touchedLintPlan, type RunProcess } from "./lint";

test("lint cache is separate by checkout and target, and changes with dependencies", () => {
  const dir = mkdtempSync(join(tmpdir(), "lint-cache-test-"));
  try {
    const roots = [join(dir, "first"), join(dir, "second")];
    for (const root of roots) {
      mkdirSync(join(root, "client"), { recursive: true });
      for (const file of ["bun.lock", "client/bun.lock"]) {
        writeFileSync(join(root, file), "original");
      }
    }
    const first = lintCachePath(roots[0]!, "client");
    expect(first).toBe(lintCachePath(roots[0]!, "client"));
    expect(first).not.toBe(lintCachePath(roots[1]!, "client"));
    expect(first).not.toBe(lintCachePath(roots[0]!, "relay"));
    expect(first).toContain(".cache/checks/");
    for (const file of ["bun.lock", "client/bun.lock"]) {
      writeFileSync(join(roots[0]!, file), "updated");
      expect(first).not.toBe(lintCachePath(roots[0]!, "client"));
      writeFileSync(join(roots[0]!, file), "original");
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the root lint gate runs the server target over server/, runtime/, shared/ and server.ts", () => {
  // A merge that drops one link of this chain leaves CI green and the server
  // unlinted, with nothing to show for it.
  const scripts = JSON.parse(readFileSync(join(import.meta.dir, "../package.json"), "utf8")).scripts as Record<string, string>;
  expect(scripts.lint).toContain("bun run lint:server");
  expect(scripts["lint:server"]).toBe("bun run scripts/lint.ts server");
  expect(LINT_TARGET_PATHS.server).toEqual(["server", "runtime", "shared", "scripts/lib", "server.ts"]);
});

describe("touchedLintPlan: what a pull request lints", () => {
  it("routes each touched file to its target, client paths relative to client/", () => {
    expect(touchedLintPlan(["client/src/a.tsx", "server/lib/beat.ts", "server.ts", "relay/x.ts", "shared/y.ts", "scripts/z.ts", "README.md"])).toEqual({
      client: ["src/a.tsx"],
      relay: ["relay/x.ts"],
      server: ["server/lib/beat.ts", "server.ts", "shared/y.ts"],
    });
  });
  it("a config, plugin or lockfile change lints everything", () => {
    for (const f of ["client/eslint.config.js", "package.json", "client/package.json", "bun.lock", "client/bun.lock", ".bun-version"]) {
      expect(touchedLintPlan(["server/lib/beat.ts", f])).toBe("wide");
    }
  });
});

describe("runTouched never lets a pull request pass unlinted", () => {
  // Records every process runTouched starts and answers git diff with the given result.
  function fakeRun(diff: { status: number; stdout?: string }, lintStatus: number) {
    const calls: string[] = [];
    const run: RunProcess = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "git") return { status: diff.status, stdout: diff.stdout ?? "", stderr: diff.status ? "fatal: bad revision" : "" };
      if (cmd === "bun" && args.join(" ") === "run lint") return { status: lintStatus };
      return { status: 0 };
    };
    return { run, calls };
  }

  test("a failed git diff runs the full lint and returns its exit code", () => {
    const { run, calls } = fakeRun({ status: 128 }, 7);
    expect(runTouched("/repo", "origin/does-not-exist", run)).toBe(7);
    expect(calls).toContain("bun run lint");
  });

  test("a diff that touches the lint config runs the full lint and returns its exit code", () => {
    const { run, calls } = fakeRun({ status: 0, stdout: "client/eslint.config.js\n" }, 5);
    expect(runTouched("/repo", "origin/main", run)).toBe(5);
    expect(calls).toContain("bun run lint");
  });

  test("a narrow diff lints only the touched files and propagates an eslint failure", () => {
    const calls: string[] = [];
    const run: RunProcess = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "git") return { status: 0, stdout: "server/lib/beat.ts\n", stderr: "" };
      if (cmd.endsWith("/eslint")) return { status: 3 };
      return { status: 0 };
    };
    expect(runTouched("/repo", "origin/main", run)).toBe(3);
    expect(calls).not.toContain("bun run lint");
    expect(calls.some((c) => c.endsWith("server/lib/beat.ts"))).toBe(true);
  });

  // A worktree without client deps must not pass the narrow lint: check-client-deps red
  // (97 = NOT MEASURED) is the exit code even when every eslint target is green.
  test("a narrow diff propagates a check-client-deps failure with eslint green", () => {
    const calls: string[] = [];
    const run: RunProcess = (cmd, args) => {
      calls.push([cmd, ...args].join(" "));
      if (cmd === "git") return { status: 0, stdout: "server/lib/beat.ts\nclient/src/a.tsx\n", stderr: "" };
      if (cmd === "bun" && args.join(" ") === "run scripts/check-client-deps.ts") return { status: 97 };
      return { status: 0 };
    };
    expect(runTouched("/repo", "origin/main", run)).toBe(97);
    expect(calls).toContain("bun run scripts/check-client-deps.ts");
    expect(calls).not.toContain("bun run lint");
  });
});
