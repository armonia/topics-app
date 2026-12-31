/**
 * @covers KANBAN-129
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { worktreeRealDirt } from "./task-automerge";
import { resetGitIdentityCache } from "../../scripts/lib/git/git-identity";
import { gitDiffNames, hasTouchedUiFiles, proofBaseRef, proofDirFor, writeVisualProof, type VisualProofDeps } from "./visual-proof";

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

/**
 * Same as `withoutIdentity()` in `git-identity.test.ts`: `user.useConfigOnly`
 * turns off git's system-name fallback, so this is the runner's real
 * condition (the identity is configured, or it does not exist at all), not
 * just a missing `~/.gitconfig`.
 */
function withoutAmbientIdentity(): void {
  const dir = mkdtempSync(join(tmpdir(), "git-identity-"));
  const cfg = join(dir, "gitconfig");
  writeFileSync(cfg, "[user]\n\tuseConfigOnly = true\n");
  process.env.GIT_CONFIG_GLOBAL = cfg;
  process.env.GIT_CONFIG_SYSTEM = "/dev/null";
  for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[k];
  resetGitIdentityCache();
}

/** The repo itself never sets `user.name`/`user.email`: only the ambient (or fallback) identity can sign the commit. */
function makeRepoNoLocalIdentity(): string {
  const cwd = makeCwd();
  git(cwd, "init", "-q", "-b", "main");
  mkdirSync(join(cwd, "client/src/components"), { recursive: true });
  writeFileSync(join(cwd, "client/src/components/Foo.tsx"), "export const Foo = () => null;\n");
  git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
  git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
  return cwd;
}

function fakeDeps(opts?: { screenshotOk?: boolean }): VisualProofDeps & { calls: string[]; shotOpts: Array<{ width: number; format?: string; quality?: number }> } {
  const calls: string[] = [];
  const shotOpts: Array<{ width: number; format?: string; quality?: number }> = [];
  return {
    calls,
    shotOpts,
    diffNames: () => [],
    screenshot: async (_url, outPath, shotOptsArg) => {
      calls.push(outPath);
      shotOpts.push(shotOptsArg);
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

  // A 3440px PNG never leaves the repo's history once committed: the capture
  // must ask for the lossy format at every width, not just 1440px.
  test("asks for a JPEG at quality 70, for every one of the four widths", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "topics/steadfast-dragon" });

    expect(deps.shotOpts).toHaveLength(4);
    expect(deps.shotOpts.map((o) => o.width).sort((a, b) => a - b)).toEqual([375, 768, 1440, 3440]);
    for (const opts of deps.shotOpts) {
      expect(opts.format).toBe("jpeg");
      expect(opts.quality).toBe(70);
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

  test("a node with no git identity of its own still commits the proof, with the service fallback", async () => {
    withoutAmbientIdentity();
    const cwd = makeRepoNoLocalIdentity();
    try {
      const deps = fakeDeps();
      deps.diffNames = () => ["client/src/components/Foo.tsx"];

      const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "any" });

      expect(result && "dir" in result).toBe(true);
      expect(git(cwd, "status", "--porcelain")).toBe(""); // not left as uncommitted dirt
      expect(git(cwd, "log", "-1", "--format=%an <%ae>")).toBe("Topics App <topics@localhost>");
    } finally {
      delete process.env.GIT_CONFIG_GLOBAL;
      delete process.env.GIT_CONFIG_SYSTEM;
      resetGitIdentityCache();
      rmSync(cwd, { recursive: true, force: true });
    }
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

  test("url null with .tsx touched: no screenshot attempted, failure names the given reason", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["client/src/components/Foo.tsx"];

    const result = await writeVisualProof(deps, {
      cwd, baseRef: "origin/main", url: null, branchName: "any",
      unavailableReason: "nessuna anteprima disponibile per questo worktree",
    });

    expect(result).toEqual({ failure: "nessuna anteprima disponibile per questo worktree" });
    expect(deps.calls).toHaveLength(0);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("url null senza .tsx touched: null, come se D20 non fosse configurato", async () => {
    const cwd = makeCwd();
    const deps = fakeDeps();
    deps.diffNames = () => ["README.md"];

    const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: null, branchName: "any" });

    expect(result).toBeNull();
    expect(deps.calls).toHaveLength(0);
    rmSync(cwd, { recursive: true, force: true });
  });
});

