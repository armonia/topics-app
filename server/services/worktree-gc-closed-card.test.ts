/**
 * THE CHECKOUT OF A CLOSED CARD GOES, ON REAL GIT, THROUGH THE RUNNER.
 *
 * 18/12: the PC node held 28 worktrees of done cards, 16 of them under Topics'
 * own lock (`topics:<name>` in the admin folder's `locked` file), with the disk
 * under the dispatch floor. Nothing removed them: a removal refused three passes
 * in a row (Windows, a process still inside) left the row alone until the next
 * restart, and a node never restarts.
 *
 * What has to hold:
 *   (a) a clean checkout of a done card, under the `topics:` lock, is removed and
 *       its lock lifted; also after three refused removals, once the rest is over;
 *   (b) the checkout of an open card stays where it is, lock included; so does
 *       the checkout of a done card with uncommitted files, untouched (nothing
 *       committed for it, nothing removed).
 *
 * @covers WORKTREE-STD-03
 * @covers WORKTREE-09
 */
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskService, type TaskService } from "./tasks";
import { TASKS_DDL, TASKS_FK_STUBS_DDL, TASK_LABELS_DDL } from "../db/test-schema";
import { createWorktreeGcRunner, type WorktreeGcDeps } from "./worktree-gc-runner";
import { defaultRunGit } from "./own-commits";
import { lockOwned, unlockOwned, worktreeAdminDir } from "./worktree-owner";
import { gitEnv } from "../../tests/setup/bun-test-preload";

const PID = "topics-app-closed";

function git(cwd: string, ...args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe", env: gitEnv() });
  return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim() };
}

function freshDb(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, effort TEXT, session_key TEXT, worktree_id TEXT)");
  db.run(TASKS_DDL);
  db.run(TASKS_FK_STUBS_DDL);
  db.run(TASK_LABELS_DDL);
  db.run("CREATE TABLE board_settings (project_id TEXT PRIMARY KEY, dispatch_retry_cap INTEGER)");
  db.run(`CREATE TABLE task_comments (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, author TEXT NOT NULL DEFAULT 'user',
    content TEXT NOT NULL, mentions TEXT, media TEXT, created_at TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'comment', message_id TEXT
  )`);
  return db;
}

type Row = { id: string; projectId: string; absPath: string; branchName: string; mode: "branch"; status: "ready"; createdAt: string };

/** The reason git keeps in the admin folder's `locked` file, or null when there is no lock. */
function lockOf(absPath: string): string | null {
  const admin = worktreeAdminDir(absPath);
  if (!admin) return null;
  try { return readFileSync(join(admin, "locked"), "utf8").trim(); } catch { return null; }
}

