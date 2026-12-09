#!/usr/bin/env bun
/**
 * Idempotent legacy cleanup: merged local branches, closed-card worktrees,
 * long-paused channel jobs, old channel-service backups. Dry run by default.
 *
 *   bun scripts/legacy-cleanup.ts            # dry run, prints the numbers
 *   bun scripts/legacy-cleanup.ts --apply    # does it, then prints the numbers again
 *
 * Config (env, all optional): CLEANUP_REPO (default cwd), CLEANUP_DB (default <repo>/data/topics.db),
 * CLEANUP_CHANNELS_DIR (default ~/Library/Application Support/jarvis-channels), CLEANUP_BASE (default origin/main),
 * CLEANUP_LOG (JSON lines with the numbers). Everything is reversible: branch tips are logged,
 * worktrees only lose a clean checkout, jobs go to the archive file, backups go to the Trash.
 */
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync, appendFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";

const DAY = 86_400_000;
const apply = process.argv.includes("--apply");
const repo = process.env.CLEANUP_REPO || process.cwd();
const dbPath = process.env.CLEANUP_DB || join(repo, "data", "topics.db");
const channelsDir = process.env.CLEANUP_CHANNELS_DIR || join(homedir(), "Library", "Application Support", "jarvis-channels");
const base = process.env.CLEANUP_BASE || "origin/main";
const logPath = process.env.CLEANUP_LOG || join(homedir(), ".topics", "legacy-cleanup.jsonl");
const now = Date.now();

function git(...args: string[]): string {
  const p = Bun.spawnSync(["git", "-C", repo, ...args]);
  return p.stdout.toString();
}
function gitOk(dir: string, ...args: string[]): boolean {
  return Bun.spawnSync(["git", "-C", dir, ...args]).exitCode === 0;
}

type Card = { status: string; archived: number; updated_at: string | null; delivery_branch: string | null; base_branch: string | null; prior_branch: string | null; past: string | null };
function loadCards(): Card[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.query("SELECT status, archived, updated_at, delivery_branch, base_branch, prior_branch, past_delivery_branches AS past FROM tasks").all() as Card[];
  } finally {
    db.close();
  }
}
const isOpen = (c: Card) => c.status !== "done" && !c.archived;
const branchesOf = (c: Card) => [c.delivery_branch, c.base_branch, c.prior_branch, ...(c.past ?? "").split(/[\s,]+/)].filter((b): b is string => !!b);

type Worktree = { path: string; branch: string | null; head: string };
function listWorktrees(): Worktree[] {
  const out: Worktree[] = [];
  for (const block of git("worktree", "list", "--porcelain").split("\n\n")) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    if (!path) continue;
    out.push({ path, branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? null, head: /^HEAD (\w+)$/m.exec(block)?.[1] ?? "" });
  }
  return out;
}

const cards = loadCards();
const open = cards.filter(isOpen);
const cited = new Set(open.flatMap(branchesOf));

function mergedUncited(): string[] {
  const inUse = new Set(listWorktrees().map((w) => w.branch).filter(Boolean) as string[]);
  const cur = git("rev-parse", "--abbrev-ref", "HEAD").trim();
  return git("for-each-ref", "--merged", base, "--format=%(refname:short)", "refs/heads/")
    .split("\n").filter(Boolean)
    .filter((b) => b !== "main" && b !== cur && !cited.has(b) && !inUse.has(b));
}

function closedWorktrees(): { clean: Worktree[]; dirty: Worktree[] } {
  const closedAt = new Map<string, number>();
  for (const c of cards) {
    if (isOpen(c)) continue;
    const t = c.updated_at ? Date.parse(c.updated_at) : NaN;
    for (const b of branchesOf(c)) if (!Number.isNaN(t)) closedAt.set(b, Math.max(closedAt.get(b) ?? 0, t));
  }
  const clean: Worktree[] = [];
  const dirty: Worktree[] = [];
  for (const w of listWorktrees().slice(1)) {
    if (!w.branch || cited.has(w.branch)) continue;
    const t = closedAt.get(w.branch);
    if (t === undefined || now - t < 3 * DAY) continue;
    if (!existsSync(w.path)) { clean.push(w); continue; }
    const st = Bun.spawnSync(["git", "-C", w.path, "status", "--porcelain"]).stdout.toString().trim();
    (st ? dirty : clean).push(w);
  }
  return { clean, dirty };
}

// ---- jobs ----
const jobsFile = join(channelsDir, "jobs.json");
const archiveFile = join(channelsDir, "jobs-archiviati.json");
const sinceFile = join(channelsDir, "jobs-paused-since.json");
type Job = { id: string; paused?: boolean; enabled?: boolean } & Record<string, unknown>;
const isOff = (j: Job) => j.paused === true || j.enabled === false;
const readJson = <T>(p: string, d: T): T => { try { return JSON.parse(readFileSync(p, "utf8")) as T; } catch { return d; } };

function lastRuns(): Map<string, number> {
  const out = new Map<string, number>();
  const file = join(channelsDir, "channels.sqlite");
  if (!existsSync(file)) return out;
  try {
    const db = new Database(file, { readonly: true });
    try {
      for (const r of db.query("SELECT job, MAX(start) AS t FROM cron_runs GROUP BY job").all() as { job: string; t: number }[]) out.set(r.job, r.t);
    } finally { db.close(); }
  } catch { /* service db unreadable: fall back to the other evidence */ }
  return out;
}

