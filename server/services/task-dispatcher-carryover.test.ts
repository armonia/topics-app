/**
 * Reproduces the loop measured in late 2026-11: the card is requeued after a
 * commit and every relaunch opened a worktree from scratch. Before: N launches
 * = N fresh worktrees; after: N launches = 1 worktree, carried over.
 *
 * @covers KANBAN-07
 * @covers WORKTREE-09
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createTaskAttemptStore } from "./task-attempts";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  carryOverKickoffNote, freshStartKickoffNote, liveAttemptSession, mergeConflictNote, previousAttemptWithWorktree, probeResumeGit,
  releaseDeferredWorktree, resolveCarriedWorktree,
} from "./task-dispatcher-carryover";

function store() {
  const db = new Database(":memory:");
  db.run(`CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, idx INTEGER NOT NULL, topic_id TEXT,
    worktree_id TEXT, branch TEXT, model TEXT, state TEXT NOT NULL DEFAULT 'running', commit_sha TEXT, files_changed INTEGER,
    insertions INTEGER, deletions INTEGER, summary TEXT, error TEXT, agent_ms INTEGER NOT NULL DEFAULT 0,
    agent_tokens INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, ended_at TEXT, selected_at TEXT, UNIQUE (task_id, idx))`);
  return createTaskAttemptStore(db);
}

/** N launches in a row against a fake worktree manager. */
async function relaunch(n: number, carry: boolean, opts: { prunedBetween?: boolean } = {}) {
  const attempts = store();
  const live = new Map<string, string>();
  const created: Array<{ baseBranch?: string }> = [];
  const createWorktree = async (_p: string, o?: { baseBranch?: string }) => {
    created.push(o ?? {});
    const id = `wt-${created.length}`;
    live.set(id, `topics/branch-${created.length}`);
    return id;
  };
  for (let i = 1; i <= n; i++) {
    const wt = carry
      ? (await resolveCarriedWorktree({
        taskId: "t", projectStoreId: "p", attempts, createWorktree, worktreeBranch: (id) => live.get(id) ?? null,
        // Fake manager: the branch always passes; a pruned worktree reads as gone.
        resumeProbe: ({ worktreeId }) => ({ pendingOp: null, landed: false, base: "main", worktreeGone: !worktreeId || !live.has(worktreeId) }),
      })).worktreeId
      : await createWorktree("p");
    const a = attempts.create({ taskId: "t", idx: i, model: null });
    attempts.bind(a.id, { worktreeId: wt, branch: live.get(wt) ?? null });
    attempts.finish(a.id, { state: "delivered" });
    if (opts.prunedBetween) live.delete(wt);
  }
  return { created, attempts };
}

describe("a new attempt starts from the previous one", () => {
  test("before: every relaunch opened a fresh worktree from main", async () => {
    const { created } = await relaunch(9, false);
    expect(created.length).toBe(9);
  });

  test("after: nine relaunches share one worktree", async () => {
    const { created, attempts } = await relaunch(9, true);
    expect(created.length).toBe(1);
    expect(new Set(attempts.list("t").map((a) => a.worktreeId)).size).toBe(1);
  });

  test("a pruned worktree is not resumed: every relaunch starts fresh from the card's base", async () => {
    const { created } = await relaunch(3, true, { prunedBetween: true });
    expect(created).toEqual([{}, {}, {}]);
  });

  test("a vanished branch falls back to a fresh worktree", async () => {
    const attempts = store();
    const a = attempts.create({ taskId: "t", idx: 1, model: null });
    attempts.bind(a.id, { worktreeId: "gone", branch: "topics/gone" });
    let calls = 0;
    const r = await resolveCarriedWorktree({
      taskId: "t", projectStoreId: "p", attempts, worktreeBranch: () => null,
      resumeProbe: () => ({ pendingOp: null, landed: false, base: "main", worktreeGone: true }),
      createWorktree: async () => { calls++; return "fresh"; },
    });
    expect(r).toMatchObject({ worktreeId: "fresh", carriedBranch: null, reused: false });
    expect(r.freshReason).toContain("`topics/gone`");
    expect(calls).toBe(1);
  });

  test("a discarded fan-out loser is never picked up", () => {
    const attempts = store();
    const a = attempts.create({ taskId: "t", idx: 1, model: null });
    attempts.bind(a.id, { worktreeId: "w1" });
    const b = attempts.create({ taskId: "t", idx: 2, model: null });
    attempts.bind(b.id, { worktreeId: "w2" });
    attempts.select("t", a.id);
    expect(previousAttemptWithWorktree(attempts.list("t"))?.worktreeId).toBe("w1");
  });
});

