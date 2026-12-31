/**
 * @covers KANBAN-129
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { runGit } from "../../scripts/lib/git/run-git";
import { discardWorktree } from "../lib/worktree-discard";
import { createNodeProver, createWorktreeLending, type NodeProofDeps, type NodeProofOptions } from "./node-delivery-proof";
import { scratchDir, sweepScratch } from "./worktree-scratch";
import { gitDiffNames, hasTouchedUiFiles, writeVisualProof } from "./visual-proof";
import { createPreviewManager, type PreviewManagerDeps, type PreviewProcess, type PreviewWorktree } from "./preview-manager";

function git(cwd: string, ...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return r.stdout.toString().trim();
}

/** A checkout where a node's branch was only PLANTED: a ref, no worktree, no topic. */
function plantedRepo(touchUi: boolean, withDeps = true): string {
  const repo = mkdtempSync(join(tmpdir(), "node-proof-"));
  if (withDeps) mkdirSync(join(repo, "node_modules"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "t");
  writeFileSync(join(repo, "spec-flow.completeness.json"), JSON.stringify({ designSystem: { uiRoots: ["client/src"], uiExtensions: [".tsx"] } }));
  mkdirSync(join(repo, "client/src"), { recursive: true });
  writeFileSync(join(repo, "client/src/Foo.tsx"), "export const Foo = () => null;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "update-ref", "refs/remotes/origin/main", "main");
  git(repo, "checkout", "-q", "-b", "topics/from-node");
  writeFileSync(join(repo, touchUi ? "client/src/Foo.tsx" : "notes.md"), "changed by the node\n");
  git(repo, "commit", "-q", "-am", "node work");
  git(repo, "checkout", "-q", "main");
  return repo;
}

function harness(repo: string, over: Partial<NodeProofDeps> = {}, opts: NodeProofOptions = {}) {
  const notes: string[] = [];
  const events: string[] = [];
  const scratch = mkdtempSync(join(tmpdir(), "node-proof-scratch-"));
  const root = scratchDir("node-proofs", scratch);
  mkdirSync(root, { recursive: true });
  let lent: PreviewWorktree | null = null;
  let floorReads = 0;
  const deps: NodeProofDeps = {
    repoPathOf: () => repo,
    runGit,
    root,
    floorBlock: () => { floorReads += 1; return null; },
    touchesUi: (_id, r, branch) => hasTouchedUiFiles(
      { diffNames: (cwd, baseRef) => gitDiffNames(cwd, baseRef, `refs/heads/${branch}`) },
      { cwd: r, baseRef: "origin/main" },
    ),
    lend: (_id, wt) => { lent = wt; return () => { lent = null; }; },
    // What the preview manager's review preparation does for a card with a worktree.
    prepare: async () => {
      events.push("prepare");
      await writeVisualProof(
        { diffNames: gitDiffNames, screenshot: async (_u, out) => { writeFileSync(out, "jpeg"); return true; } },
        { cwd: lent!.absPath, baseRef: "origin/main", url: "http://127.0.0.1:3400", branchName: lent!.branchName },
      );
    },
    abortSettled: async () => {},
    stopPreview: async () => { events.push("stop"); },
    closeCard: () => { events.push("close"); },
    note: (_id, content) => { notes.push(content); },
    log: () => {},
    ...over,
  };
  const prover = createNodeProver(deps, { floorWaitMs: 0, sleep: async () => {}, ...opts });
  const prove = (taskId = "t1", branch = "topics/from-node") => prover.prove({ taskId, projectId: "p1", branch });
  return { deps, notes, events, root, scratch, prove, floorReads: () => floorReads };
}

describe("createNodeProver", () => {
  test("a node delivery touching a .tsx, with no Mac worktree, gets the proof committed on its branch", async () => {
    const repo = plantedRepo(true);
    const tipBefore = git(repo, "rev-parse", "topics/from-node");
    const { notes, root, prove } = harness(repo);

    const tip = await prove();

    expect(tip).toBeTruthy();
    expect(tip).toBe(git(repo, "rev-parse", "topics/from-node"));
    expect(tip).not.toBe(tipBefore);
    expect(git(repo, "log", "-1", "--format=%s", "topics/from-node")).toContain("D20 visual proof");
    expect(git(repo, "ls-tree", "-r", "--name-only", "topics/from-node")).toContain("visual-proof.json");
    expect(notes).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
    expect(git(repo, "worktree", "list")).not.toContain("node-proof-scratch");
  });

  test("the checkout is detached on the delivered commit: it never holds the branch", async () => {
    const repo = plantedRepo(true);
    const delivered = git(repo, "rev-parse", "topics/from-node");
    let during = "";
    const { prove } = harness(repo, {
      prepare: async () => { during = git(repo, "worktree", "list", "--porcelain"); },
    });
    await prove();
    expect(during).toContain("detached");
    expect(during).toContain(delivered);
    expect(during).not.toContain("branch refs/heads/topics/from-node");
  });

  test("no .tsx touched: no checkout, no floor read, no server", async () => {
    const repo = plantedRepo(false);
    const { events, root, prove, floorReads } = harness(repo);
    expect(await prove()).toBeNull();
    expect(events).toEqual([]);
    expect(floorReads()).toBe(0);
    expect(readdirSync(root)).toEqual([]);
  });

  test("a closed floor creates no checkout at all and the note says how to get out", async () => {
    const repo = plantedRepo(true);
    const { notes, events, root, prove } = harness(repo, { floorBlock: () => "poca memoria libera" });
    expect(await prove()).toBeNull();
    expect(events).toEqual([]);
    expect(readdirSync(root)).toEqual([]);
    expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);
    expect(notes[0]).toContain("poca memoria libera");
    expect(notes[0]).toContain("rimanda la card al nodo");
  });

  test("a floor that opens while it is waited out lets the proof through", async () => {
    const repo = plantedRepo(true);
    let reads = 0;
    const { events, prove } = harness(
      repo,
      { floorBlock: () => (++reads < 3 ? "poca memoria libera" : null) },
      { floorWaitMs: 60_000, floorPollMs: 1_000 },
    );
    expect(await prove()).toBeTruthy();
    expect(reads).toBe(3);
    expect(events).toContain("prepare");
  });

  test("the preview runs on the packages the branch asks for, not on the old ones of the main checkout", async () => {
    const repo = plantedRepo(true);
    const bunInstall = () => {
      const r = Bun.spawnSync(["bun", "install"], { cwd: repo, stdout: "pipe", stderr: "pipe", env: gitEnv() });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
    };
    const askFor = (version: string) => {
      mkdirSync(join(repo, "vendor", `dep-${version}`), { recursive: true });
      writeFileSync(join(repo, "vendor", `dep-${version}`, "package.json"), JSON.stringify({ name: "dep", version }));
      writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "app", dependencies: { dep: `file:./vendor/dep-${version}` } }));
      bunInstall();
      git(repo, "add", "package.json", "bun.lock", "vendor");
      git(repo, "commit", "-q", "-m", `dep ${version}`);
    };
    const installed = (root: string) => JSON.parse(readFileSync(join(root, "node_modules", "dep", "package.json"), "utf8")).version as string;
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    git(repo, "add", ".gitignore");
    askFor("1.0.0");
    git(repo, "checkout", "-q", "topics/from-node");
    git(repo, "merge", "-q", "--no-edit", "main");
    askFor("2.0.0");
    git(repo, "checkout", "-q", "main");
    // The main checkout is left behind, on the packages of its own package.json.
    rmSync(join(repo, "node_modules"), { recursive: true, force: true });
    bunInstall();
    expect(installed(repo)).toBe("1.0.0");

    let seen = "";
    let cwd = "";
    const { prove, root } = harness(repo, {
      lend: (_id, wt) => { cwd = wt.absPath; return () => {}; },
      prepare: async () => { seen = installed(cwd); },
    });
    await prove();

    expect(seen).toBe("2.0.0");
    expect(installed(repo)).toBe("1.0.0");
    expect(readdirSync(root)).toEqual([]);
  });

  test("a main checkout without node_modules does not stop the proof", async () => {
    const repo = plantedRepo(true, false);
    const { events, prove } = harness(repo);
    expect(await prove()).toBeTruthy();
    expect(events).toContain("prepare");
  });

  test("the checkout is removed even when the preparation throws, and a note says why", async () => {
    const repo = plantedRepo(true);
    const { notes, root, prove } = harness(repo, { prepare: async () => { throw new Error("no browser here"); } });
    expect(await prove()).toBeNull();
    expect(notes[0]).toContain("no browser here");
    expect(readdirSync(root)).toEqual([]);
    expect(git(repo, "worktree", "list")).not.toContain("node-proof-scratch");
  });

  test("a preparation past its deadline: server stopped, checkout removed, a note", async () => {
    const repo = plantedRepo(true);
    const { notes, events, root, prove } = harness(
      repo,
      { prepare: () => new Promise<void>(() => {}) },
      { proveTimeoutMs: 30 },
    );
    expect(await prove()).toBeNull();
    expect(events).toEqual(["stop", "close"]);
    expect(readdirSync(root)).toEqual([]);
    expect(notes[0]).toContain("minuti");
  });

  test("the card gives up its address once the server is stopped", async () => {
    const repo = plantedRepo(true);
    const { events, prove } = harness(repo);
    await prove();
    expect(events).toEqual(["prepare", "stop", "close"]);
  });

  test("two deliveries together are proven one after the other", async () => {
    const repo = plantedRepo(true);
    git(repo, "branch", "topics/second", "topics/from-node");
    let running = 0;
    let peak = 0;
    const { prove } = harness(repo, {
      prepare: async () => {
        running += 1;
        peak = Math.max(peak, running);
        await new Promise((resolve) => setTimeout(resolve, 20));
        running -= 1;
      },
    });
    await Promise.all([prove("t1", "topics/from-node"), prove("t2", "topics/second")]);
    expect(peak).toBe(1);
  });

  test("a branch that moved while the proof was written is not overwritten", async () => {
    const repo = plantedRepo(true);
    const base = harness(repo);
    const { notes, prove } = harness(repo, {
      prepare: async (id, signal) => {
        await base.deps.prepare(id, signal);
        git(repo, "update-ref", "refs/heads/topics/from-node", "main");
      },
      lend: (id, wt) => base.deps.lend(id, wt),
    });
    expect(await prove()).toBeNull();
    expect(notes[0]).toContain("avanzato");
  });

  test("a release cut half way leaves a checkout the boot sweep removes", async () => {
    const repo = plantedRepo(true);
    const { root, scratch } = harness(repo);
    const path = join(root, "t1aaaa-cut");
    git(repo, "worktree", "add", "--detach", path, "topics/from-node");
    expect(existsSync(path)).toBe(true);
    // The delete dies after the rename: what the process leaves is the moved-aside copy.
    const gitCap = (cwd: string, args: string[]) => runGit(cwd, args, { timeoutMs: 20_000 });
    await discardWorktree(gitCap, repo, path, { deleteTree: async () => { throw new Error("killed"); } }).catch(() => undefined);
    expect(readdirSync(root).length).toBeGreaterThan(0);

    const gone = await sweepScratch(gitCap, scratch, ["node-proofs"]);

    expect(gone.length).toBeGreaterThan(0);
    expect(readdirSync(root)).toEqual([]);
    expect(git(repo, "worktree", "list")).not.toContain("t1aaaa-cut");
  });
});