/** Oldest evidence that a job was already off: first-seen registry, or the oldest sibling backup that shows it off. */
function pausedSince(jobs: Job[]): Map<string, number> {
  const since = new Map<string, number>();
  const reg = readJson<Record<string, number>>(sinceFile, {});
  for (const f of readdirSync(channelsDir)) {
    if (!/^jobs[.-].*\.json/.test(f) && !/^jobs\.json\.bak/.test(f)) continue;
    if (f === "jobs-archiviati.json" || f.startsWith("jobs-archiviati")) continue;
    const list = readJson<unknown>(join(channelsDir, f), null);
    if (!Array.isArray(list)) continue;
    const m = statSync(join(channelsDir, f)).mtimeMs;
    for (const j of list as Job[]) if (j?.id && isOff(j)) since.set(j.id, Math.min(since.get(j.id) ?? m, m));
  }
  // A job that is off and has not run for a long time has been off at least that long, bar a rare slow cron.
  const lastRun = lastRuns();
  for (const j of jobs) {
    if (!isOff(j)) { delete reg[j.id]; continue; }
    const lr = lastRun.get(j.id);
    if (lr !== undefined) since.set(j.id, Math.min(since.get(j.id) ?? lr, lr));
    reg[j.id] = reg[j.id] ?? now;
    since.set(j.id, Math.min(since.get(j.id) ?? reg[j.id], reg[j.id]));
  }
  if (apply) writeFileSync(sinceFile, JSON.stringify(reg));
  return since;
}
function staleJobs(): { jobs: Job[]; stale: Job[] } {
  if (!existsSync(jobsFile)) return { jobs: [], stale: [] };
  const jobs = readJson<Job[]>(jobsFile, []);
  const since = pausedSince(jobs);
  return { jobs, stale: jobs.filter((j) => isOff(j) && now - (since.get(j.id) ?? now) > 30 * DAY) };
}

// ---- backups ----
const MARK = /(\.bak|\.backup|\.prima|-prima-|\.last-good|^jobs\.backup)/;
function oldBackups(): string[] {
  if (!existsSync(channelsDir)) return [];
  const byType = new Map<string, { f: string; m: number }[]>();
  for (const f of readdirSync(channelsDir)) {
    if (f.startsWith("jobs-archiviati") || f === "jobs-paused-since.json") continue;
    const i = f.search(MARK);
    if (i < 0) continue;
    const type = i === 0 ? "jobs" : f.slice(0, i);
    const list = byType.get(type) ?? [];
    list.push({ f, m: statSync(join(channelsDir, f)).mtimeMs });
    byType.set(type, list);
  }
  const out: string[] = [];
  for (const list of byType.values()) {
    list.sort((a, b) => b.m - a.m);
    for (const x of list.slice(1)) if (now - x.m > 14 * DAY) out.push(x.f);
  }
  return out;
}

function numbers() {
  const w = closedWorktrees();
  return {
    mergedBranchesUncited: mergedUncited().length,
    closedCardWorktreesClean: w.clean.length,
    closedCardWorktreesDirty: w.dirty.length,
    pausedJobsOver30d: staleJobs().stale.length,
    backupsOver14d: oldBackups().length,
    localBranches: git("for-each-ref", "refs/heads/").split("\n").filter(Boolean).length,
    worktrees: listWorktrees().length,
    jobsFile: staleJobs().jobs.length,
  };
}

const before = numbers();
if (apply) {
  // 1. branches (tips are logged so any branch can be recreated)
  const br = mergedUncited();
  if (br.length) {
    const tips = git("for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads/").split("\n").filter((l) => br.includes(l.split(" ")[0]));
    mkdirSync(join(logPath, ".."), { recursive: true });
    appendFileSync(logPath.replace(/\.jsonl$/, "-branches.txt"), tips.join("\n") + "\n");
    for (let i = 0; i < br.length; i += 200) git("branch", "-D", ...br.slice(i, i + 200));
  }
  // 2. worktrees (clean only)
  for (const w of closedWorktrees().clean) {
    if (existsSync(w.path) && !gitOk(w.path, "diff", "--quiet")) continue;
    git("worktree", "remove", w.path);
  }
  git("worktree", "prune");
  // 3. jobs
  const { jobs, stale } = staleJobs();
  if (stale.length) {
    const ids = new Set(stale.map((j) => j.id));
    const archived = readJson<Job[]>(archiveFile, []);
    const have = new Set(archived.map((j) => j.id));
    writeFileSync(archiveFile + ".tmp", JSON.stringify([...archived, ...stale.filter((j) => !have.has(j.id))], null, 2));
    renameSync(archiveFile + ".tmp", archiveFile);
    const fresh = readJson<Job[]>(jobsFile, jobs).filter((j) => !ids.has(j.id));
    writeFileSync(jobsFile + ".tmp", JSON.stringify(fresh, null, 2));
    renameSync(jobsFile + ".tmp", jobsFile);
  }
  // 4. backups to the Trash
  const trash = join(homedir(), ".Trash");
  for (const f of oldBackups()) renameSync(join(channelsDir, f), join(trash, `${f}.${now}`));
}
const after = apply ? numbers() : before;
const line = { at: new Date(now).toISOString(), apply, before, after };
if (apply) { mkdirSync(join(logPath, ".."), { recursive: true }); appendFileSync(logPath, JSON.stringify(line) + "\n"); }
console.log(JSON.stringify(line, null, 2));
