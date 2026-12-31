/**
 * The check before the GC removes or frees a folder: ignored files of its own keep it.
 * @covers WORKTREE-STD-03
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { gitEnv } from "../../../tests/setup/bun-test-preload";
import { FOLDER_COMPARE_MAX_BYTES, FOLDER_COMPARE_MAX_FILES, findOwnIgnoredFile, firstOwnIgnored, ignoredPaths } from "./own-ignored-file";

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
  test("regenerable paths never count, an own file does", async () => {
    expect(await firstOwnIgnored(["node_modules", "a/dist", "x.log", "b/.DS_Store", "tsconfig.tsbuildinfo", "c/__pycache__"], "/nope", null)).toBeNull();
    expect(await firstOwnIgnored(["node_modules", ".claude/settings.local.json"], "/nope", null)).toBe(".claude/settings.local.json");
  });
  test("a byte-identical copy in the main checkout does not count, a different one does", async () => {
    const d = mkdtempSync(join(tmpdir(), "own-ign-"));
    try {
      mkdirSync(join(d, "wt")); mkdirSync(join(d, "main"));
      writeFileSync(join(d, "wt", ".env"), "A=1\n"); writeFileSync(join(d, "main", ".env"), "A=1\n");
      expect(await firstOwnIgnored([".env"], join(d, "wt"), join(d, "main"))).toBeNull();
      writeFileSync(join(d, "wt", ".env"), "A=2\n");
      expect(await firstOwnIgnored([".env"], join(d, "wt"), join(d, "main"))).toBe(".env");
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
  test("a folder whose registration git lost is read through the main checkout; one with no .git keeps", async () => {
    const main = repoWith({});
    const wt = `${main}-wt`;
    const git = (...a: string[]) => spawnSync("git", ["-C", main, ...a], { stdio: "ignore", env: gitEnv() });
    try {
      git("worktree", "add", "-q", "--detach", wt);
      writeFileSync(join(main, ".git", "info", "exclude"), ".env\n");
      mkdirSync(join(wt, "build"));
      writeFileSync(join(wt, "build", "out.js"), "x");
      rmSync(join(main, ".git", "worktrees"), { recursive: true });
      expect(await findOwnIgnoredFile(wt, main)).toEqual({ ok: true, path: null });
      expect(await findOwnIgnoredFile(wt, null)).toEqual({ ok: false });
      writeFileSync(join(wt, ".env"), "A=1\n");
      expect(await findOwnIgnoredFile(wt, main)).toEqual({ ok: true, path: ".env" });
      rmSync(join(wt, ".git"));
      expect(await findOwnIgnoredFile(wt, main)).toEqual({ ok: false });
    } finally { for (const d of [main, wt]) rmSync(d, { recursive: true, force: true }); }
  });
  test("output a command of this repo rebuilds never counts, the same name elsewhere does", async () => {
    expect(await firstOwnIgnored(["openspec/coverage-map.json", ".build-client", "reports/mutation", "design-conformity.json"], "/nope", null)).toBeNull();
    expect(await firstOwnIgnored(["notes/coverage-map.json"], "/nope", null)).toBe("notes/coverage-map.json");
    expect(await firstOwnIgnored(["reports/q3"], "/nope", null)).toBe("reports/q3");
  });
  test("new regenerable names from wt-concluse never count", async () => {
    expect(await firstOwnIgnored([".open-next", "generated/prisma", "dist-electron", "test-results.json"], "/nope", null)).toBeNull();
    expect(await firstOwnIgnored(["dist/.env.local"], "/nope", null)).toBe("dist/.env.local");
  });

  describe("an ignored folder that is a copy of the main checkout's (Tauri sidecars)", () => {
    const REL = "desktop-tauri/src-tauri/binaries";
    // Two roots, the same files on both sides; `extra` lands only in the worktree.
    function pair(files: Record<string, string>, extra: Record<string, string> = {}) {
      const d = mkdtempSync(join(tmpdir(), "own-ign-dir-"));
      const put = (root: string, rel: string, body: string) => {
        mkdirSync(join(d, root, REL, rel, ".."), { recursive: true });
        writeFileSync(join(d, root, REL, rel), body);
      };
      for (const [f, b] of Object.entries(files)) { put("wt", f, b); put("main", f, b); }
      for (const [f, b] of Object.entries(extra)) put("wt", f, b);
      return { d, wt: join(d, "wt"), main: join(d, "main") };
    }
    const sidecars = { "topics-server-aarch64-apple-darwin": "S".repeat(4096), "pty-bridge-aarch64-apple-darwin": "P".repeat(2048) };

    test("identical to the main checkout: not the worktree's own", async () => {
      const t = pair(sidecars);
      try { expect(await firstOwnIgnored([REL], t.wt, t.main)).toBeNull(); }
      finally { rmSync(t.d, { recursive: true, force: true }); }
    });
    test("one file with other bytes, or the same size and other bytes, or a file only here: own", async () => {
      const cases: Record<string, string>[] = [{ "webrtc-bridge-aarch64-apple-darwin": "mine" }, { "pty-bridge-aarch64-apple-darwin": "Q".repeat(2048) }, { "pty-bridge-aarch64-apple-darwin": "short" }];
      for (const extra of cases) {
        const t = pair(sidecars, extra);
        try { expect(await firstOwnIgnored([REL], t.wt, t.main)).toBe(REL); }
        finally { rmSync(t.d, { recursive: true, force: true }); }
      }
    });
    test("a .env inside is own, even when the main checkout has the same one", async () => {
      const t = pair({ ...sidecars, ".env": "A=1\n" });
      try { expect(await firstOwnIgnored([REL], t.wt, t.main)).toBe(REL); }
      finally { rmSync(t.d, { recursive: true, force: true }); }
    });
    test("no main checkout to compare with: own", async () => {
      const t = pair(sidecars);
      try { expect(await firstOwnIgnored([REL], t.wt, null)).toBe(REL); }
      finally { rmSync(t.d, { recursive: true, force: true }); }
    });
    test("past the file ceiling: own", async () => {
      const many = Object.fromEntries(Array.from({ length: FOLDER_COMPARE_MAX_FILES + 1 }, (_, i) => [`f${i}`, "x"]));
      const t = pair(many);
      try { expect(await firstOwnIgnored([REL], t.wt, t.main)).toBe(REL); }
      finally { rmSync(t.d, { recursive: true, force: true }); }
    });
    test("past the byte ceiling: own (sparse files, nothing is read)", async () => {
      const t = pair({ "big": "x" });
      try {
        for (const root of [t.wt, t.main]) truncateSync(join(root, REL, "big"), FOLDER_COMPARE_MAX_BYTES + 1);
        expect(await firstOwnIgnored([REL], t.wt, t.main)).toBe(REL);
      } finally { rmSync(t.d, { recursive: true, force: true }); }
    });
    test("a link inside is own", async () => {
      const t = pair(sidecars);
      try {
        symlinkSync("/etc/hosts", join(t.wt, REL, "link"));
        expect(await firstOwnIgnored([REL], t.wt, t.main)).toBe(REL);
      } finally { rmSync(t.d, { recursive: true, force: true }); }
    });
  });
});
