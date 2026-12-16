/**
 * @covers WORKTREE-STD-04
 */
// A worktree made with a plain `git worktree add` has no row in `worktrees`:
// it still has to get its project's shared CARGO_TARGET_DIR (card 3fda7722).
import { test, expect, describe, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { gitEnv } from "../../tests/setup/bun-test-preload";
import { applyJobQuota } from "./agent-job-quota";
import { TERMINAL_SESSIONS_DDL } from "../db/test-schema";

const dirs: string[] = [];
afterEach(() => {
  delete process.env.TOPICS_WORKTREES_DIR;
  delete process.env.TOPICS_JOB_QUOTA_DIR;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const base = mkdtempSync(join(os.tmpdir(), "loose-wt-"));
  dirs.push(base);
  const root = join(base, "worktrees");
  const repo = join(base, "repo");
  process.env.TOPICS_WORKTREES_DIR = root;
  process.env.TOPICS_JOB_QUOTA_DIR = join(base, "quota");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], { stdio: "ignore", env: gitEnv() });
  execFileSync("git", ["init", "-q", repo], { env: gitEnv() });
  git(repo, "commit", "--allow-empty", "-qm", "init");
  const loose = join(root, "acme", "loose-wt");
  git(repo, "worktree", "add", "-q", "-b", "loose", loose);

  const db = new Database(":memory:");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, session_key TEXT NOT NULL UNIQUE, worktree_id TEXT, project_path TEXT)");
  db.run(`CREATE TABLE tasks (id TEXT PRIMARY KEY, assigned_topic_id TEXT, dispatch_weight TEXT,
    status TEXT NOT NULL DEFAULT 'in_progress', dispatch_state TEXT, archived INTEGER NOT NULL DEFAULT 0)`);
  db.run(`CREATE TABLE task_attempts (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, idx INTEGER NOT NULL, topic_id TEXT, state TEXT NOT NULL DEFAULT 'running')`);
  db.run(TERMINAL_SESSIONS_DDL);
  db.run("CREATE TABLE board_settings (project_id TEXT PRIMARY KEY, max_agents INTEGER, max_agents_auto INTEGER)");
  db.run("INSERT INTO board_settings VALUES ('*', 4, 0)");
  db.run("CREATE TABLE projects (id TEXT PRIMARY KEY, slug TEXT, path TEXT, archived INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE worktrees (id TEXT PRIMARY KEY, project_id TEXT, abs_path TEXT)");
  db.run("INSERT INTO projects (id, slug, path) VALUES ('p1', 'acme', ?)", [repo]);
  db.run("INSERT INTO topics VALUES ('t1', 'topic:1', NULL, ?)", [loose]);
  db.run("INSERT INTO tasks (id, assigned_topic_id, dispatch_state) VALUES ('k1', 't1', 'working')");
  return { db, root };
}

describe("applyJobQuota: a worktree with no row in the worktrees table", () => {
  test("gets the project's CARGO_TARGET_DIR, found through the git common dir", () => {
    const { db, root } = setup();
    const env: Record<string, string> = { PATH: "/usr/bin" };
    applyJobQuota(db, "topic:1", env);
    expect(env.CARGO_TARGET_DIR).toBe(join(root, "_cache", "cargo", "acme"));
  });

  test("one the person already set stays untouched", () => {
    const { db } = setup();
    const env: Record<string, string> = { PATH: "/usr/bin", CARGO_TARGET_DIR: "/mine/target" };
    applyJobQuota(db, "topic:1", env);
    expect(env.CARGO_TARGET_DIR).toBe("/mine/target");
  });
});