describe("no second attempt while one is alive", () => {
  test("a running attempt with a busy session blocks the launch", () => {
    const attempts = store();
    const a = attempts.create({ taskId: "t", idx: 1, model: null });
    attempts.bind(a.id, { topicId: "abcdef12-rest" });
    expect(liveAttemptSession(attempts.list("t"), (k) => k === "topic:abcdef12")).toBe("topic:abcdef12");
    expect(liveAttemptSession(attempts.list("t"), () => false)).toBeNull();
    attempts.finish(a.id, { state: "delivered" });
    expect(liveAttemptSession(attempts.list("t"), () => true)).toBeNull();
  });
});

// A real repo with a real (bare) origin, and the previous attempt's worktree on branch `topics/prev`.
function gitRepo() {
  const root = mkdtempSync(join(tmpdir(), "carryover-"));
  const origin = join(root, "origin.git");
  const repo = join(root, "repo");
  const wt = join(root, "wt");
  const run = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0 && args[0] !== "rebase") throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
    return r.stdout.toString();
  };
  mkdirSync(repo, { recursive: true });
  run(root, "init", "-q", "--bare", "-b", "main", origin);
  run(repo, "init", "-q", "-b", "main");
  run(repo, "remote", "add", "origin", origin);
  writeFileSync(join(repo, "f.txt"), "base\n");
  run(repo, "add", "."); run(repo, "commit", "-qm", "base");
  run(repo, "push", "-q", "origin", "main");
  run(repo, "fetch", "-q", "origin");
  run(repo, "worktree", "add", "-q", "-b", "topics/prev", wt);
  writeFileSync(join(wt, "f.txt"), "work\n");
  run(wt, "commit", "-qam", "work");
  return { root, origin, repo, wt, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function resumeWith(g: ReturnType<typeof gitRepo>, opts: { baseBranch?: string; recordedBase?: string; repoPath?: string } = {}) {
  const attempts = store();
  const a = attempts.create({ taskId: "t", idx: 1, model: null });
  attempts.bind(a.id, { worktreeId: "prev", branch: "topics/prev" });
  attempts.finish(a.id, { state: "delivered" });
  const created: Array<{ baseBranch?: string }> = [];
  const r = await resolveCarriedWorktree({
    taskId: "t", projectStoreId: "p", attempts, baseBranch: opts.baseBranch ?? "main",
    worktreeBranch: (id) => (id === "prev" ? "topics/prev" : null),
    createWorktree: async (_p, o) => { created.push(o ?? {}); return "fresh"; },
    resumeProbe: ({ branch, baseBranch }) => probeResumeGit({
      repoPath: opts.repoPath ?? g.repo, worktreePath: g.wt, branch, baseBranch, recordedBase: opts.recordedBase ?? "origin/main",
    }),
  });
  return { r, created };
}

describe("resume only a branch that is safe to resume", () => {
  test("valid resume: same base, not landed, no pending op → reuses the worktree", async () => {
    const g = gitRepo();
    try {
      const { r, created } = await resumeWith(g);
      expect(r).toMatchObject({ worktreeId: "prev", reused: true, carriedBranch: "topics/prev", freshReason: null });
      expect(created.length).toBe(0);
    } finally { g.cleanup(); }
  });

  test("branch already in main → from scratch, reason given", async () => {
    const g = gitRepo();
    try {
      // Landed on the real origin: only the fetch inside the probe can see it.
      g.run(g.repo, "push", "-q", "origin", "topics/prev:main");
      const { r, created } = await resumeWith(g);
      expect(r.reused).toBe(false);
      expect(r.carriedBranch).toBeNull();
      expect(r.freshReason).toContain("already in main");
      expect(created).toEqual([{ baseBranch: "main" }]);
    } finally { g.cleanup(); }
  });

  test("branch squash-landed (git cherry has no +) → from scratch", async () => {
    const g = gitRepo();
    try {
      // Same content on main with a different commit: `git cherry` sees it as applied.
      g.run(g.repo, "checkout", "-q", "-b", "squash", "main");
      writeFileSync(join(g.repo, "f.txt"), "work\n");
      g.run(g.repo, "commit", "-qam", "squash");
      g.run(g.repo, "push", "-q", "origin", "squash:main");
      const { r } = await resumeWith(g);
      expect(r.reused).toBe(false);
      expect(r.freshReason).toContain("already in main");
    } finally { g.cleanup(); }
  });

  test("rebase stopped halfway → from scratch", async () => {
    const g = gitRepo();
    try {
      g.run(g.repo, "checkout", "-q", "-b", "other", "main");
      writeFileSync(join(g.repo, "f.txt"), "conflict\n");
      g.run(g.repo, "commit", "-qam", "other");
      g.run(g.wt, "rebase", "other"); // conflict: the rebase stops halfway
      const { r } = await resumeWith(g);
      expect(r.reused).toBe(false);
      expect(r.freshReason).toContain("interrupted rebase");
    } finally { g.cleanup(); }
  });

  test("different base than the card's → from scratch", async () => {
    const g = gitRepo();
    try {
      const { r, created } = await resumeWith(g, { baseBranch: "release", recordedBase: "origin/main" });
      expect(r.reused).toBe(false);
      expect(r.freshReason).toContain("based on main");
      expect(created).toEqual([{ baseBranch: "release" }]);
    } finally { g.cleanup(); }
  });

  test("the note lists uncommitted changes of a reused worktree", async () => {
    const g = gitRepo();
    try {
      writeFileSync(join(g.wt, "new.txt"), "dirty\n");
      const { r } = await resumeWith(g);
      expect(r.reused).toBe(true);
      const note = carryOverKickoffNote(r.carriedBranch!, r.uncommitted);
      expect(note).toContain("git status --short");
      expect(note).toContain("?? new.txt");
    } finally { g.cleanup(); }
  });
});

describe("fail-closed: when in doubt, from scratch", () => {
  test("worktree directory gone with an unpushed local commit → from scratch, reason names the branch, branch untouched", async () => {
    const g = gitRepo();
    try {
      // topics/prev has a commit that was never pushed: only the local branch has it.
      const tip = g.run(g.repo, "rev-parse", "topics/prev").trim();
      rmSync(g.wt, { recursive: true, force: true });
      const { r, created } = await resumeWith(g);
      expect(r).toMatchObject({ worktreeId: "fresh", reused: false, carriedBranch: null });
      expect(created).toEqual([{ baseBranch: "main" }]);
      expect(r.freshReason).toContain("previous worktree folder is gone");
      expect(r.freshReason).toContain("`topics/prev`");
      expect(r.freshReason).toContain("git log main..topics/prev");
      expect(g.run(g.repo, "rev-parse", "topics/prev").trim()).toBe(tip);
      expect(g.run(g.repo, "log", "-1", "--format=%s", "topics/prev").trim()).toBe("work");
    } finally { g.cleanup(); }
  });

  test("worktree directory gone and branch already in main → from scratch, not reborn", async () => {
    const g = gitRepo();
    try {
      rmSync(g.wt, { recursive: true, force: true });
      g.run(g.repo, "push", "-q", "origin", "topics/prev:main");
      const { r, created } = await resumeWith(g);
      expect(r.reused).toBe(false);
      expect(r.carriedBranch).toBeNull();
      expect(r.freshReason).toContain("already in main");
      expect(created).toEqual([{ baseBranch: "main" }]);
    } finally { g.cleanup(); }
  });

  test("a git check that fails → from scratch", async () => {
    const g = gitRepo();
    try {
      // The repo path is not a git repo: every check in it fails.
      const notRepo = join(g.root, "not-a-repo");
      mkdirSync(notRepo);
      const { r, created } = await resumeWith(g, { repoPath: notRepo });
      expect(r.reused).toBe(false);
      expect(r.carriedBranch).toBeNull();
      expect(r.freshReason).toContain("checks on the previous branch failed");
      expect(created).toEqual([{ baseBranch: "main" }]);
    } finally { g.cleanup(); }
  });

  test("a probe that throws → from scratch", async () => {
    const attempts = store();
    const a = attempts.create({ taskId: "t", idx: 1, model: null });
    attempts.bind(a.id, { worktreeId: "prev", branch: "topics/prev" });
    const r = await resolveCarriedWorktree({
      taskId: "t", projectStoreId: "p", attempts, worktreeBranch: () => "topics/prev",
      createWorktree: async () => "fresh", resumeProbe: () => { throw new Error("boom"); },
    });
    expect(r).toMatchObject({ worktreeId: "fresh", reused: false, carriedBranch: null });
    expect(r.freshReason).toBeTruthy();
  });

  test("git fetch origin <base> fails → from scratch", async () => {
    const g = gitRepo();
    try {
      rmSync(g.origin, { recursive: true, force: true });
      const { r, created } = await resumeWith(g);
      expect(r.reused).toBe(false);
      expect(r.freshReason).toContain("git fetch origin main failed");
      expect(created).toEqual([{ baseBranch: "main" }]);
    } finally { g.cleanup(); }
  });

  test("branch in main with uncommitted changes → from scratch, old worktree untouched, note cites path and status", async () => {
    const g = gitRepo();
    try {
      g.run(g.repo, "push", "-q", "origin", "topics/prev:main");
      writeFileSync(join(g.wt, "new.txt"), "dirty\n");
      const before = g.run(g.wt, "status", "--short");
      const { r, created } = await resumeWith(g);
      expect(r.reused).toBe(false);
      expect(r.carriedBranch).toBeNull();
      expect(created).toEqual([{ baseBranch: "main" }]);
      expect(existsSync(join(g.wt, "new.txt"))).toBe(true);
      expect(g.run(g.wt, "status", "--short")).toBe(before);
      const note = freshStartKickoffNote(r.freshReason!);
      expect(note).toContain(g.wt);
      expect(note).toContain("?? new.txt");
    } finally { g.cleanup(); }
  });

  test("base recorded as a sha or an attempt branch (a node's lossless restart) → the attempt is resumed, not restarted", async () => {
    const g = gitRepo();
    try {
      const sha = g.run(g.repo, "rev-parse", "main").trim();
      for (const recordedBase of [sha, "topics/other"]) {
        const { r, created } = await resumeWith(g, { recordedBase });
        expect(r.freshReason).toBeNull();
        expect(r.reused).toBe(true);
        expect(created).toEqual([]);
      }
    } finally { g.cleanup(); }
  });

  test("base recorded as a sha but the branch was born from ANOTHER branch → from scratch", async () => {
    const g = gitRepo();
    try {
      g.run(g.repo, "branch", "feature-x", "topics/prev");
      g.run(g.repo, "worktree", "add", "-q", "-b", "topics/child", join(g.root, "wt2"), "feature-x");
      const sha = g.run(g.repo, "rev-parse", "main").trim();
      const attempts = store();
      const a = attempts.create({ taskId: "t", idx: 1, model: null });
      attempts.bind(a.id, { worktreeId: "prev", branch: "topics/child" });
      attempts.finish(a.id, { state: "delivered" });
      const r = await resolveCarriedWorktree({
        taskId: "t", projectStoreId: "p", attempts, baseBranch: "main",
        worktreeBranch: () => "topics/child",
        createWorktree: async () => "fresh",
        resumeProbe: ({ branch, baseBranch }) => probeResumeGit({ repoPath: g.repo, worktreePath: join(g.root, "wt2"), branch, baseBranch, recordedBase: sha }),
      });
      expect(r.reused).toBe(false);
      expect(r.freshReason).toContain("not a known branch");
    } finally { g.cleanup(); }
  });
});

describe("a deferred launch", () => {
  test("leaves a reused worktree intact", async () => {
    const cleaned: string[] = [];
    await releaseDeferredWorktree({ worktreeId: "prev", carriedBranch: "topics/prev", reused: true }, async (id) => { cleaned.push(id); });
    expect(cleaned).toEqual([]);
  });

  test("still cleans a worktree born for this launch", async () => {
    const cleaned: string[] = [];
    await releaseDeferredWorktree({ worktreeId: "fresh", carriedBranch: null, reused: false }, async (id) => { cleaned.push(id); });
    expect(cleaned).toEqual(["fresh"]);
  });
});

// The measured loop of 2026-12-13: the GC freed the folder AND its `worktrees` row between two
// turns, the branch stayed with its commits, and every relaunch restarted from main.
describe("row and folder gone, branch alive: the card gets its own branch back", () => {
  type Extra = { landing?: { landingState?: string | null; landIntent?: string | null }; mergeConflict?: string[]; branch?: string };
  async function rowGone(g: ReturnType<typeof gitRepo>, extra: Extra = {}) {
    const attempts = store();
    const a = attempts.create({ taskId: "t", idx: 1, model: null });
    attempts.bind(a.id, { worktreeId: "prev", branch: extra.branch ?? "topics/prev" });
    attempts.finish(a.id, { state: "delivered" });
    const created: unknown[] = [];
    const revived: Array<{ branch: string; baseBranch: string }> = [];
    const r = await resolveCarriedWorktree({
      taskId: "t", projectStoreId: "p", attempts, baseBranch: "main", landing: extra.landing,
      worktreeBranch: () => null, // the row is gone
      createWorktree: async (_p, o) => { created.push(o ?? {}); return "fresh"; },
      reviveWorktree: async (_p, branch, o) => {
        revived.push({ branch, baseBranch: o.baseBranch });
        return { worktreeId: "revived", mergeConflict: extra.mergeConflict ?? [] };
      },
      // What the boot wiring passes when the row is missing: no path, no recorded base.
      resumeProbe: ({ branch, baseBranch }) => probeResumeGit({ repoPath: g.repo, worktreePath: null, branch, baseBranch, recordedBase: null }),
    });
    return { r, created, revived };
  }
  function dropFolder(g: ReturnType<typeof gitRepo>) {
    rmSync(g.wt, { recursive: true, force: true });
    g.run(g.repo, "worktree", "prune");
  }

  test("missing row + live unlanded branch → resumed on that branch, not from main", async () => {
    const g = gitRepo();
    try {
      dropFolder(g);
      const { r, created, revived } = await rowGone(g);
      expect(r).toMatchObject({ worktreeId: "revived", carriedBranch: "topics/prev", revived: true, freshReason: null });
      expect(revived).toEqual([{ branch: "topics/prev", baseBranch: "main" }]);
      expect(created.length).toBe(0);
    } finally { g.cleanup(); }
  });

  test("missing row + branch already landed → fresh", async () => {
    const g = gitRepo();
    try {
      dropFolder(g);
      g.run(g.repo, "push", "-q", "origin", "topics/prev:main");
      const { r, revived } = await rowGone(g);
      expect(r).toMatchObject({ worktreeId: "fresh", carriedBranch: null });
      expect(r.freshReason).toContain("already in main");
      expect(revived.length).toBe(0);
    } finally { g.cleanup(); }
  });

  test("missing row + branch deleted → fresh", async () => {
    const g = gitRepo();
    try {
      dropFolder(g);
      g.run(g.repo, "branch", "-D", "topics/prev");
      const { r, revived } = await rowGone(g);
      expect(r).toMatchObject({ worktreeId: "fresh", carriedBranch: null });
      expect(r.freshReason).toContain("not found");
      expect(revived.length).toBe(0);
    } finally { g.cleanup(); }
  });

  test("a revive that fails falls back to fresh with the branch named", async () => {
    const g = gitRepo();
    try {
      dropFolder(g);
      const attempts = store();
      const a = attempts.create({ taskId: "t", idx: 1, model: null });
      attempts.bind(a.id, { worktreeId: "prev", branch: "topics/prev" });
      const r = await resolveCarriedWorktree({
        taskId: "t", projectStoreId: "p", attempts, worktreeBranch: () => null,
        createWorktree: async () => "fresh",
        reviveWorktree: async () => { throw new Error("boom"); },
        resumeProbe: ({ branch, baseBranch }) => probeResumeGit({ repoPath: g.repo, worktreePath: null, branch, baseBranch, recordedBase: null }),
      });
      expect(r).toMatchObject({ worktreeId: "fresh", carriedBranch: null });
      expect(r.freshReason).toContain("`topics/prev`");
      expect(r.cardNote, "the person is told on the card").toContain("`topics/prev`");
    } finally { g.cleanup(); }
  });

  test("a revived branch whose base merge conflicted carries the files, and the note says so", async () => {
    const g = gitRepo();
    try {
      dropFolder(g);
      const { r } = await rowGone(g, { mergeConflict: ["f.txt"] });
      expect(r).toMatchObject({ revived: true, carriedBranch: "topics/prev", mergeConflict: ["f.txt"] });
      const note = mergeConflictNote("topics/prev", "main", r.mergeConflict!);
      expect(note).toContain("Ripreso il tuo ramo `topics/prev`");
      expect(note).toContain("conflitto in `f.txt`, fondi tu");
    } finally { g.cleanup(); }
  });

  test("missing row + branch born from ANOTHER branch → not read as born from main: fresh", async () => {
    const g = gitRepo();
    try {
      dropFolder(g);
      // `feature` is a branch main does not have; `child` is born from it.
      g.run(g.repo, "branch", "feature", "topics/prev");
      g.run(g.repo, "checkout", "-q", "-b", "child", "feature");
      writeFileSync(join(g.repo, "c.txt"), "child\n");
      g.run(g.repo, "add", "."); g.run(g.repo, "commit", "-qm", "child");
      g.run(g.repo, "checkout", "-q", "main");
      g.run(g.repo, "branch", "-D", "topics/prev");
      const { r, revived } = await rowGone(g, { branch: "child" });
      expect(r).toMatchObject({ worktreeId: "fresh", carriedBranch: null });
      expect(r.freshReason).toContain("base is not a known branch");
      expect(revived.length).toBe(0);
    } finally { g.cleanup(); }
  });

  test("a 3-commit branch squash-landed as one commit → landed, fresh", async () => {
    const g = gitRepo();
    try {
      writeFileSync(join(g.wt, "a.txt"), "a\n"); g.run(g.wt, "add", "."); g.run(g.wt, "commit", "-qm", "a");
      writeFileSync(join(g.wt, "f.txt"), "work2\n"); g.run(g.wt, "commit", "-qam", "f again");
      dropFolder(g);
      g.run(g.repo, "checkout", "-q", "-b", "squash", "main");
      g.run(g.repo, "merge", "-q", "--squash", "topics/prev");
      g.run(g.repo, "commit", "-qm", "squash of 3");
      g.run(g.repo, "push", "-q", "origin", "squash:main");
      g.run(g.repo, "checkout", "-q", "main");
      g.run(g.repo, "branch", "-D", "squash");
      const { r, revived } = await rowGone(g);
      expect(r.carriedBranch).toBeNull();
      expect(r.freshReason).toContain("already in main");
      expect(revived.length).toBe(0);
    } finally { g.cleanup(); }
  });

  test("a card with a queued land, or already landed, is never resumed", async () => {
    const g = gitRepo();
    try {
      dropFolder(g);
      const queued = await rowGone(g, { landing: { landIntent: "auto" } });
      expect(queued.r.carriedBranch).toBeNull();
      expect(queued.r.freshReason).toContain("land of this card is queued");
      expect(queued.revived.length).toBe(0);
      const landed = await rowGone(g, { landing: { landingState: "landed" } });
      expect(landed.r.freshReason).toContain("already landed");
    } finally { g.cleanup(); }
  });

  test("a deferred launch never cleans a revived worktree", async () => {
    let cleaned = 0;
    await releaseDeferredWorktree({ worktreeId: "w", carriedBranch: "b", reused: false, revived: true }, async () => { cleaned++; });
    expect(cleaned).toBe(0);
  });
});

describe("a recorded base that is a sha or a carried ref is verified, not ignored", () => {
  const probe = (g: ReturnType<typeof gitRepo>, recordedBase: string) =>
    probeResumeGit({ repoPath: g.repo, worktreePath: g.wt, branch: "topics/prev", baseBranch: "main", recordedBase });

  test("the sha of main's tip (node form) resumes", async () => {
    const g = gitRepo();
    try {
      const sha = g.run(g.repo, "rev-parse", "origin/main").trim();
      expect((await probe(g, sha)).base).toBe("main");
    } finally { g.cleanup(); }
  });

  test("a sha main does not have (branch born from a deleted feature branch) is not resumed", async () => {
    const g = gitRepo();
    try {
      g.run(g.repo, "checkout", "-q", "-b", "feature-x", "origin/main");
      writeFileSync(join(g.repo, "g.txt"), "x\n");
      g.run(g.repo, "add", "."); g.run(g.repo, "commit", "-qm", "feat");
      const featSha = g.run(g.repo, "rev-parse", "HEAD").trim();
      g.run(g.repo, "checkout", "-q", "main");
      expect((await probe(g, featSha)).base).toBeNull();
    } finally { g.cleanup(); }
  });

  test("a sha that does not exist is not resumed", async () => {
    const g = gitRepo();
    try {
      expect((await probe(g, "deadbeefdeadbeef")).base).toBeNull();
    } finally { g.cleanup(); }
  });

  test("a refs/topics/carried base is derived from git like a sha", async () => {
    const g = gitRepo();
    try {
      g.run(g.repo, "update-ref", "refs/topics/carried/x", "origin/main");
      expect((await probe(g, "refs/topics/carried/x")).base).toBe("main");
    } finally { g.cleanup(); }
  });
});