describe("createWorktreeLending", () => {
  const wt = (id: string): PreviewWorktree => ({ id, absPath: `/x/${id}`, branchName: "b", projectId: "p", mode: "branch" });

  test("a card with no worktree gets the lent one until the release runs", () => {
    const lending = createWorktreeLending();
    expect(lending.resolve("t1", null)).toBeNull();
    const release = lending.lend("t1", wt("lent"));
    expect(lending.resolve("t1", null)?.id).toBe("lent");
    release();
    expect(lending.resolve("t1", null)).toBeNull();
  });

  test("the card's own worktree always wins over a lent one", () => {
    const lending = createWorktreeLending();
    lending.lend("t1", wt("lent"));
    expect(lending.resolve("t1", wt("own"))?.id).toBe("own");
  });
});

/**
 * The deadline against the REAL `bootPreview`: only spawn, readiness and the
 * owner probe are fake, so what is proven is that the abort reaches a process
 * the manager started, whether `live` holds it or not.
 */
describe("node proof deadline through the real preview manager", () => {
  type Proc = PreviewProcess & { pid: number; killed: boolean; cwd: string };

  function wired(repo: string, over: Partial<PreviewManagerDeps> = {}) {
    const lending = createWorktreeLending();
    const procs: Proc[] = [];
    const killed: { pid: number; checkoutAlive: boolean }[] = [];
    const registered: number[] = [];
    let nextPid = 5000;
    const pm = createPreviewManager({
      portRange: [3400, 3450],
      worktreeOf: (id) => lending.resolve(id, null),
      resolveCommand: () => ({ cmd: ["bun", "run", "dev"], deepLinkPath: "/" }),
      spawn: (_cmd, opts) => {
        const proc: Proc = { pid: nextPid++, killed: false, cwd: opts.cwd, alive() { return !this.killed; }, kill() { this.killed = true; } };
        procs.push(proc);
        return proc;
      },
      killTree: async (pid) => {
        const proc = procs.find((p) => p.pid === pid)!;
        killed.push({ pid, checkoutAlive: existsSync(proc.cwd) });
        proc.killed = true;
      },
      registerProcess: (e) => { if (e.pid) registered.push(e.pid); },
      probe: async () => true,
      screenshot: async () => true,
      setPreviewImage: () => {},
      currentOutputUrl: () => null,
      setOutputUrl: () => {},
      addReviewNote: () => {},
      mediaDir: tmpdir(),
      ensureMediaDir: () => {},
      portFree: async () => true,
      readyPollMs: 5,
      readyTimeoutMs: 10 * 60_000,
      ...over,
    });
    const h = harness(
      repo,
      {
        lend: lending.lend,
        prepare: (id, signal) => pm.prepareForReview(id, { signal }),
        abortSettled: (signal) => pm.abortSettled(signal),
        stopPreview: (id) => pm.teardown(id),
      },
      { proveTimeoutMs: 60 },
    );
    return { ...h, pm, procs, killed, registered };
  }

  test("A: the deadline falls while the process is born but not ready: it is killed before the checkout goes", async () => {
    const repo = plantedRepo(true);
    const w = wired(repo, { probe: async () => false });

    expect(await w.prove()).toBeNull();

    expect(w.procs).toHaveLength(1);
    expect(w.procs[0].killed).toBe(true);
    expect(w.killed).toEqual([{ pid: w.procs[0].pid, checkoutAlive: true }]);
    expect(existsSync(w.procs[0].cwd)).toBe(false);
    expect(w.registered).toEqual([]);
    expect(w.pm.list()).toEqual([]);
    expect(w.notes[0]).toContain("minuti");
  });

  test("B: the server would register after the deadline: it is killed and never lands in live", async () => {
    const repo = plantedRepo(true);
    let answer: (pid: number | null) => void = () => {};
    const w = wired(repo, {
      // The owner probe is the last await before `live.set`: it answers only after the deadline.
      listenerPid: () => new Promise((resolve) => { answer = resolve; }),
      processCwd: async () => null,
    });

    expect(await w.prove()).toBeNull();
    expect(w.procs[0].killed).toBe(true);
    expect(w.killed[0].checkoutAlive).toBe(true);
    answer(w.procs[0].pid);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(w.registered).toEqual([]);
    expect(w.pm.list()).toEqual([]);
  });

  test("the abandoned boot of an old proof never touches the newer proof of the same card", async () => {
    const repo = plantedRepo(true);
    let answerFirst: (pid: number | null) => void = () => {};
    let calls = 0;
    let newerAlive = null as boolean | null;
    let liveDuringNewer = -1;
    const w = wired(repo, {
      listenerPid: () => {
        calls += 1;
        if (calls === 1) return new Promise((resolve) => { answerFirst = resolve; });
        return Promise.resolve(null);
      },
      processCwd: async () => null,
      screenshot: async () => {
        // The newer proof is live: now the old boot wakes up past its deadline.
        answerFirst(w.procs[0].pid);
        await new Promise((resolve) => setTimeout(resolve, 20));
        newerAlive = w.procs[1].alive();
        liveDuringNewer = w.pm.list().length;
        return true;
      },
    });

    expect(await w.prove()).toBeNull();
    await w.prove();

    expect(w.procs).toHaveLength(2);
    expect(newerAlive).toBe(true);
    expect(liveDuringNewer).toBe(1);
    expect(w.killed.map((k) => k.pid)).toEqual([w.procs[0].pid, w.procs[1].pid]);
  });
});