describe("hasTouchedUiFiles", () => {
  test("true when the diff touches a .tsx under the declared UI roots", () => {
    const cwd = makeCwd();
    const result = hasTouchedUiFiles(
      { diffNames: () => ["client/src/components/Foo.tsx", "README.md"] },
      { cwd, baseRef: "origin/main" },
    );
    expect(result).toBe(true);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("false when nothing UI is touched, or D20 isn't configured", () => {
    const cwd = makeCwd();
    expect(hasTouchedUiFiles({ diffNames: () => ["README.md"] }, { cwd, baseRef: "origin/main" })).toBe(false);
    const noConfigCwd = makeCwd(null as unknown as Record<string, unknown>);
    expect(hasTouchedUiFiles({ diffNames: () => ["client/src/components/Foo.tsx"] }, { cwd: noConfigCwd, baseRef: "origin/main" })).toBe(false);
    rmSync(cwd, { recursive: true, force: true });
    rmSync(noConfigCwd, { recursive: true, force: true });
  });
});

describe("proofBaseRef", () => {
  test("uses the task's own base branch, not a fixed main", () => {
    expect(proofBaseRef("develop")).toBe("origin/develop");
  });
  test("falls back to main when the base branch is missing", () => {
    expect(proofBaseRef(null)).toBe("origin/main");
    expect(proofBaseRef(undefined)).toBe("origin/main");
    expect(proofBaseRef("")).toBe("origin/main");
  });
});

describe("proof folder after main is merged into the branch (card a5e6cdeb)", () => {
  /**
   * Main grows another card's `openspec/changes/other-card/` after the branch was
   * born; the branch merges main; the local `origin/main` is still the old
   * one (a node fetches rarely). The other card's files reach the branch
   * through the merge only, so they are not the branch's own.
   */
  function mergedMainRepo(ownChange: string | null): string {
    const cwd = makeRepo();
    git(cwd, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(cwd, "checkout", "-q", "-b", "topics/coral-card");
    writeFileSync(join(cwd, "client/src/components/Foo.tsx"), "export const Foo = () => 1;\n");
    if (ownChange) {
      mkdirSync(join(cwd, `openspec/changes/${ownChange}`), { recursive: true });
      writeFileSync(join(cwd, `openspec/changes/${ownChange}/proposal.md`), "# mine\n");
    }
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "own work");
    git(cwd, "checkout", "-q", "main");
    mkdirSync(join(cwd, "openspec/changes/other-card"), { recursive: true });
    writeFileSync(join(cwd, "openspec/changes/other-card/proposal.md"), "# other card\n");
    writeFileSync(join(cwd, "openspec/changes/other-card/visual-proof.json"), "[]\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "other card lands on main");
    git(cwd, "checkout", "-q", "topics/coral-card");
    git(cwd, "merge", "-q", "--no-edit", "main");
    return cwd;
  }

  test("only the branch's own commits count: the merged change is not ours", () => {
    const cwd = mergedMainRepo(null);
    const names = gitDiffNames(cwd, "origin/main");
    expect(names).toContain("client/src/components/Foo.tsx");
    expect(names.some((f) => f.startsWith("openspec/changes/other-card/"))).toBe(false);
    rmSync(cwd, { recursive: true, force: true });
  });

  test("the proof never lands in the other card's change", async () => {
    for (const own of [null, "mine"]) {
      const cwd = mergedMainRepo(own);
      const deps = fakeDeps();
      deps.diffNames = gitDiffNames;
      const result = await writeVisualProof(deps, { cwd, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: "topics/coral-card" });
      const dir = result && "dir" in result ? result.dir : "";
      expect(dir).toBe(own ? `openspec/changes/${own}` : "openspec/changes/_visual-proof-auto/topics-coral-card");
      expect(git(cwd, "diff", "--name-only", "HEAD~1", "HEAD", "--", "openspec/changes/other-card")).toBe("");
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test("the card's authored change wins over one holding only proof artifacts", () => {
    expect(proofDirFor([
      "openspec/changes/other-card/visual-proof.json",
      "openspec/changes/other-card/visual-proof/Foo-375.jpg",
      "openspec/changes/mine/tasks.md",
    ], "x")).toBe("openspec/changes/mine");
  });

  test("a proof already misplaced into another card's change does not pull the next round there", () => {
    expect(proofDirFor([
      "openspec/changes/other-card/visual-proof.json",
      "openspec/changes/other-card/visual-proof/Foo-375.jpg",
      "client/src/components/Foo.tsx",
    ], "topics-coral-card")).toBe("openspec/changes/_visual-proof-auto/topics-coral-card");
  });
});
