// The worlds the two cleanup parity files build, and the driver they ask.
// What Bun did on a world of its own is recorded next to each file.
import { afterAll, afterEach, setDefaultTimeout } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { startDriver } from "./driver";

const bases: string[] = [];
let made: string | null = null;
/** Windows may still hold a file of a git that just ended: the next call tries again. */
function clear() {
  for (const base of bases.splice(0)) try { rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { bases.push(base); }
}

/** The driver of one test file, with its hooks: a hook belongs to the file that registers it. */
export function openWorlds() {
  const driver = startDriver();
  afterEach(clear);
  afterAll(() => {
    driver.stop();
    if (made) bases.push(made);
    made = null;
    clear();
  });
  // A case may start fifty gits, on a machine that is busy with others.
  setDefaultTimeout(180_000);
  return driver;
}

export const DAY = 86_400_000;
export const NOW = Date.now();
export type Json = Record<string, unknown>;

// Who and when are fixed, so that a fixture has the same commit ids on every run, whatever the caller exports.
const WHEN = {
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@localhost", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@localhost",
};
export function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...WHEN }, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Big enough to weigh something on every filesystem. */
export function put(path: string, text = "x".repeat(8192)) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function commit(dir: string, file: string) {
  put(join(dir, file), file);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", file);
}

const SCHEMA = `
  CREATE TABLE worktrees (id TEXT, project_id TEXT, abs_path TEXT, mode TEXT, status TEXT, archived_checkout_ref TEXT, created_at TEXT, branch_name TEXT);
  CREATE TABLE projects (slug TEXT, path TEXT);
  CREATE TABLE app_settings (worktree_root TEXT);
  CREATE TABLE topics (id TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER, session_key TEXT);
  CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT, prior_branch TEXT, base_branch TEXT, past_delivery_branches TEXT);
  CREATE TABLE task_attempts (task_id TEXT, worktree_id TEXT, state TEXT, created_at TEXT, ended_at TEXT);
  CREATE TABLE task_comments (task_id TEXT, kind TEXT, created_at TEXT);
  CREATE TABLE messages (session_key TEXT, timestamp TEXT);
  CREATE TABLE subagents (cwd TEXT, state TEXT, ended_at TEXT, session_key TEXT);
  CREATE TABLE retirements (kind TEXT, ref_id TEXT, reason TEXT);`;

export interface World { base: string; repo: string; root: string; wt: string; dbPath: string; sql(sql: string): void }

/** The repository every world starts from, made once and copied. */
function template(): string {
  if (made) return made;
  const base = realpathSync(mkdtempSync(join(tmpdir(), "parity-clean-")));
  sh(base, "init", "-q", "-b", "main", "--template=");
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@localhost"], ["core.autocrlf", "false"]]) sh(base, "config", key!, value!);
  put(join(base, ".gitignore"), "node_modules\ndist\ntarget\ndata\n.env\n");
  commit(base, "a.txt");
  return (made = base);
}

/** A repository with its worktree `work` at `root/app/work`, and a database. */
export function world(change: (w: World) => void = () => {}): World {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "parity-clean-")));
  bases.push(base);
  const dbPath = join(base, "topics.db");
  const w: World = {
    base, repo: join(base, "repo"), root: join(base, "worktrees"), wt: join(base, "worktrees", "app", "work"), dbPath,
    sql(sql) { const db = new Database(dbPath); db.exec(sql); db.close(); },
  };
  w.sql(SCHEMA);
  cpSync(template(), w.repo, { recursive: true });
  mkdirSync(join(w.root, "app"), { recursive: true });
  sh(w.repo, "worktree", "add", "-q", "-b", "work", w.wt);
  change(w);
  return w;
}

/** Paths relative to the world, forward slashes; no sizes, quarantine stamps or ids of commits made now. */
export function norm(value: unknown, w: World): unknown {
  const text = JSON.stringify(value ?? null, (key, v) => {
    if (["bytes", "scanMs", "finishedAt", "freedBytes", "slimmedBytes", "ageMs", "inTrashBytes"].includes(key)) return undefined;
    return typeof v === "string" ? v.replaceAll(/\\+/g, "/").replaceAll(w.base.replaceAll("\\", "/"), "<base>") : v;
  });
  return JSON.parse(text.replaceAll(w.base.replaceAll("\\", "/"), "<base>").replaceAll(/\d{4}-\d\d-\d\d-\d{13}/g, "<stamp>").replaceAll(/\d+(\.\d)? (MB|bytes)/g, "<size>").replaceAll(/\([0-9a-f]{7,}\)/g, "(<sha>)"));
}

