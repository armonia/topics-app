/**
 * @covers KANBAN-127
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { worktreeRealDirt } from "./task-automerge";
import { writeVisualProof, type VisualProofDeps } from "./visual-proof";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return r.stdout.toString().trim();
}

function makeCwd(configOverrides?: Record<string, unknown>): string {
  const cwd = mkdtempSync(join(tmpdir(), "visual-proof-"));
  if (configOverrides !== null) {
    writeFileSync(join(cwd, "spec-flow.completeness.json"), JSON.stringify({
      designSystem: {
        uiRoots: ["client/src"],
        uiExtensions: [".tsx"],
        exclude: [".test.", "/test/"],
        designFile: "DESIGN.md",
        ...configOverrides,
      },
    }));
  }
  return cwd;
}

/** A real repo, because points 1/2/5 are about what git actually does (commit, dirt, diff-since). */
function makeRepo(configOverrides?: Record<string, unknown>): string {
  const cwd = makeCwd(configOverrides);
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "user.email", "t@t");
  git(cwd, "config", "user.name", "t");
  mkdirSync(join(cwd, "client/src/components"), { recursive: true });
  writeFileSync(join(cwd, "client/src/components/Foo.tsx"), "export const Foo = () => null;\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "init");
  return cwd;
}

function fakeDeps(opts?: { screenshotOk?: boolean }): VisualProofDeps & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    diffNames: () => [],
    screenshot: async (_url, outPath) => {
      calls.push(outPath);
      if (opts?.screenshotOk === false) return false;
      writeFileSync(outPath, "fake-jpeg");
      return true;
    },
  };
}

describe("writeVisualProof", () => {
  test("writes one entry per touched .tsx with all four widths and a reference", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx", "README.md"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "topics/steadfast-dragon" });

    expect(result && "written" in result ? result.written : null).toEqual(["client/src/components/Foo.tsx"]);
    const dir = result && "dir" in result ? result.dir : "";
    const proofPath = join(cwd, dir, "visual-proof.json");
    const entries = JSON.parse(readFileSync(proofPath, "utf8"));
    expect(entries).toHaveLength(1);
    expect(entries[0].component).toBe("client/src/components/Foo.tsx");
    expect(Object.keys(entries[0].widths).sort()).toEqual(["1440", "3440", "375", "768"]);
    // First round, no "before" yet: the reference is the round's own 1440px shot.
    expect(entries[0].reference).toBe(entries[0].widths["1440"]);
    for (const img of Object.values(entries[0].widths) as string[]) {
      expect(existsSync(join(cwd, dir, img))).toBe(true);
    }
    rmSync(cwd, { recursive: true, force: true });
  });

  test("reuses an openspec change folder already touched by the same diff", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx", "openspec/changes/my-change/proposal.md"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });

    expect(result && "dir" in result ? result.dir : null).toBe("openspec/changes/my-change");
    rmSync(cwd, { recursive: true, force: true });
  });

  test("falls back to a generic branch folder with no openspec change in the diff", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "topics/steadfast-dragon" });

    expect(result && "dir" in result ? result.dir : null).toBe("openspec/changes/_visual-proof-auto/topics-steadfast-dragon");
    rmSync(cwd, { recursive: true, force: true });
  });

  test("no UI file touched: nothing written", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["server/services/other.ts"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });

    expect(result).toBeNull();
    expect(existsSync(join(cwd, "openspec"))).toBe(false);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("an excluded file under the UI root is not proven", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.test.tsx"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });

    expect(result).toBeNull();
    rmSync(cwd, { recursive: true, force: true });
  });

  test("no designSystem configured: leaves no trace", async () => {
    const cwd = makeCwd(null as unknown as Record<string, unknown>);
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });

    expect(result).toBeNull();
    rmSync(cwd, { recursive: true, force: true });
  });

  test("a failed capture at one width reports the failure instead of writing a half proof", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps({ screenshotOk: false });
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });

    expect(result).not.toBeNull();
    expect(result && "failure" in result ? result.failure : null).toMatch(/screenshot/);
    expect(existsSync(join(cwd, "openspec"))).toBe(true); // dir created, but no half-proof json
    expect(existsSync(join(cwd, "openspec/changes/_visual-proof-auto/any/visual-proof.json"))).toBe(false);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("re-running updates the entry for the same component instead of duplicating it", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    const first = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });
    const second = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3401", branchName: "any" });

    const dir = second && "dir" in second ? second.dir : first && "dir" in first ? first.dir : "";
    const entries = JSON.parse(readFileSync(join(cwd, dir, "visual-proof.json"), "utf8"));
    expect(entries).toHaveLength(1);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("commits the proof directory on its own, so an agent re-delivering never attaches it by hand", async () => {
    const cwd = makeRepo();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });

    expect(result && "dir" in result).toBe(true);
    expect(git(cwd, "status", "--porcelain")).toBe(""); // nothing left uncommitted
    const log = git(cwd, "log", "-1", "--format=%s");
    expect(log).toContain("visual proof");
    rmSync(cwd, { recursive: true, force: true });
  });

  test("worktreeRealDirt sees no dirt after the commit: the structural review gate never blocks on the proof's own photos", async () => {
    const cwd = makeRepo();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });

    const runGit: (cwd: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string }> = (c, args) => {
      const r = Bun.spawnSync(["git", "-C", c, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
      return Promise.resolve({ code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() });
    };
    const dirt = await worktreeRealDirt(cwd, runGit);
    expect(dirt).toEqual([]);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("a second round with the same touched files builds a before/after pair instead of pointing at DESIGN.md", async () => {
    const cwd = makeRepo();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    const first = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });
    const firstDir = first && "dir" in first ? first.dir : "";
    const firstEntries = JSON.parse(readFileSync(join(cwd, firstDir, "visual-proof.json"), "utf8"));
    expect(firstEntries[0].reference).not.toBe("DESIGN.md");

    // A real code change, so the cost-skip (unchanged since last proof) does not fire.
    writeFileSync(join(cwd, "client/src/components/Foo.tsx"), "export const Foo = () => 'changed';\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "change Foo");

    const second = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3401", branchName: "any" });
    const secondDir = second && "dir" in second ? second.dir : "";
    const secondEntries = JSON.parse(readFileSync(join(cwd, secondDir, "visual-proof.json"), "utf8"));
    expect(secondEntries[0].reference).not.toBe("DESIGN.md");
    expect(secondEntries[0].reference).not.toBe(secondEntries[0].widths["1440"]);
    expect(existsSync(join(cwd, secondDir, secondEntries[0].reference))).toBe(true);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("skips the whole round when the touched files are unchanged since the last proof commit", async () => {
    const cwd = makeRepo();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    const first = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });
    expect(first && "dir" in first).toBe(true);
    const callsAfterFirst = deps.calls.length;

    const second = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3401", branchName: "any" });

    expect(second).toBeNull();
    expect(deps.calls.length).toBe(callsAfterFirst); // no new shots taken
    rmSync(cwd, { recursive: true, force: true });
  });
});