describe("the node GC removes the checkout of a closed card", () => {
  let repo: string;
  let root: string;
  let db: Database;
  let svc: TaskService;
  let rows: Map<string, Row>;
  /** Removals the manager refuses before it lets one through (a process inside, on Windows). */
  let refusals: number;
  let clock: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "gc-closed-"));
    repo = join(root, "repo");
    rows = new Map();
    refusals = 0;
    clock = Date.parse("2026-12-18T10:00:00Z");
    db = freshDb();
    let n = 0;
    svc = createTaskService(db, { now: () => new Date().toISOString(), uuid: () => `id-${++n}` });
    expect(git(root, "init", "-q", "-b", "main", "repo").code).toBe(0);
    git(repo, "config", "user.email", "t@t.t");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "base.txt"), "base\n");
    git(repo, "add", "-A");
    expect(git(repo, "commit", "-q", "-m", "base").code).toBe(0);
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  /** A card in `status` with its own worktree, one commit on its branch, under Topics' lock. */
  async function card(name: string, status: "done" | "in_progress" | "review"): Promise<{ taskId: string; row: Row }> {
    const branch = `topics/${name}`;
    const absPath = join(root, "wt", name);
    expect(git(repo, "worktree", "add", "-q", "-b", branch, absPath, "main").code).toBe(0);
    writeFileSync(join(absPath, `${name}.txt`), "the card's work\n");
    git(absPath, "add", "-A");
    expect(git(absPath, "commit", "-q", "-m", `work of ${name}`).code).toBe(0);
    expect(await lockOwned(defaultRunGit, repo, absPath, name)).toBe(true);
    expect(lockOf(absPath)).toBe(`topics:${name}`);

    const row: Row = { id: `wt-${name}`, projectId: "p", absPath, branchName: branch, mode: "branch", status: "ready", createdAt: "2026-12-01T00:00:00Z" };
    rows.set(row.id, row);
    const topicId = `topic-${name}`;
    db.run("INSERT INTO topics (id, session_key, worktree_id) VALUES (?, ?, ?)", [topicId, `topic:${topicId}`, row.id]);
    const t = svc.create({ projectId: PID, text: `card ${name}`, status: "todo" });
    db.prepare("UPDATE tasks SET status = ?, assigned_topic_id = ? WHERE id = ?").run(status, topicId, t.id);
    return { taskId: t.id, row };
  }

  /** The runner's deps; the manager's delete does what `worktree-manager.ts` does: lift Topics' lock, then remove. */
  function deps(): WorktreeGcDeps {
    return {
      db,
      worktreeStore: { list: () => [...rows.values()] },
      worktreeManager: {
        delete: async (id) => {
          const row = rows.get(id);
          if (!row) return false;
          if (refusals > 0) { refusals--; throw new Error(`EBUSY: resource busy or locked, rmdir '${row.absPath}'`); }
          if (!(await unlockOwned(defaultRunGit, repo, row.absPath))) throw new Error("locked by someone else");
          if (git(repo, "worktree", "remove", "--force", row.absPath).code !== 0) return false;
          rows.delete(id);
          return true;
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
      now: () => clock,
    };
  }

  test("(a) a clean checkout of a done card under the topics: lock is removed, lock lifted, branch kept", async () => {
    const { row } = await card("done-clean", "done");
    await createWorktreeGcRunner(deps()).runWorktreeGc();
    expect(existsSync(row.absPath)).toBe(false);
    expect(rows.has(row.id)).toBe(false);
    // git forgot it: no entry is left behind, locked or not.
    expect(git(repo, "worktree", "list", "--porcelain").out).not.toContain(row.absPath);
    expect(git(repo, "rev-parse", "--verify", `refs/heads/${row.branchName}`).code).toBe(0);
  }, 30_000);

  test("(a) three refused removals do not keep it for good: after the rest it goes", async () => {
    const { row } = await card("done-busy", "done");
    refusals = 3;
    const runner = createWorktreeGcRunner(deps());
    for (let i = 0; i < 3; i++) await runner.runWorktreeGc();
    expect(existsSync(row.absPath)).toBe(true);
    // Resting: the next pass leaves it alone.
    clock += 30 * 60_000;
    await runner.runWorktreeGc();
    expect(existsSync(row.absPath)).toBe(true);
    // The rest is over: tried again, and nothing is inside any more.
    clock += 6 * 3600_000;
    await runner.runWorktreeGc();
    expect(existsSync(row.absPath)).toBe(false);
    expect(lockOf(row.absPath)).toBeNull();
  }, 30_000);

  test("(b) the checkout of an open card stays, lock included", async () => {
    const open = await card("open-card", "in_progress");
    const inReview = await card("review-card", "review");

    await createWorktreeGcRunner(deps()).runWorktreeGc();

    for (const { row } of [open, inReview]) {
      expect(existsSync(row.absPath)).toBe(true);
      expect(rows.has(row.id)).toBe(true);
      expect(lockOf(row.absPath)).toBe(`topics:${row.absPath.split(/[\\/]/).pop()}`);
    }
  }, 30_000);

  test("(b) the checkout of a done card with uncommitted files stays, untouched, lock included", async () => {
    const dirty = await card("done-dirty", "done");
    writeFileSync(join(dirty.row.absPath, "unsaved.txt"), "not committed anywhere\n");
    const tip = git(repo, "rev-parse", dirty.row.branchName).out;

    await createWorktreeGcRunner(deps()).runWorktreeGc();

    expect(existsSync(dirty.row.absPath)).toBe(true);
    expect(rows.has(dirty.row.id)).toBe(true);
    expect(readFileSync(join(dirty.row.absPath, "unsaved.txt"), "utf8")).toBe("not committed anywhere\n");
    // Nothing sealed on the branch either: the files are still only in the folder, for a human.
    expect(git(repo, "rev-parse", dirty.row.branchName).out).toBe(tip);
    expect(lockOf(dirty.row.absPath)).toBe("topics:done-dirty");
  }, 30_000);
});
