/**
 * @covers KANBAN-05
 * review_needs_commit gate on a board with no repo (card 2f09a07b): the attempt's worktree is
 * gone and there is nothing to commit, so the delivery goes to review; anything unlanded or
 * unmeasured is still refused. Every row the gate reads is written by its producer, from a
 * real git worktree: attempt store, git measure, delivery record, worktree store.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTasksRouter } from "../../server/routes/tasks";
import { freshDb, makeCtx, call } from "../../server/routes/tasks-test-support";
import { attemptsLeftNothing, hasBranchAttempt, releasedDeliverySafe } from "../../server/boot/released-delivery";
import { worktreeDiffStat } from "../../server/services/branch-status";
import { worktreeDirtProbe } from "../../server/services/task-automerge";
import { deliveryPointer, resolveMainRef } from "../../server/services/own-commits";
import { createTaskAttemptStore } from "../../server/services/task-attempts";
import { resolveDeliveryReference } from "../../server/services/task-delivery-reference";
import { createWorktreeOfTask } from "../../server/services/task-worktree";
import { createTaskService } from "../../server/services/tasks";
import { createWorktreeStore } from "../../server/services/worktree-store";
import { gitEnv } from "../setup/bun-test-preload";

const BRANCH = "topics/modest-fin";
let root: string;
let repo: string;
let checkout: string;

function git(cwd: string, ...args: string[]): void {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${new TextDecoder().decode(r.stderr)}`);
}

function commit(cwd: string, file: string, body: string): void {
  writeFileSync(join(cwd, file), body);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", file);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "review-empty-"));
  repo = join(root, "repo");
  checkout = join(root, "modest-fin");
  git(root, "init", "-q", "-b", "main", "repo");
  git(repo, "config", "user.email", "t@t.t");
  git(repo, "config", "user.name", "t");
  commit(repo, "base.txt", "base\n");
  git(repo, "worktree", "add", "-q", "-b", BRANCH, checkout, "main");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

interface Round {
  /** What the agent does in the worktree before its turn ends. */
  work?: () => void;
  /** false = the attempt is closed without the git measure (a launch that threw). */
  measured?: boolean;
  /** The checkout is removed from disk but its row stays in `worktrees`. */
  rowLeft?: boolean;
  /** Keep the attempt's own commit column empty: only the card records the commit. */
  onlyDeliveryCommit?: boolean;
}

async function patchWithoutRepo(round: Round = {}) {
  const db = freshDb();
  db.run(`CREATE TABLE worktrees (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, branch_name TEXT, base_ref TEXT,
    mode TEXT NOT NULL, abs_path TEXT NOT NULL UNIQUE, is_pushed INTEGER NOT NULL DEFAULT 0,
    branch_renamed INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, error_message TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  )`);
  const worktrees = createWorktreeStore(db);
  const attempts = createTaskAttemptStore(db);
  const worktreeOfTask = createWorktreeOfTask({
    task: () => null,
    topicWorktreeId: () => null,
    worktree: (id) => worktrees.get(id),
    lastAttemptWorktreeId: (taskId) => attempts.list(taskId).findLast((a) => a.worktreeId)?.worktreeId,
    localMachineId: () => "local",
  });
  const nothingLeft = (taskId: string) => attemptsLeftNothing(
    { db, worktreeExists: (id) => !!worktrees.get(id), localMachineId: () => "local" }, taskId);
  const router = createTasksRouter(makeCtx(db, []), undefined, {
    taskWorktreeDirtProbe: async (taskId: string) => {
      const wt = worktreeOfTask(taskId);
      return wt ? worktreeDirtProbe(wt.absPath) : null;
    },
    taskHasBranchAttempt: (taskId: string) => hasBranchAttempt(db, taskId),
    taskReleasedDeliverySafe: (taskId: string) => releasedDeliverySafe({
      repoPath: null,
      delivery: null,
      commitIsAncestor: async () => null,
      branchIsMerged: async () => false,
      listWorktrees: async () => null,
      dirtProbe: async () => ({ ok: false, paths: [] }),
      nothingToDeliver: () => nothingLeft(taskId),
    }),
  } as any);
  const t = await (await call(router, "POST", "/api/sessions/s1/tasks", { text: "x" }))!.json();

  const wt = worktrees.create({
    projectId: "p1", name: "modest-fin", branchName: BRANCH, baseRef: "main", mode: "branch", absPath: checkout,
  });
  const attempt = attempts.create({ taskId: t.id, idx: 1 });
  attempts.bind(attempt.id, { worktreeId: wt.id, branch: BRANCH });
  round.work?.();
  const stats = round.measured === false ? null : await worktreeDiffStat(checkout, { branch: BRANCH });
  attempts.finish(attempt.id, {
    state: "delivered",
    commit: round.onlyDeliveryCommit ? null : stats?.commit,
    filesChanged: round.onlyDeliveryCommit ? 0 : stats?.filesChanged,
  });
  if (round.measured !== false) {
    const ref = await resolveDeliveryReference(
      { resolveMainRef, deliveryPointer, worktreeDiffStat, cardOwnBranches: () => [] },
      { repoPath: repo, branch: BRANCH, worktreePath: checkout }, t.id,
    );
    createTaskService(db).recordDelivery({
      taskId: t.id,
      branch: ref!.branch,
      commit: ref!.commit,
      stat: { filesChanged: ref!.filesChanged!, insertions: ref!.insertions!, deletions: ref!.deletions! },
    });
  }
  git(repo, "worktree", "remove", "--force", checkout);
  if (!round.rowLeft) worktrees.delete(wt.id);

  await call(router, "POST", `/api/sessions/s1/tasks/${t.id}/comments`, { content: "done" });
  const res = (await call(router, "PATCH", `/api/sessions/s1/tasks/${t.id}`, { status: "review", summary: "s" }))!;
  const rows = {
    attempt: attempts.get(attempt.id)!,
    card: db.query("SELECT delivery_commit AS c, delivery_files_changed AS f FROM tasks WHERE id = ?")
      .get(t.id) as { c: string | null; f: number | null },
  };
  return { res, rows, nothingLeft: nothingLeft(t.id) };
}

describe("board with no repo, released worktree", () => {
  test("0 files changed and no commit: review accepted", async () => {
    const { res, rows, nothingLeft } = await patchWithoutRepo();
    expect(nothingLeft).toBe(true);
    expect(rows.attempt).toMatchObject({ commit: null, filesChanged: 0 });
    expect(rows.card).toEqual({ c: null, f: 0 });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("review");
  });

  const cases: Array<[string, Round]> = [
    ["an unlanded attempt commit", { work: () => commit(checkout, "work.txt", "work\n") }],
    ["a commit with no net file change", { work: () => git(checkout, "commit", "-q", "--allow-empty", "-m", "empty") }],
    ["an unlanded delivery commit", { work: () => commit(checkout, "work.txt", "work\n"), onlyDeliveryCommit: true }],
    ["an attempt never measured", { measured: false }],
    ["the worktree still registered", { rowLeft: true }],
  ];
  for (const [label, round] of cases) {
    test(`${label}: 409 review_needs_commit`, async () => {
      const { res, nothingLeft } = await patchWithoutRepo(round);
      expect(nothingLeft).toBe(false);
      expect(res.status).toBe(409);
      expect((await res.json()).code).toBe("review_needs_commit");
    });
  }
});
