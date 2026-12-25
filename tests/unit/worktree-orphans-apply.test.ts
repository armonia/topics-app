/**
 * The nightly command itself (`scripts/worktree-orphans.ts --apply`) on a made-up
 * repository, home and database: `worktree_gc_mode` decides whether it removes,
 * and what only a folder remembers is under a ref before the folder goes.
 * `trash`, `lsof` and `gh` are stand-ins: nothing of this machine is read or moved.
 *
 * @covers WORKTREE-09
 * @covers WORKTREE-19
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { slackMs } from "../helpers/time-slack";
import { gitEnv } from "../setup/bun-test-preload";

setDefaultTimeout(slackMs(60_000));

const SCRIPT = resolve(import.meta.dir, "../../scripts/worktree-orphans.ts");
const OLD = Math.floor(Date.now() / 1000) - 9 * 86_400;

describe.skipIf(process.platform === "win32")("worktree-orphans --apply and worktree_gc_mode", () => {
  let base: string, repo: string, side: string, idle: string, dbPath: string;
  let lone: string[];

  function git(cwd: string, ...args: string[]): { code: number; out: string } {
    const env = gitEnv({ GIT_AUTHOR_DATE: `${OLD} +0000`, GIT_COMMITTER_DATE: `${OLD} +0000` });
    const r = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdout: "pipe", stderr: "pipe", env });
    return { code: r.exitCode, out: new TextDecoder().decode(r.stdout).trim() };
  }

  /** A checkout quiet for 9 days whose reflog alone reaches one commit. */
  function quietCheckout(path: string, branch: string): string {
    expect(git(repo, "worktree", "add", "-q", "-b", branch, path, "main").code).toBe(0);
    expect(git(path, "commit", "-q", "--allow-empty", "-m", `only here: ${branch}`).code).toBe(0);
    const sha = git(path, "rev-parse", "HEAD").out;
    expect(git(path, "reset", "-q", "--hard", "HEAD~1").code).toBe(0);
    utimesSync(join(git(path, "rev-parse", "--absolute-git-dir").out, "logs", "HEAD"), OLD, OLD);
    utimesSync(path, OLD, OLD);
    return sha;
  }

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "orphans-apply-")));
    repo = join(base, "repo");
    side = join(base, "side");
    idle = join(base, "worktrees", "proj", "idle");
    dbPath = join(base, "topics.db");
    for (const d of ["bin", "home", "bin-trash", "worktrees/proj"]) mkdirSync(join(base, d), { recursive: true });
    const stub = (name: string, body: string) => { writeFileSync(join(base, "bin", name), `#!/bin/sh\n${body}\n`); chmodSync(join(base, "bin", name), 0o755); };
    stub("trash", `mv "$1" "${join(base, "bin-trash")}/"`);
    stub("lsof", "printf 'p1\\nn/\\n'");
    stub("gh", "exit 1");
    git(base, "init", "-q", "--bare", "-b", "main", "o.git");
    git(base, "init", "-q", "-b", "main", "repo");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    git(repo, "remote", "add", "origin", join(base, "o.git"));
    expect(git(repo, "push", "-q", "-u", "origin", "main").code).toBe(0);
    mkdirSync(join(base, "sweep"));
    writeFileSync(join(base, "sweep", "announced.json"), JSON.stringify({ at: new Date(0).toISOString() }));
    lone = [quietCheckout(side, "by-hand"), quietCheckout(idle, "topics/idle")];
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  function database(mode: string | Uint8Array | null | "no column"): void {
    const db = new Database(dbPath);
    db.run("CREATE TABLE worktrees (id TEXT, project_id TEXT, abs_path TEXT, branch_name TEXT, status TEXT, created_at TEXT)");
    db.run("CREATE TABLE topics (id TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER)");
    db.run("CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT)");
    db.run("CREATE TABLE task_attempts (task_id TEXT, worktree_id TEXT, state TEXT, created_at TEXT)");
    db.run("CREATE TABLE subagents (cwd TEXT, state TEXT, ended_at TEXT)");
    db.run("CREATE TABLE projects (slug TEXT, path TEXT)");
    db.run(`CREATE TABLE app_settings (worktree_root TEXT${mode === "no column" ? "" : ", worktree_gc_mode TEXT"})`);
    if (mode === "no column") db.run("INSERT INTO app_settings VALUES (NULL)");
    else db.prepare("INSERT INTO app_settings VALUES (NULL, ?)").run(mode);
    db.close();
  }

  function nightly(env: Record<string, string> = {}): string {
    const r = Bun.spawnSync([process.execPath, "run", SCRIPT, "--apply", "--db", dbPath], {
      cwd: repo, stdout: "pipe", stderr: "pipe",
      env: gitEnv({
        HOME: join(base, "home"), TOPICS_HOME: join(base, "home", ".topics"), PATH: `${join(base, "bin")}:${process.env.PATH}`,
        TOPICS_WORKTREES_DIR: join(base, "worktrees"), TOPICS_WORKTREE_SWEEP_DIR: join(base, "sweep"), TOPICS_WORKTREE_GC_MODE: "", XDG_CURRENT_DESKTOP: "test", ...env,
      }),
    });
    const out = new TextDecoder().decode(r.stdout) + new TextDecoder().decode(r.stderr);
    expect(r.exitCode, out).toBe(0);
    return out;
  }

  /** What `git gc` would do to anything no ref holds. */
  function forgottenAfterPrune(): string[] {
    git(repo, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all");
    expect(git(repo, "gc", "-q", "--prune=now").code).toBe(0);
    return lone.filter((sha) => git(repo, "cat-file", "-e", sha).code !== 0);
  }

  const state = (name: string, text: string) => writeFileSync(join(base, "sweep", name), text);
  const UNREADABLE: [string, () => void, Record<string, string>?][] = [
    ["list", () => database("list")],
    ["a value nobody knows", () => database("junk")],
    ["not text", () => database(new Uint8Array([1, 2]))],
    ["no such column, whatever the environment says", () => database("no column"), { TOPICS_WORKTREE_GC_MODE: "remove" }],
    ["remove, but the server's environment says list", () => { database("remove"); state("server-env.json", '{"mode":"list"}'); }],
    ["remove, but the server's environment cannot be read", () => { database("remove"); state("server-env.json", "{"); }],
    ["remove, but this environment says list", () => database("remove"), { TOPICS_WORKTREE_GC_MODE: "list" }],
    ["remove, but the switch-off file is there", () => { database("remove"); state("disabled", ""); }],
    ["the default, and nobody has been told yet", () => { database(null); rmSync(join(base, "sweep", "announced.json")); }],
    ["the default, told a moment ago", () => { database(null); state("announced.json", JSON.stringify({ at: new Date().toISOString() })); }],
    ["no database, whatever the environment says", () => {}, { TOPICS_WORKTREE_GC_MODE: "remove" }],
  ];
  for (const [name, prepare, env] of UNREADABLE) {
    test(`${name}: --apply prints the plan, no folder goes and no ref is written`, () => {
      prepare();
      const refs = git(repo, "for-each-ref").out;
      const out = nightly(env);
      expect([existsSync(side), existsSync(idle)], out).toEqual([true, true]);
      expect(git(repo, "for-each-ref").out).toBe(refs);
      expect(out).toContain("ORPHAN");
      expect(out).toContain("worktree_gc_mode");
    });
  }

  for (const [name, mode] of [["never set", null], ["saved", "saved"]] as const) {
    test(`${name}: both passes take a folder saved in full, and leave the trace that puts it back`, () => {
      database(mode);
      const out = nightly();
      expect([existsSync(side), existsSync(idle)], out).toEqual([false, false]);
      expect(forgottenAfterPrune()).toEqual([]);
      const report = JSON.parse(readFileSync(join(base, "sweep", "cleanup-last-nightly.json"), "utf8"));
      expect(report.removed.map((r: { path: string }) => r.path).sort()).toEqual([side, idle].sort());
      for (const r of report.removed) expect(r.archiveRefs.length, r.path).toBeGreaterThan(0);
      // Whole, in the Trash, and counted there instead of as freed.
      expect(existsSync(join(base, "bin-trash", "side")) && existsSync(join(base, "bin-trash", "idle"))).toBe(true);
      expect(report).toMatchObject({ trash: "used" });
      expect(report.inTrashBytes).toBeGreaterThan(0);
      expect(git(repo, "worktree", "list").out.split("\n")).toHaveLength(1);
    });

    test(`${name}: a branch the remote does not have keeps both folders, and no ref is written`, () => {
      database(mode);
      // Landed for the older rules (in the local main), published for nobody.
      for (const path of [side, idle]) {
        git(path, "commit", "-q", "--allow-empty", "-m", `local ${path}`);
        utimesSync(join(git(path, "rev-parse", "--absolute-git-dir").out, "logs", "HEAD"), OLD, OLD);
        git(repo, "merge", "-q", "--no-edit", git(path, "rev-parse", "HEAD").out);
      }
      git(repo, "update-ref", "refs/remotes/origin/main", "main");
      const refs = git(repo, "for-each-ref").out;
      const out = nightly();
      expect([existsSync(side), existsSync(idle)], out).toEqual([true, true]);
      expect(git(repo, "for-each-ref").out).toBe(refs);
      expect(out).toContain("commit non pubblicati");
    });
  }

  test("a system with no Trash: both folders go to Topics' own, with where they came from", () => {
    database(null);
    const out = nightly({ TOPICS_E2E: "1" });
    expect([existsSync(side), existsSync(idle)], out).toEqual([false, false]);
    const dir = join(base, "home", ".topics", "removed-folders");
    const cards = readdirSync(dir).map((id) => JSON.parse(readFileSync(join(dir, id, "entry.json"), "utf8")));
    expect(cards.map((c) => c.from).sort()).toEqual([side, idle].sort());
    expect(readdirSync(join(base, "bin-trash"))).toEqual([]);
  });

  test("remove: both passes take their folder, and the commits only it reached survive a prune", () => {
    database("remove");
    const out = nightly();
    expect([existsSync(side), existsSync(idle)], out).toEqual([false, false]);
    expect(forgottenAfterPrune()).toEqual([]);
  });

  test("remove, but the archive ref cannot be written: both folders stay", () => {
    database("remove");
    // A file where the refs' folder should be: git cannot create anything under it.
    mkdirSync(join(repo, ".git", "refs", "topics"), { recursive: true });
    writeFileSync(join(repo, ".git", "refs", "topics", "archive"), "");
    const out = nightly();
    expect([existsSync(side), existsSync(idle)], out).toEqual([true, true]);
    expect(out).toContain("non archiviati");
  });
});
