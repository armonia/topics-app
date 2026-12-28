/**
 * Session-end reap on real git worktrees: a clean, published worktree goes the moment
 * its session ends; each other condition keeps it. Every `keeps` case breaks exactly
 * one check, and goes red when that check is taken out of the code.
 *
 * @covers WORKTREE-20
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";

setDefaultTimeout(60_000);
import { Database } from "bun:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { finishedSessionPaths, reapSessionWorktree, runNightSweep, runSessionReapRound, sessionOwners, startSessionWorktreeReap, underPaths } from "./worktree-session-reap";
import {
  DEFAULT_IDLE_POLICY, activeCardOver, cwdPidsInsideAsync, listWorktrees, openPathsProbeAsync, stopProcessesInside,
} from "./worktree-idle-sweep";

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

/** A worktree on its own branch from main, registered unless told otherwise, inside the root unless told otherwise. */
function addWorktree(opts: { register?: boolean; mode?: string; outside?: boolean } = {}): { path: string; branch: string; id: string } {
  const name = `wt${++seq}`;
  const path = join(opts.outside ? join(base, "projects") : root, name);
  const branch = `topics/${name}`;
  git(repo, "worktree", "add", "-q", "-b", branch, path, "main");
  if (opts.register !== false) db.run("INSERT INTO worktrees (id, abs_path, mode) VALUES (?, ?, ?)", [name, path, opts.mode ?? "branch"]);
  return { path, branch, id: name };
}

