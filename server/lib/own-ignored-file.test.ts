/**
 * The check before the GC removes or frees a folder: ignored files of its own keep it.
 * @covers WORKTREE-STD-03
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { findOwnIgnoredFile, firstOwnIgnored, ignoredPaths } from "./own-ignored-file";

// A real repo in a temp folder: `build/` and `node_modules/` ignored as whole folders.
function repoWith(files: Record<string, string>): string {
  const d = mkdtempSync(join(tmpdir(), "own-ign-repo-"));
  const git = (...a: string[]) => spawnSync("git", ["-C", d, ...a], { stdio: "ignore", env: gitEnv() });
  git("init", "-q");
  writeFileSync(join(d, ".gitignore"), "build/\nnode_modules/\n.cache/\n");
  git("add", ".gitignore");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(join(d, f, ".."), { recursive: true });
    writeFileSync(join(d, f), body);
  }
  return d;
}

describe("own ignored file", () => {
  test("parses porcelain ignored lines", () => {
    expect(ignoredPaths("!! node_modules/\n?? new.txt\n!! .env\n")).toEqual(["node_modules", ".env"]);
  });
  test("regenerable paths never count, an own file does", () => {
    expect(firstOwnIgnored(["node_modules", "a/dist", "x.log", "b/.DS_Store", "tsconfig.tsbuildinfo", "c/__pycache__"], "/nope", null)).toBeNull();
    expect(firstOwnIgnored(["node_modules", ".claude/settings.local.json"], "/nope", null)).toBe(".claude/settings.local.json");
  });
  test("a byte-identical copy in the main checkout does not count, a different one does", () => {
    const d = mkdtempSync(join(tmpdir(), "own-ign-"));
    try {
      mkdirSync(join(d, "wt")); mkdirSync(join(d, "main"));
      writeFileSync(join(d, "wt", ".env"), "A=1\n"); writeFileSync(join(d, "main", ".env"), "A=1\n");
      expect(firstOwnIgnored([".env"], join(d, "wt"), join(d, "main"))).toBeNull();
      writeFileSync(join(d, "wt", ".env"), "A=2\n");
      expect(firstOwnIgnored([".env"], join(d, "wt"), join(d, "main"))).toBe(".env");
    } finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("a precious file inside a regenerable folder keeps the worktree", async () => {
    const d = repoWith({ "build/out.js": "x", "build/.env": "SECRET=1\n", "node_modules/a/index.js": "x" });
    try { expect(await findOwnIgnoredFile(d, null)).toEqual({ ok: true, path: "build/.env" }); }
    finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("a sqlite under .cache keeps it too", async () => {
    const d = repoWith({ ".cache/x.sqlite": "db" });
    try { expect(await findOwnIgnoredFile(d, null)).toEqual({ ok: true, path: ".cache/x.sqlite" }); }
    finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("only node_modules and build output: the worktree may go", async () => {
    const d = repoWith({ "node_modules/a/index.js": "x", "build/out.js": "x" });
    try { expect(await findOwnIgnoredFile(d, null)).toEqual({ ok: true, path: null }); }
    finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("git failing keeps the worktree (fail-closed)", async () => {
    const d = mkdtempSync(join(tmpdir(), "own-ign-nogit-"));
    try { expect(await findOwnIgnoredFile(join(d, "missing"), null)).toEqual({ ok: false }); }
    finally { rmSync(d, { recursive: true, force: true }); }
  });
  test("new regenerable names from wt-concluse never count", () => {
    expect(firstOwnIgnored([".open-next", "generated/prisma", "dist-electron", "test-results.json"], "/nope", null)).toBeNull();
    expect(firstOwnIgnored(["dist/.env.local"], "/nope", null)).toBe("dist/.env.local");
  });
});