/**
 * What hangs from the clock of the run, written as a distance from it: instants,
 * days and stamps within 45 days of now. The dates a fixture fixes stay as they are.
 */
export function still(value: unknown): unknown {
  const near = (ms: number) => Math.abs(ms - NOW) < 45 * DAY;
  const hours = (ms: number) => `<now${Math.round((ms - NOW) / 3_600_000)}h>`;
  const day = Date.parse(new Date(NOW).toISOString().slice(0, 10));
  const words = (text: string) => text
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (t) => (near(Date.parse(t)) ? hours(Date.parse(t)) : t))
    .replace(/(\d{4}-\d\d-\d\d)T\d{6}Z/g, (t, d) => (near(Date.parse(d)) ? "<stamp>" : t))
    .replace(/\d{4}-\d\d-\d\d/g, (d) => (near(Date.parse(d)) ? `<day${Math.round((Date.parse(d) - day) / DAY)}>` : d))
    .replace(/(?<![\d.])\d{13}(\.\d+)?(?![\d])/g, (n) => (near(Number(n)) ? hours(Number(n)) : n));
  return JSON.parse(JSON.stringify(value ?? null), (_key, v) => (typeof v === "number" && near(v) ? hours(v) : typeof v === "string" ? words(v) : v));
}

/** The objects of a repository: a commit by its tree and message, the rest by id. */
function objects(repo: string): string[] {
  return sh(repo, "cat-file", "--batch-all-objects", "--batch-check=%(objecttype) %(objectname)").split("\n").filter(Boolean)
    .map((line) => (line.startsWith("commit ") ? `commit ${sh(repo, "show", "-s", "--format=%T %s", line.slice(7))}` : line));
}

/** Every file and folder left in a world, `.git` and the database aside. */
export function left(w: World): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git" || e.name.startsWith("topics.db")) continue;
      const path = join(dir, e.name);
      const name = relative(w.base, path).replaceAll("\\", "/").replaceAll(/\d{4}-\d\d-\d\d-\d{13}/g, "<stamp>");
      out.push(name);
      // The objects of a remote are told by what they hold: a commit made now has an id of its own.
      if (e.isDirectory() && e.name === "objects" && dir.endsWith(".git")) out.push(...objects(dir).map((o) => `${name}: ${o}`));
      else if (e.isDirectory()) walk(path);
    }
  };
  walk(w.base);
  return out.sort();
}

/** By tree: a residue is committed at the time of its side. */
export const refs = (w: World) => sh(w.repo, "for-each-ref", "--format=%(refname) %(tree)");

/** The Trash of a world: never the one of whoever runs this. */
export const trashOf = (w: World) => join(w.base, "trash");
export const reportsOf = (w: World) => join(w.base, "reports");

/** A remote that holds `main` and `work`: what `saved` asks of a folder. */
export function published(w: World) {
  const origin = join(w.base, "origin.git");
  sh(w.base, "init", "-q", "--bare", "-b", "main", "--template=", origin);
  sh(w.repo, "remote", "add", "origin", origin);
  // Git 2.48 and later writes `origin/HEAD` on a fetch, the git of the recorded answers did not.
  sh(w.repo, "config", "remote.origin.followRemoteHEAD", "never");
  sh(w.repo, "push", "-q", "origin", "main", "work");
}

/** What the cleanup wrote about a world, times and the ids of commits made now aside. */
export function written(w: World): unknown {
  const dir = reportsOf(w);
  if (!existsSync(dir)) return null;
  const json = (text: string) => {
    const value = JSON.parse(text) as Json;
    for (const key of ["startedAt", "finishedAt", "at", "freeBytesBefore", "freeBytesAfter"]) delete value[key];
    for (const r of (value.removed ?? []) as Json[]) delete r.at;
    return value;
  };
  const files = Object.fromEntries(readdirSync(dir).sort().map((name) => {
    const text = readFileSync(join(dir, name), "utf8");
    return [name, name.endsWith(".jsonl") ? text.trim().split("\n").map(json) : json(text)];
  }));
  return JSON.parse(JSON.stringify(norm(files, w)).replaceAll(/[0-9a-f]{12,64}/g, "<sha>"));
}
