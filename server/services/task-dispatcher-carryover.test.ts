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
import { liveAttemptSession, previousAttemptWithWorktree, resolveCarriedWorktree } from "./task-dispatcher-carryover";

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
    expect(r).toEqual({ worktreeId: "fresh", carriedBranch: null, reused: false });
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
