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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  carryOverKickoffNote, liveAttemptSession, previousAttemptWithWorktree, probeResumeGit,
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
      ? (await resolveCarriedWorktree({ taskId: "t", projectStoreId: "p", attempts, createWorktree, worktreeBranch: (id) => live.get(id) ?? null })).worktreeId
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

  test("a pruned worktree is reborn from the previous branch, not from main", async () => {
    const { created } = await relaunch(3, true, { prunedBetween: true });
    expect(created).toEqual([{}, { baseBranch: "topics/branch-1" }, { baseBranch: "topics/branch-2" }]);
  });

  test("a vanished branch falls back to a fresh worktree", async () => {
    const attempts = store();
    const a = attempts.create({ taskId: "t", idx: 1, model: null });
    attempts.bind(a.id, { worktreeId: "gone", branch: "topics/gone" });
    let calls = 0;
    const r = await resolveCarriedWorktree({
      taskId: "t", projectStoreId: "p", attempts, worktreeBranch: () => null,
      createWorktree: async (_p, o) => { calls++; if (o?.baseBranch === "topics/gone") throw new Error("no branch"); return "fresh"; },
    });
    expect(r).toMatchObject({ worktreeId: "fresh", carriedBranch: null, reused: false });
    expect(calls).toBe(2);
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

// A real repo with origin/main, and the previous attempt's worktree on branch `topics/prev`.
function gitRepo() {
  const root = mkdtempSync(join(tmpdir(), "carryover-"));
  const repo = join(root, "repo");
  const wt = join(root, "wt");
  const run = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0 && args[0] !== "rebase") throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  mkdirSync(repo, { recursive: true });
  run(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "f.txt"), "base\n");
  run(repo, "add", "."); run(repo, "commit", "-qm", "base");
  run(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  run(repo, "worktree", "add", "-q", "-b", "topics/prev", wt);
  writeFileSync(join(wt, "f.txt"), "work\n");
  run(wt, "commit", "-qam", "work");
  return { repo, wt, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

async function resumeWith(g: ReturnType<typeof gitRepo>, opts: { baseBranch?: string; recordedBase?: string } = {}) {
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
      repoPath: g.repo, worktreePath: g.wt, branch, baseBranch, recordedBase: opts.recordedBase ?? "origin/main",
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
      g.run(g.repo, "update-ref", "refs/remotes/origin/main", "topics/prev");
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
      g.run(g.repo, "update-ref", "refs/remotes/origin/main", "squash");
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
