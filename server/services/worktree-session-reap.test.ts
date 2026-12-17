/**
 * Session-end reap on real git worktrees: a clean, published worktree goes the moment
 * its session ends; each other condition keeps it. Every `keeps` case breaks exactly
 * one check, and goes red when that check is taken out of the code.
 *
 * @covers WORKTREE-20
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reapSessionWorktree } from "./worktree-session-reap";
import { setSubagentState } from "../lib/subagent-store";

let base: string;
let repo: string;
let root: string;
let db: Database;
let seq = 0;

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A registered worktree on its own branch from main, plus its row. */
function addWorktree(opts: { register?: boolean } = {}): { path: string; branch: string; id: string } {
  const name = `wt${++seq}`;
  const path = join(root, name);
  const branch = `topics/${name}`;
  git(repo, "worktree", "add", "-q", "-b", branch, path, "main");
  if (opts.register !== false) db.run("INSERT INTO worktrees (id, abs_path) VALUES (?, ?)", [name, path]);
  return { path, branch, id: name };
}

const probeNothing = () => [] as string[];
const deps = (extra: Partial<Parameters<typeof reapSessionWorktree>[1]> = {}) => ({
  db, probeOpenPaths: probeNothing, env: {}, switchDir: join(base, "switch"), ...extra,
});

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "session-reap-")));
  const origin = join(base, "origin.git");
  repo = join(base, "repo");
  root = join(base, "worktrees");
  mkdirSync(root);
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, repo);
  git(repo, "checkout", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "push", "-q", "-u", "origin", "main");
  db = new Database(":memory:");
  db.run("CREATE TABLE worktrees (id TEXT PRIMARY KEY, abs_path TEXT)");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, worktree_id TEXT, archived INTEGER DEFAULT 0)");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT)");
  db.run(`CREATE TABLE subagents (id TEXT PRIMARY KEY, parent_session_key TEXT, name TEXT, model TEXT, agent_type TEXT, effort TEXT,
    prompt_snippet TEXT, cwd TEXT, branch TEXT, claude_session_id TEXT, state TEXT, turns_reported INTEGER DEFAULT 0, reported_at TEXT,
    created_at TEXT, ended_at TEXT, runtime TEXT, session_key TEXT, tools TEXT, remote_machine_id TEXT, remote_run_id TEXT)`);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("reapSessionWorktree", () => {
  it("removes a clean, published worktree and keeps its branch", async () => {
    const w = addWorktree();
    const out = await reapSessionWorktree(w.path, deps());
    expect(out).toEqual({ removed: true });
    expect(existsSync(w.path)).toBe(false);
    expect(git(repo, "branch", "--list", w.branch)).toContain(w.branch);
  });

  it("removes a worktree whose commit is already on origin", async () => {
    const w = addWorktree();
    writeFileSync(join(w.path, "b.txt"), "b\n");
    git(w.path, "add", "b.txt");
    git(w.path, "commit", "-q", "-m", "b");
    git(w.path, "push", "-q", "origin", w.branch);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: true });
    expect(existsSync(w.path)).toBe(false);
  });

  it("keeps a worktree with an unsaved change to a tracked file", async () => {
    const w = addWorktree();
    writeFileSync(join(w.path, "a.txt"), "changed\n");
    const out = await reapSessionWorktree(w.path, deps());
    expect(out).toEqual({ removed: false, reason: "uncommitted-changes" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree with an untracked file", async () => {
    const w = addWorktree();
    writeFileSync(join(w.path, "new.txt"), "x\n");
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "untracked-files" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree with a commit that exists only locally", async () => {
    const w = addWorktree();
    writeFileSync(join(w.path, "c.txt"), "c\n");
    git(w.path, "add", "c.txt");
    git(w.path, "commit", "-q", "-m", "c");
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "unpublished-commits" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree when a process has a file open inside", async () => {
    const w = addWorktree();
    const out = await reapSessionWorktree(w.path, deps({ probeOpenPaths: () => [join(w.path, "a.txt")] }));
    expect(out).toEqual({ removed: false, reason: "open-process" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree when a process walks in after the first lsof", async () => {
    const w = addWorktree();
    let calls = 0;
    const out = await reapSessionWorktree(w.path, deps({ probeOpenPaths: () => (++calls === 1 ? [] : [w.path]) }));
    expect(out.removed).toBe(false);
    expect(calls).toBe(2);
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree when lsof cannot answer", async () => {
    const w = addWorktree();
    const out = await reapSessionWorktree(w.path, deps({ probeOpenPaths: () => null }));
    expect(out).toEqual({ removed: false, reason: "process-probe-failed" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree an open card uses, backlog included", async () => {
    const w = addWorktree();
    db.run("INSERT INTO topics (id, worktree_id, archived) VALUES (?, ?, 1)", [`t-${w.id}`, w.id]);
    db.run("INSERT INTO tasks (id, status, archived, assigned_topic_id) VALUES (?, 'backlog', 0, ?)", [`k-${w.id}`, `t-${w.id}`]);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "active-card" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree another chat still owns", async () => {
    const w = addWorktree();
    db.run("INSERT INTO topics (id, worktree_id, archived) VALUES (?, ?, 0)", [`t-${w.id}`, w.id]);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "live-chat" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree another running sub-agent works in", async () => {
    const w = addWorktree();
    db.run("INSERT INTO subagents (id, cwd, state) VALUES (?, ?, 'running')", [`s-${w.id}`, w.path]);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "live-subagent" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree Topics never registered", async () => {
    const w = addWorktree({ register: false });
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "not-registered" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("never touches the main checkout", async () => {
    db.run("INSERT INTO worktrees (id, abs_path) VALUES ('main-row', ?)", [repo]);
    expect(await reapSessionWorktree(repo, deps())).toEqual({ removed: false, reason: "main-checkout" });
    expect(existsSync(join(repo, "a.txt"))).toBe(true);
  });

  it("does nothing while the sweep is switched off", async () => {
    const w = addWorktree();
    const out = await reapSessionWorktree(w.path, deps({ env: { TOPICS_WORKTREE_IDLE_SWEEP: "off" } }));
    expect(out).toEqual({ removed: false, reason: "off" });
    expect(existsSync(w.path)).toBe(true);
  });
});

describe("a sub-agent that stops", () => {
  it("leaves 0 worktrees when clean and published, and keeps a dirty one", async () => {
    const clean = addWorktree();
    const dirty = addWorktree();
    writeFileSync(join(dirty.path, "a.txt"), "changed\n");
    for (const w of [clean, dirty]) {
      db.run("INSERT INTO subagents (id, cwd, state, session_key) VALUES (?, ?, 'running', ?)", [`ended-${w.id}`, w.path, `k-${w.id}`]);
      setSubagentState(db, `ended-${w.id}`, "stopped");
    }
    const deadline = Date.now() + 90_000;
    while (existsSync(clean.path) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
    expect(existsSync(clean.path)).toBe(false);
    // Give the second queued reap time to finish before asserting it kept the tree.
    await new Promise((r) => setTimeout(r, 1500));
    expect(existsSync(dirty.path)).toBe(true);
  }, 120_000);
});
