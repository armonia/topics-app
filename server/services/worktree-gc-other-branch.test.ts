/**
 * A FOLDER ON ANOTHER BRANCH THAN ITS ROW'S, THROUGH THE RUNNER, ON REAL GIT.
 *
 * 23/12: some 15 finished checkouts (about 5.7 GB) stayed for good because
 * somebody had switched the folder to another local branch. The GC read the
 * commits under HEAD as "only in this folder", which holds for a detached HEAD
 * and not for a branch: the repository keeps the branch when the folder goes.
 *
 * What has to hold: such a folder goes, with its branch alive and its tip under
 * an archive ref; a detached HEAD, unsaved files, a ref that cannot be written,
 * a live session or an open card keep it.
 *
 * @covers WORKTREE-10
 * @covers WORKTREE-11
 */
import { fakeTrash } from "../../tests/helpers/fake-trash";
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskService, type TaskService } from "./tasks";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";
import { createWorktreeGcRunner, type WorktreeGcDeps } from "./worktree-gc-runner";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const OTHER = "fix/other-work";

function git(cwd: string, ...args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim() };
}

function freshDb(): Database {
  const db = new Database(":memory:");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, effort TEXT, session_key TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER NOT NULL DEFAULT 1)");
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  db.run(TASK_LABELS_DDL);
  db.run("CREATE TABLE board_settings (project_id TEXT PRIMARY KEY, dispatch_retry_cap INTEGER)");
  db.run("CREATE TABLE messages (session_key TEXT, timestamp TEXT)");
  db.run(`CREATE TABLE task_comments (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user',
    content TEXT NOT NULL, mentions TEXT, media TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'comment', message_id TEXT
  )`);
  return db;
}

type Row = { id: string; projectId: string; absPath: string; branchName: string; mode: "branch"; status: "ready"; createdAt: string };