const HOUR = 3_600_000;
const probeNothing = () => [] as string[];
const deps = (extra: Partial<Parameters<typeof reapSessionWorktree>[1]> = {}) => ({
  db, listOnly: () => false, roots: [root], probeOpenPaths: probeNothing, stopInside: async () => {}, env: {}, switchDir: join(base, "switch"), ...extra,
});
const addChild = (id: string, cwd: string, state: string, endedHoursAgo: number | null, sessionKey: string | null = `k-${id}`) =>
  db.run("INSERT INTO subagents (id, cwd, state, session_key, ended_at) VALUES (?, ?, ?, ?, ?)",
    [id, cwd, state, sessionKey, endedHoursAgo === null ? null : new Date(Date.now() - endedHoursAgo * HOUR).toISOString()]);

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "session-reap-")));
  const origin = join(base, "origin.git");
  repo = join(base, "repo");
  root = join(base, "worktrees");
  mkdirSync(root);
  mkdirSync(join(base, "projects"));
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, repo);
  git(repo, "checkout", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "push", "-q", "-u", "origin", "main");
  db = new Database(":memory:");
  db.run("PRAGMA foreign_keys = ON");
  db.run("CREATE TABLE worktrees (id TEXT PRIMARY KEY, abs_path TEXT UNIQUE, mode TEXT, archived_checkout_ref TEXT)");
  db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL, archived INTEGER DEFAULT 0, session_key TEXT, project_path TEXT)");
  db.run("CREATE TABLE retirements (kind TEXT, ref_id TEXT, reason TEXT)");
  db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT)");
  db.run(`CREATE TABLE subagents (id TEXT PRIMARY KEY, cwd TEXT, state TEXT, session_key TEXT, ended_at TEXT)`);
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("reapSessionWorktree: what stays", () => {
  it("removes a clean, published worktree, keeps its branch and forgets its row", async () => {
    const w = addWorktree();
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: true });
    expect(existsSync(w.path)).toBe(false);
    expect(git(repo, "branch", "--list", w.branch)).toContain(w.branch);
    expect(db.query("SELECT id FROM worktrees WHERE id = ?").get(w.id)).toBeNull();
  });

  it("keeps a worktree bound to a chat with no recorded user archive", async () => {
    const w = addWorktree();
    db.run("INSERT INTO topics (id, worktree_id, archived) VALUES (?, ?, 1)", [`t-${w.id}`, w.id]);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "bound-chat" });
    expect(existsSync(w.path)).toBe(true);
    expect(db.query("SELECT id FROM worktrees WHERE id = ?").get(w.id)).not.toBeNull();
    expect((db.query("SELECT worktree_id AS w FROM topics WHERE id = ?").get(`t-${w.id}`) as { w: string | null }).w).toBe(w.id);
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
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "uncommitted-changes" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree with an untracked file", async () => {
    const w = addWorktree();
    writeFileSync(join(w.path, "new.txt"), "x\n");
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "untracked-files" });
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

  it("asks lsof once, last, and not at all when something else already keeps the worktree", async () => {
    const clean = addWorktree();
    const dirty = addWorktree();
    writeFileSync(join(dirty.path, "a.txt"), "changed\n");
    let calls = 0;
    const probe = () => { calls++; return [] as string[]; };
    await reapSessionWorktree(dirty.path, deps({ probeOpenPaths: probe }));
    expect(calls).toBe(0);
    await reapSessionWorktree(clean.path, deps({ probeOpenPaths: probe }));
    expect(calls).toBe(1);
  });

  it("keeps a worktree when lsof cannot answer", async () => {
    const w = addWorktree();
    expect(await reapSessionWorktree(w.path, deps({ probeOpenPaths: () => null }))).toEqual({ removed: false, reason: "process-probe-failed" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree when lsof is killed by a signal after a partial output", async () => {
    const w = addWorktree();
    const fake = join(base, "fake-lsof");
    writeFileSync(fake, "#!/bin/sh\necho n/nothing-here\nkill -9 $$\n");
    chmodSync(fake, 0o755);
    expect(await openPathsProbeAsync(fake)).toBeNull();
    const out = await reapSessionWorktree(w.path, deps({ probeOpenPaths: () => openPathsProbeAsync(fake) }));
    expect(out).toEqual({ removed: false, reason: "process-probe-failed" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("reads an lsof that failed with a bad exit code as unknown, and one that exits 1 with a list as good", async () => {
    const bad = join(base, "fake-lsof-bad");
    writeFileSync(bad, "#!/bin/sh\necho n/partial\nexit 2\n");
    chmodSync(bad, 0o755);
    expect(await openPathsProbeAsync(bad)).toBeNull();
    const good = join(base, "fake-lsof-good");
    writeFileSync(good, "#!/bin/sh\necho n/seen\nexit 1\n");
    chmodSync(good, 0o755);
    expect(await openPathsProbeAsync(good)).toEqual(["/seen"]);
  });

  it("keeps a worktree an open card uses, backlog included", async () => {
    const w = addWorktree();
    db.run("INSERT INTO tasks (id, status, archived, delivery_branch) VALUES (?, 'backlog', 0, ?)", [`k-${w.id}`, w.branch]);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "active-card" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree when a second bound chat is assigned to a backlog card", async () => {
    const w = addWorktree();
    for (const id of [`first-${w.id}`, `second-${w.id}`]) {
      db.run("INSERT INTO topics (id, worktree_id, archived) VALUES (?, ?, 1)", [id, w.id]);
      db.run("INSERT INTO retirements VALUES ('topic', ?, 'archive')", [id]);
    }
    db.run("INSERT INTO tasks (id, status, archived, assigned_topic_id) VALUES (?, 'backlog', 0, ?)", [w.id, `second-${w.id}`]);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "active-card" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree another chat still owns by its row", async () => {
    const w = addWorktree();
    db.run("INSERT INTO topics (id, worktree_id, archived) VALUES (?, ?, 0)", [`t-${w.id}`, w.id]);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "bound-chat" });
  });

  it("keeps a worktree a chat is bound to by folder only (no worktree row link)", async () => {
    const w = addWorktree();
    db.run("INSERT INTO topics (id, worktree_id, archived, project_path) VALUES (?, NULL, 0, ?)", [`t-${w.id}`, join(w.path, "sub")]);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "live-chat" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree a running sub-agent works in, even in a subfolder", async () => {
    const w = addWorktree();
    mkdirSync(join(w.path, "sub"));
    addChild(`run-${w.id}`, join(w.path, "sub"), "running", null);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "live-subagent" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a worktree a still-resumable (retired) sub-agent works in", async () => {
    const w = addWorktree();
    addChild(`ret-${w.id}`, w.path, "retired", 1);
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "live-subagent" });
  });

  it("keeps a worktree Topics never registered", async () => {
    const w = addWorktree({ register: false });
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "not-registered" });
  });

  it("keeps a registered folder outside the worktree root", async () => {
    const w = addWorktree({ outside: true });
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "outside-root" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a reuse row even inside the root", async () => {
    const w = addWorktree({ mode: "reuse" });
    expect(await reapSessionWorktree(w.path, deps())).toEqual({ removed: false, reason: "reuse-row" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("never touches the main checkout", async () => {
    db.run("INSERT INTO worktrees (id, abs_path, mode) VALUES ('main-row', ?, 'branch')", [repo]);
    expect(await reapSessionWorktree(repo, deps({ roots: [base] }))).toEqual({ removed: false, reason: "main-checkout" });
    expect(existsSync(join(repo, "a.txt"))).toBe(true);
  });

  it("does nothing while the sweep is switched off", async () => {
    const w = addWorktree();
    expect(await reapSessionWorktree(w.path, deps({ env: { TOPICS_WORKTREE_IDLE_SWEEP: "off" } }))).toEqual({ removed: false, reason: "off" });
    expect(existsSync(w.path)).toBe(true);
  });
});

describe("worktree_gc_mode and what only the folder remembers", () => {
  it("the timed round on list removes nothing and stops nobody; on remove the folder goes and its lone commit has a ref", async () => {
    const w = addWorktree();
    git(w.path, "commit", "-q", "--allow-empty", "-m", "only here");
    const lone = git(w.path, "rev-parse", "HEAD");
    git(w.path, "reset", "-q", "--hard", "HEAD~1");
    addChild(`gone-${w.id}`, w.path, "stopped", 30);
    let listOnly = true;
    let stopped = 0;
    const lines: string[] = [];
    const stop = startSessionWorktreeReap(deps({ listOnly: () => listOnly, stopInside: async () => { stopped++; }, log: (l) => { lines.push(l); } }), 1, 200);
    const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(50); };
    try {
      await until(() => lines.length >= 2);
      expect(lines[0]).toContain("list-only");
      expect(existsSync(w.path)).toBe(true);
      expect(stopped).toBe(0);
      listOnly = false;
      await until(() => !existsSync(w.path));
      expect(existsSync(w.path)).toBe(false);
    } finally {
      stop();
    }
    expect(git(repo, "for-each-ref", "--contains", lone, "--format=%(refname)")).toStartWith("refs/topics/archive/salvage/");
  });
});

describe("the commits are saved before the processes are stopped", () => {
  function lonely(): { path: string; id: string; lone: string } {
    const w = addWorktree();
    git(w.path, "commit", "-q", "--allow-empty", "-m", `only here ${w.id}`);
    const lone = git(w.path, "rev-parse", "HEAD");
    git(w.path, "reset", "-q", "--hard", "HEAD~1");
    return { ...w, lone };
  }

  it("when the stop comes, the lone commit already has a ref", async () => {
    const w = lonely();
    let held = "never stopped";
    const out = await reapSessionWorktree(w.path, deps({ stopInside: async () => { held = git(repo, "for-each-ref", "--contains", w.lone, "--format=%(refname)"); } }));
    expect(held).toStartWith("refs/topics/archive/salvage/");
    expect(out).toEqual({ removed: true });
  });

  it("a commit left behind while they stop is saved too", async () => {
    const w = lonely();
    let late = "";
    await reapSessionWorktree(w.path, deps({ stopInside: async () => {
      git(w.path, "commit", "-q", "--allow-empty", "-m", "late");
      late = git(w.path, "rev-parse", "HEAD");
      git(w.path, "reset", "-q", "--hard", "HEAD~1");
    } }));
    expect(existsSync(w.path)).toBe(false);
    expect(git(repo, "for-each-ref", "--contains", late, "--format=%(refname)")).toStartWith("refs/topics/archive/salvage/");
  });

  it("the ref cannot be written: nobody is stopped and the folder stays", async () => {
    const w = lonely();
    // A file where this folder's refs would go.
    mkdirSync(join(repo, ".git", "refs", "topics", "archive", "salvage"), { recursive: true });
    writeFileSync(join(repo, ".git", "refs", "topics", "archive", "salvage", w.id), "");
    let stopped = 0;
    const out = await reapSessionWorktree(w.path, deps({ stopInside: async () => { stopped++; } }));
    rmSync(join(repo, ".git", "refs", "topics", "archive", "salvage", w.id));
    expect(out).toMatchObject({ removed: false, reason: expect.stringContaining("riferimento non scritto") });
    expect(stopped).toBe(0);
    expect(existsSync(w.path)).toBe(true);
  });
});

describe("runSessionReapRound: only sessions that are over for good", () => {
  it("leaves a sub-agent retired at the end of its turn alone", async () => {
    const w = addWorktree();
    addChild(`turn-${w.id}`, w.path, "retired", 0.1);
    await runSessionReapRound(deps());
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a stopped or lost sub-agent's worktree inside the resume window, and removes it after", async () => {
    const stopped = addWorktree();
    const lost = addWorktree();
    const expired = addWorktree();
    addChild(`stop-${stopped.id}`, stopped.path, "stopped", 0.1);
    addChild(`lost-${lost.id}`, lost.path, "lost", 6);
    addChild(`old-${expired.id}`, expired.path, "stopped", 30);
    const r = await runSessionReapRound(deps());
    expect(r.removed).toBe(1);
    expect(existsSync(stopped.path)).toBe(true);
    expect(existsSync(lost.path)).toBe(true);
    expect(existsSync(expired.path)).toBe(false);
  });

  it("at the window edge: 23 hours keeps, 25 hours removes", async () => {
    const early = addWorktree();
    const late = addWorktree();
    addChild(`e-${early.id}`, early.path, "retired", 23);
    addChild(`l-${late.id}`, late.path, "retired", 25);
    await runSessionReapRound(deps());
    expect(existsSync(early.path)).toBe(true);
    expect(existsSync(late.path)).toBe(false);
  });

  it("a sibling stopped a few minutes ago protects the worktree of an expired one", async () => {
    const w = addWorktree();
    mkdirSync(join(w.path, "sub"));
    addChild(`old-${w.id}`, w.path, "stopped", 30);
    addChild(`sib-${w.id}`, join(w.path, "sub"), "stopped", 0.1);
    await runSessionReapRound(deps());
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps a stopped sub-agent's dirty worktree", async () => {
    const w = addWorktree();
    writeFileSync(join(w.path, "a.txt"), "changed\n");
    addChild(`stop-${w.id}`, w.path, "stopped", 30);
    await runSessionReapRound(deps());
    expect(existsSync(w.path)).toBe(true);
  });

  it("lists only expired sub-agents, and only folders that still exist inside the root", () => {
    const recent = addWorktree();
    const expired = addWorktree();
    const gone = join(root, "never-existed");
    addChild(`r-${recent.id}`, recent.path, "stopped", 0.1);
    addChild(`x-${expired.id}`, expired.path, "lost", 30);
    addChild("g-gone", gone, "stopped", 30);
    addChild("o-outside", join(base, "projects"), "stopped", 30);
    const paths = finishedSessionPaths(db, Date.now(), [root]);
    expect(paths).toContain(expired.path);
    expect(paths).not.toContain(recent.path);
    expect(paths).not.toContain(gone);
    expect(paths).not.toContain(join(base, "projects"));
  });

  it("does not list a chat archived automatically", () => {
    const chat = addWorktree();
    db.run("INSERT INTO topics (id, worktree_id, archived, session_key) VALUES (?, ?, 1, NULL)", [`t-${chat.id}`, chat.id]);
    db.run("INSERT INTO retirements VALUES ('topic', ?, 'subagent-end')", [`t-${chat.id}`]);
    expect(finishedSessionPaths(db, Date.now(), [root])).not.toContain(chat.path);
  });

  it("keeps the worktree if its chat is reopened during the final process probe", async () => {
    const w = addWorktree();
    const topicId = `t-${w.id}`;
    db.run("INSERT INTO topics (id, worktree_id, archived) VALUES (?, ?, 1)", [topicId, w.id]);
    db.run("INSERT INTO retirements VALUES ('topic', ?, 'archive')", [topicId]);
    expect(await reapSessionWorktree(w.path, deps({
      probeOpenPaths: () => {
        db.run("UPDATE topics SET archived = 0 WHERE id = ?", [topicId]);
        return [];
      },
    }))).toEqual({ removed: false, reason: "bound-chat" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("keeps an archived chat's checkout if HEAD changes during the final process probe", async () => {
    const w = addWorktree();
    const topicId = `t-${w.id}`;
    db.run("INSERT INTO topics (id, worktree_id, archived) VALUES (?, ?, 1)", [topicId, w.id]);
    db.run("INSERT INTO retirements VALUES ('topic', ?, 'archive')", [topicId]);
    expect(await reapSessionWorktree(w.path, deps({
      probeOpenPaths: () => {
        git(w.path, "checkout", "-q", "--detach", "main");
        return [];
      },
    }))).toEqual({ removed: false, reason: "checkout-ref-changed" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("writes one log line per round, not one per folder", async () => {
    for (let i = 0; i < 3; i++) {
      const w = addWorktree();
      writeFileSync(join(w.path, "a.txt"), "changed\n");
      addChild(`log-${w.id}`, w.path, "stopped", 30);
    }
    const lines: string[] = [];
    await runSessionReapRound(deps({ log: (l) => lines.push(l) }));
    expect(lines.filter((l) => l.startsWith("[worktree-reap] round")).length).toBe(1);
    expect(lines.filter((l) => l.startsWith("[worktree-reap] kept")).length).toBe(0);
  });
});

describe("processes working inside a worktree are stopped before it goes", () => {
  it("calls stopInside after the checks pass and before the last lsof, and never for a kept worktree", async () => {
    const clean = addWorktree();
    const dirty = addWorktree();
    writeFileSync(join(dirty.path, "a.txt"), "changed\n");
    const order: string[] = [];
    const d = deps({ stopInside: async () => { order.push("stop"); }, probeOpenPaths: () => { order.push("lsof"); return [] as string[]; } });
    await reapSessionWorktree(dirty.path, d);
    expect(order).toEqual([]);
    await reapSessionWorktree(clean.path, d);
    expect(order).toEqual(["stop", "lsof"]);
  });

  it("keeps the worktree when a process survives the stop", async () => {
    const w = addWorktree();
    const out = await reapSessionWorktree(w.path, deps({ probeOpenPaths: () => [w.path] }));
    expect(out).toEqual({ removed: false, reason: "open-process" });
    expect(existsSync(w.path)).toBe(true);
  });

  it("stops a process whose working directory is inside, and leaves one outside alive", async () => {
    const inside = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const outside = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const sibling = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    // A fake lsof that lists all three with their cwd: only the one inside the folder may be stopped,
    // not one elsewhere nor one in a sibling folder that merely shares the prefix.
    const fake = join(base, "fake-lsof-cwd-mixed");
    writeFileSync(fake, `#!/bin/sh\nprintf 'p${inside.pid}\\nfcwd\\nn/inside/wt/sub\\np${outside.pid}\\nfcwd\\nn/elsewhere\\np${sibling.pid}\\nfcwd\\nn/inside/wtx\\n'\n`);
    chmodSync(fake, 0o755);
    try {
      const stopped = await stopProcessesInside(["/inside/wt"], { find: (n) => cwdPidsInsideAsync(n, fake), graceMs: 50 });
      expect(stopped).toEqual([inside.pid!]);
      await new Promise((r) => setTimeout(r, 300));
      expect(inside.exitCode !== null || inside.signalCode !== null).toBe(true);
      expect(outside.exitCode === null && outside.signalCode === null).toBe(true);
      expect(sibling.exitCode === null && sibling.signalCode === null).toBe(true);
    } finally {
      for (const c of [inside, outside, sibling]) c.kill("SIGKILL");
    }
  });

  it("sends SIGKILL only to a pid lsof still finds inside after the wait", async () => {
    const stubborn = () => spawn(process.execPath, ["-e", "process.on('SIGTERM', () => {}); setTimeout(() => {}, 60000)"], { stdio: "ignore" });
    const gone = stubborn();
    const stays = stubborn();
    await new Promise((r) => setTimeout(r, 300));
    try {
      // First look finds both; the second no longer finds `gone` (its pid could now be somebody else's).
      let looks = 0;
      const find = async () => (++looks === 1 ? [gone.pid!, stays.pid!] : [stays.pid!]);
      await stopProcessesInside(["/inside/wt"], { find, graceMs: 100 });
      await new Promise((r) => setTimeout(r, 300));
      expect(gone.exitCode === null && gone.signalCode === null).toBe(true);
      expect(stays.signalCode).toBe("SIGKILL");
    } finally {
      gone.kill("SIGKILL");
      stays.kill("SIGKILL");
    }
  });

  it("keeps the worktree when a file changes between the checks and the removal (never --force)", async () => {
    const w = addWorktree();
    const out = await reapSessionWorktree(w.path, deps({ stopInside: async () => { writeFileSync(join(w.path, "a.txt"), "changed\n"); } }));
    expect(out.removed).toBe(false);
    expect(existsSync(join(w.path, "a.txt"))).toBe(true);
  });

  it("reads lsof killed by a signal as unknown", async () => {
    const killed = join(base, "fake-lsof-cwd-killed");
    writeFileSync(killed, "#!/bin/sh\necho p1\nkill -9 $$\n");
    chmodSync(killed, 0o755);
    expect(await cwdPidsInsideAsync(["/inside/wt"], killed)).toBeNull();
  });
});

describe("sessionOwners: cost under a large table", () => {
  const big = () => {
    const d = new Database(":memory:");
    d.run("CREATE TABLE topics (id TEXT PRIMARY KEY, worktree_id TEXT, archived INTEGER DEFAULT 0, session_key TEXT, project_path TEXT)");
    d.run("CREATE INDEX idx_topics_project_path ON topics(project_path)");
    d.run("CREATE INDEX idx_topics_worktree ON topics(worktree_id)");
    d.run("CREATE TABLE retirements (kind TEXT, ref_id TEXT, reason TEXT, PRIMARY KEY (kind, ref_id))");
    d.run("CREATE TABLE subagents (id TEXT PRIMARY KEY, cwd TEXT, state TEXT, session_key TEXT, ended_at TEXT)");
    d.run("CREATE INDEX idx_subagents_state ON subagents(state)");
    d.run("BEGIN");
    for (let i = 0; i < 20_000; i++) {
      d.run("INSERT INTO topics (id, archived, session_key, project_path) VALUES (?, 1, ?, ?)", [`t${i}`, `s${i}`, `/proj/p${i}/sub`]);
      d.run("INSERT INTO subagents (id, cwd, state, session_key, ended_at) VALUES (?, ?, 'running', ?, NULL)", [`a${i}`, `/proj/p${i}`, `k${i}`]);
    }
    d.run("COMMIT");
    return d;
  };

  /** The same database, counting every row a `.all()` hands back: the rows the code had to look at, not the time it took. */
  const counting = (d: Database) => {
    const seen = { rows: 0 };
    const db = new Proxy(d, {
      get(target, key) {
        const value = (target as any)[key];
        if (key !== "prepare") return typeof value === "function" ? value.bind(target) : value;
        return (sql: string) => {
          const statement = target.prepare(sql);
          return new Proxy(statement, {
            get(st, k) {
              const member = (st as any)[k];
              if (typeof member !== "function") return member;
              if (k !== "all") return member.bind(st);
              return (...args: unknown[]) => { const rows = member.apply(st, args); seen.rows += rows.length; return rows; };
            },
          });
        };
      },
    });
    return { db, seen };
  };

  it("looks at the few rows under the folder, never at the 40 000 live ones, and still sees an owner inside it, not a sibling with the same prefix", () => {
    // NO CLOCK: a 50 ms stopwatch is a stall of a loaded runner away from failing (the call takes ~2 ms). What is
    // counted is the rows read: the old full scan loaded every live row once per worktree.
    const d = big();
    const wt = "/wt/root/wt1";
    d.run("INSERT INTO topics (id, archived, session_key, project_path) VALUES ('mine', 0, 'sm', ?)", [`${wt}/deep`]);
    d.run("INSERT INTO topics (id, archived, session_key, project_path) VALUES ('sibling', 0, 'ss', ?)", [`${wt}0/deep`]);
    const { db, seen } = counting(d);
    const owners = sessionOwners({ db }, "none", [wt], Date.now());
    console.log(`sessionOwners 20k topics + 20k sub-agents: ${seen.rows} rows read`);
    expect(owners.reason).toBe("live-chat");
    // The folder's own row and its neighbour at the range edge, nothing like the 40 000 in the tables.
    expect(seen.rows).toBeLessThanOrEqual(10);
    d.run("DELETE FROM topics WHERE id = 'mine'");
    expect(sessionOwners({ db: d }, "none", [wt], Date.now()).reason).toBeNull();
    d.run("INSERT INTO subagents (id, cwd, state, session_key) VALUES ('live', ?, 'running', 'kl')", [`${wt}/x`]);
    expect(sessionOwners({ db: d }, "none", [wt], Date.now()).reason).toBe("live-subagent");
  });

  it("does not narrow the rows for a Windows path, where the range would miss backslash children and case variants", () => {
    expect(underPaths("cwd", ["C:\\wt\\one"]).sql).toBe("1 = 1");
    expect(underPaths("cwd", ["\\\\host\\share\\wt"]).args).toEqual([]);
    expect(underPaths("cwd", ["/wt/one"]).args).toEqual(["/wt/one", "/wt/one/", "/wt/one0"]);
  });
});

/** @covers WORKTREE-20 */
describe("the nightly round and Topics' own lock", () => {
  /** A worktree locked by Topics whose chat was archived by the system, seen `days` from now. */
  async function night(opts: { days?: number; apply?: boolean; open?: boolean; listOnly?: boolean; arrange?: (w: ReturnType<typeof addWorktree>) => void } = {}) {
    const w = addWorktree();
    git(repo, "worktree", "lock", "--reason", `topics:${w.id}`, w.path);
    db.run("INSERT INTO topics (id, worktree_id, archived) VALUES (?, ?, 1)", [`t-${w.id}`, w.id]);
    db.run("INSERT INTO retirements VALUES ('topic', ?, 'reconcile:registry')", [`t-${w.id}`]);
    opts.arrange?.(w);
    const inside = opts.open ? [join(w.path, "a.txt")] : [];
    const report = await runNightSweep(listWorktrees(repo).filter((e) => e.path === w.path), {
      apply: opts.apply ?? true, listOnly: () => opts.listOnly ?? false, now: Date.now() + (opts.days ?? 8) * 24 * HOUR, policy: DEFAULT_IDLE_POLICY,
      openPaths: inside, probeOpenPaths: () => inside, activeCardFor: activeCardOver(db),
      env: {}, switchDir: join(base, "switch"), slim: async () => ({ removed: [], bytes: 0, refused: [], errors: [] }),
    }, { db, roots: [root] });
    const entry = listWorktrees(repo).find((e) => e.path === w.path);
    return { w, report, locked: entry?.locked ?? false };
  }
  const restoreRef = (id: string) => db.query("SELECT archived_checkout_ref AS ref FROM worktrees WHERE id = ?").get(id);

  it("removes a finished worktree idle past 7 days and keeps what restores it", async () => {
    const { w, report } = await night();
    expect(existsSync(w.path)).toBe(false);
    expect(report.removed.paths).toEqual([w.path]);
    expect(report.skipped.locked).toBe(0);
    expect(restoreRef(w.id)).toEqual({ ref: `refs/heads/${w.branch}` });
  });

  const stays: Array<[string, Parameters<typeof night>[0]]> = [
    ["idle for less than 7 days", { days: 6 }],
    ["with an open card", { arrange: (w) => { db.run("INSERT INTO tasks VALUES (?, 'review', 0, NULL, ?)", [`c-${w.id}`, w.branch]); } }],
    ["with a process inside", { open: true }],
    ["while the cleanup only lists", { listOnly: true }],
    ["with unsaved work", { arrange: (w) => writeFileSync(join(w.path, "a.txt"), "changed\n") }],
    ["with a chat still open", { arrange: (w) => { db.run("UPDATE topics SET archived = 0 WHERE worktree_id = ?", [w.id]); } }],
  ];
  for (const [why, opts] of stays) {
    it(`keeps the folder and its lock ${why}`, async () => {
      const { w, report, locked } = await night(opts);
      expect(existsSync(w.path)).toBe(true);
      expect(locked).toBe(true);
      expect(report.removed.count).toBe(0);
    });
  }

  it("a dry run counts it and touches nothing", async () => {
    const { w, report, locked } = await night({ apply: false });
    expect(report.removed.paths).toEqual([w.path]);
    expect(existsSync(w.path)).toBe(true);
    expect(locked).toBe(true);
    expect(restoreRef(w.id)).toEqual({ ref: null });
  });
});