describe("a finished checkout whose folder sits on another branch", () => {
  let root: string, repo: string, db: Database, svc: TaskService;
  let rows: Map<string, Row>;
  let live: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gc-other-"));
    repo = join(root, "repo");
    rows = new Map();
    live = [];
    db = freshDb();
    let n = 0;
    svc = createTaskService(db, { now: () => new Date().toISOString(), uuid: () => `id-${++n}` });
    expect(git(root, "init", "-q", "-b", "main", "repo").code).toBe(0);
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    commit(repo, "base.txt");
  });
  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function commit(cwd: string, file: string): string {
    writeFileSync(join(cwd, file), `${file}\n`);
    git(cwd, "add", "-A");
    expect(git(cwd, "commit", "-q", "-m", `add ${file}`).code).toBe(0);
    return git(cwd, "rev-parse", "HEAD").out;
  }

  /** A row on `topics/own` whose folder then moved to `OTHER` (or to a detached HEAD), with a commit main lacks. */
  function moved(opts: { detached?: boolean; storedGone?: boolean } = {}): { row: Row; tip: string } {
    const absPath = join(root, "wt");
    expect(git(repo, "worktree", "add", "-q", "-b", "topics/own", absPath, "main").code).toBe(0);
    expect(git(absPath, "switch", "-q", ...(opts.detached ? ["--detach"] : ["-c", OTHER])).code).toBe(0);
    const tip = commit(absPath, "work.txt");
    if (opts.storedGone) expect(git(repo, "branch", "-D", "topics/own").code).toBe(0);
    const row: Row = { id: "wt-1", projectId: "p", absPath, branchName: "topics/own", mode: "branch", status: "ready", createdAt: "2026-12-01T00:00:00Z" };
    rows.set(row.id, row);
    return { row, tip };
  }

  function bindCard(row: Row, status: "done" | "review" | "in_progress"): string {
    db.run("INSERT INTO topics (id, session_key, worktree_id) VALUES ('topic-1', 'topic:topic-1', ?)", [row.id]);
    const t = svc.create({ projectId: "board", text: "card", status: "todo" });
    db.prepare("UPDATE tasks SET status = ?, assigned_topic_id = 'topic-1' WHERE id = ?").run(status, t.id);
    return t.id;
  }

  /** `refuseRemoval` makes the manager fail after the GC has already pinned. */
  function runner(over: Partial<WorktreeGcDeps> = {}, refuseRemoval: () => boolean = () => false) {
    return createWorktreeGcRunner({
      db,
      worktreeStore: { list: () => [...rows.values()] },
      trash: fakeTrash,
      worktreeManager: {
        delete: async (id, opts) => {
          const row = rows.get(id);
          if (!row || refuseRemoval()) return false;
          if (git(repo, "worktree", "remove", "--force", row.absPath).code !== 0) return false;
          if (opts?.deleteBranch !== false) git(repo, "branch", "-D", row.branchName);
          return rows.delete(id);
        },
      },
      projectStore: { get: () => ({ path: repo }) },
      getTopicBySessionKey: () => null,
      resolveTopicCwd: () => null,
      svc,
      broadcast: () => {},
      isInFlight: () => false,
      worktreeOfTask: () => null,
      deliveryIsOnMain: async () => null,
      previewList: () => [],
      previewTeardown: async () => {},
      readProcesses: async () => [],
      liveCwds: () => live,
      settings: () => ({ abandonDays: 7, gcForeign: "off", maxPerProject: 50 }),
      ...over,
    });
  }

  const custody = () => git(repo, "for-each-ref", "--format=%(objectname)", "refs/topics/archive/custody/").out;
  function expectFreed(row: Row, tip: string): void {
    expect(existsSync(row.absPath)).toBe(false);
    expect(rows.size).toBe(0);
    expect(git(repo, "rev-parse", "--verify", `refs/heads/${OTHER}`).out).toBe(tip);
    expect(custody()).toBe(tip);
  }
  function expectKept(row: Row, tip: string): void {
    expect(existsSync(join(row.absPath, "work.txt"))).toBe(true);
    expect(rows.size).toBe(1);
    expect(git(row.absPath, "rev-parse", "HEAD").out).toBe(tip);
  }

  for (const storedGone of [false, true]) {
    const label = storedGone ? "stored branch gone" : "stored branch alive";
    test(`${label}, no card: the folder goes, the branch stays and its tip is archived`, async () => {
      const { row, tip } = moved({ storedGone });
      const s = await runner().runWorktreeGc();
      expectFreed(row, tip);
      expect(s!.freed).toBe(1);
      expect(s!.reaped).toBe(0);
    }, 20_000);

    test(`${label}, card done: same, and the card is told which branch holds the work`, async () => {
      const { row, tip } = moved({ storedGone });
      const taskId = bindCard(row, "done");
      await runner().runWorktreeGc();
      expectFreed(row, tip);
      const { task, comments } = svc.get(taskId)! as unknown as { task: { status: string; deliveryBranch?: string | null }; comments: { content: string }[] };
      expect(task.status).toBe("done");
      // A branch that no longer exists is never stamped as the delivery.
      expect(task.deliveryBranch ?? null).toBe(storedGone ? null : "topics/own");
      const note = comments.map((c) => c.content).join("\n");
      expect(note).toContain(`\`${OTHER}\``);
      if (storedGone) expect(note).not.toContain("topics/own");
    }, 20_000);
  }

  test("a detached HEAD not on main keeps the folder: nothing else reaches its commits", async () => {
    const { row, tip } = moved({ detached: true });
    await runner().runWorktreeGc();
    expectKept(row, tip);
  }, 20_000);

  test("unsaved files keep the folder, and nothing is committed on the other branch", async () => {
    const { row, tip } = moved();
    writeFileSync(join(row.absPath, "unsaved.txt"), "only here\n");
    await runner().runWorktreeGc();
    expectKept(row, tip);
    expect(existsSync(join(row.absPath, "unsaved.txt"))).toBe(true);
    expect(git(repo, "rev-parse", OTHER).out).toBe(tip);
  }, 20_000);

  test("an archive ref that cannot be written keeps the folder", async () => {
    const { row, tip } = moved();
    // A ref named like the namespace itself: git refuses every ref below it.
    expect(git(repo, "update-ref", "refs/topics/archive/custody", "main").code).toBe(0);
    await runner().runWorktreeGc();
    expect(custody()).toBe("");
    expectKept(row, tip);
  }, 20_000);

  test("a live session inside keeps the folder", async () => {
    const { row, tip } = moved();
    live = [row.absPath];
    await runner().runWorktreeGc();
    expectKept(row, tip);
    expect(custody()).toBe("");
  }, 20_000);

  test("a card in review, or idle in progress past the abandon days, keeps the folder and its status", async () => {
    const { row, tip } = moved();
    const taskId = bindCard(row, "review");
    await runner().runWorktreeGc();
    expectKept(row, tip);
    // The last sign of life the abandon rule reads: a message months old.
    db.run("INSERT INTO messages VALUES ('topic:topic-1', '2026-01-01T00:00:00Z')");
    db.run("UPDATE tasks SET status = 'in_progress'");
    await runner().runWorktreeGc();
    expectKept(row, tip);
    expect(svc.get(taskId)!.task.status).toBe("in_progress");
  }, 20_000);

  test("a tip already archived does not read as landed: a card back in review keeps its folder", async () => {
    const { row, tip } = moved();
    const taskId = bindCard(row, "done");
    // The pin is written, then the removal fails.
    await runner({}, () => true).runWorktreeGc();
    expect(custody()).toBe(tip);
    db.run("UPDATE tasks SET status = 'review'");
    await runner().runWorktreeGc();
    expectKept(row, tip);
    expect(svc.get(taskId)!.task.status).toBe("review");
  }, 20_000);
});
