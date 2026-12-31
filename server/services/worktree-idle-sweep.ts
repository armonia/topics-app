/**
 * The idle sweep: worktrees nobody touched for N days go, and before that their
 * regenerable folders go.
 *
 * WHY. On 2026-12-16 the Mac was at 97% (33 GB free) and `~/.topics/worktrees`
 * weighed ~215 GB across 253 worktrees. The nightly job
 * (`com.armonia.topics-worktree-sweep`, `scripts/worktree-orphans.ts --apply`)
 * reported "193 worktrees, 0 orphans": the orphan rule (WORKTREE-16) only looks at
 * worktrees nobody owns, so a stale worktree with a branch and a card attached was
 * never anybody's job. The declared rule ("the round removes worktrees idle for 7
 * days") was implemented nowhere. This module is that rule.
 *
 * Two thresholds, both configurable:
 *
 * Activity is the latest of the last commit, the reflog of HEAD and the mtime of
 * the changed or untracked files.
 *
 *   - after `slimAfterHours` (default 24) without activity, the regenerable folders
 *     go (`slimWorktree`: node_modules that are not symlinks, .next, dist next to a
 *     package.json, cargo's target, test-results, playwright-report, ...). The
 *     worktree stays, and so does every file git knows about.
 *   - after `removeAfterDays` (default 7) the whole worktree goes, with
 *     `git worktree remove` (never `--force`), only when ALL of these hold:
 *       - no change to tracked files and no untracked file;
 *       - its HEAD is on origin: `origin/<branch>` is the same commit, or HEAD is
 *         already in main;
 *       - no card in backlog / todo / in_progress / review uses it (backlog and
 *         todo are queued: `worktree-gc.ts` keeps them for the re-dispatch);
 *       - no process has a file open inside (cwd included), asked once per round
 *         and asked again, with a fresh lsof, right before the removal;
 *       - no ignored file of its own that `git worktree remove` would delete
 *         without a word (`.env`, a local database: `own-ignored-file.ts`).
 *     The branch stays.
 *
 * When git cannot tell what HEAD is, or any other git question fails, the worktree
 * is left alone (`git-unreadable`): an unknown HEAD is never read as "in main".
 *
 * A worktree with commits that exist nowhere else (not on origin, not in main, no
 * merged pull request with that tip) is NEVER touched, not even slimmed: it is only
 * reported (`flagged`).
 *
 * Every round writes what it freed and what it skipped, with the reason, as counts
 * (`SweepReport`), to `last.json` and `history.jsonl` in the report directory
 * (`~/.topics/worktree-sweep`, or `TOPICS_WORKTREE_SWEEP_DIR`): plain files the hub
 * reads without asking Topics.
 *
 * The off switch, without touching the code: `TOPICS_WORKTREE_IDLE_SWEEP=off` (also
 * `0`, `false`, `no`) in the environment of the job, or a file named `disabled` in
 * the report directory (`touch ~/.topics/worktree-sweep/disabled`). A round that
 * finds it switched off touches nothing and writes a report that says why (`off`).
 *
 * The decision (`decideIdle`) is pure; the facts it reads come from git and the
 * caller (`collectIdleFacts`); `runIdleSweep` applies it, asking the facts again
 * right before a removal.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { Database } from "bun:sqlite";
import { taskOfWorktree } from "../../scripts/lib/git/worktree-task-of";
import { homedir } from "node:os";
import { join } from "node:path";
import { isWorktreeJunk, realDirtPaths } from "./worktree-junk";
import { directorySizeBytes, parseSlimSkip, slimWorktree, type SlimResult } from "../../scripts/lib/git/worktree-slim";
import { findOwnIgnoredFile, type OwnIgnoredResult } from "../../scripts/lib/git/own-ignored-file";
import { defaultRunGit } from "../../scripts/lib/git/own-commits";
import { salvageCheckout } from "./worktree-gc-salvage";
import type { CleanupGate } from "./cleanup-gate";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { OWNER_LOCK_PREFIX, lockOwned, lockedByTopics, readLockOffDisk, unlockOwned } from "./worktree-owner";

const HOUR_MS = 3_600_000;

/**
 * Where cargo is, for a job that does not inherit a login shell.
 *
 * launchd starts the nightly sweep with a bare PATH (`/usr/bin:/bin:...`) and
 * rustup installs into `~/.cargo/bin`, so `Bun.which` alone would miss it on the
 * very machine the sweep is for. `$CARGO` first (cargo itself sets it), then PATH,
 * then rustup's default home. `null`: no cargo, the caller falls back to `rm`.
 */
export function resolveCargo(env: Record<string, string | undefined> = process.env): string | null {
  if (env.CARGO && existsSync(env.CARGO)) return env.CARGO;
  const onPath = Bun.which("cargo", { PATH: env.PATH ?? "" });
  if (onPath) return onPath;
  const home = env.CARGO_HOME ?? join(env.HOME ?? homedir(), ".cargo");
  const bin = join(home, "bin", process.platform === "win32" ? "cargo.exe" : "cargo");
  return existsSync(bin) ? bin : null;
}
const DAY_MS = 24 * HOUR_MS;

export interface IdlePolicy {
  /** Idle days after which a clean, published worktree is removed. */
  removeAfterDays: number;
  /** Idle hours after which the regenerable folders of a worktree are freed. */
  slimAfterHours: number;
}

export const DEFAULT_IDLE_POLICY: IdlePolicy = { removeAfterDays: 7, slimAfterHours: 24 };

/**
 * The policy of a run: `--idle-days N` / `--slim-hours N` on the command line win
 * over `TOPICS_WORKTREE_IDLE_DAYS` / `TOPICS_WORKTREE_SLIM_HOURS`, which win over
 * the defaults. A value that is not a positive number is ignored, never read as 0
 * (0 would remove everything).
 */
export function idlePolicyFrom(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): IdlePolicy {
  const pick = (flag: string, envName: string, fallback: number): number => {
    const at = argv.indexOf(flag);
    for (const raw of [at >= 0 ? argv[at + 1] : undefined, env[envName]]) {
      const n = Number(raw);
      if (raw !== undefined && raw !== "" && Number.isFinite(n) && n > 0) return n;
    }
    return fallback;
  };
  const removeAfterDays = pick("--idle-days", "TOPICS_WORKTREE_IDLE_DAYS", DEFAULT_IDLE_POLICY.removeAfterDays);
  const slimAfterHours = Math.min(pick("--slim-hours", "TOPICS_WORKTREE_SLIM_HOURS", DEFAULT_IDLE_POLICY.slimAfterHours), removeAfterDays * 24);
  return { removeAfterDays, slimAfterHours };
}

/** Why a worktree was left alone, or why it was slimmed and not removed. Stable codes: the report counts them. */
export type SkipReason =
  | "main-checkout"
  | "locked"
  | "missing-folder"
  | "git-unreadable"
  | "open-process"
  | "process-probe-failed"
  | "recently-active"
  | "uncommitted-changes"
  | "untracked-files"
  | "card-probe-failed"
  | "active-card"
  | "not-on-origin"
  | "own-ignored-file"
  | "not-fully-saved";

export interface IdleFacts {
  path: string;
  /** The main checkout of the repository the worktree belongs to. */
  repo: string;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
  exists: boolean;
  /** `git status` answered. When false nothing below about the tree can be trusted. */
  gitOk: boolean;
  /** A tracked file is modified, staged or deleted (tooling junk aside). */
  dirty: boolean;
  /** An untracked file that is not ignored (tooling junk aside). */
  untracked: boolean;
  /** HEAD is in main (origin/main or the local main). */
  inMain: boolean;
  /** `origin/<branch>` is exactly HEAD. */
  sameAsOrigin: boolean;
  /** HEAD holds commits found nowhere else: not on origin, not in main, no merged PR with that tip. */
  unpublished: boolean;
  /** The latest of the last commit, the reflog of HEAD and the changed files. */
  lastActivityMs: number;
  /** A process has a file open inside; null when the probe could not answer. */
  openProcess: boolean | null;
  /** The card in backlog / todo / in_progress / review using it; null when none; undefined when it could not be told. */
  activeCard: string | null | undefined;
  /** The worktree's own ignored file; null when not checked (only asked of removal candidates). */
  ownIgnored: OwnIgnoredResult | null;
}

export type IdleDecision =
  | { action: "flag"; reason: "unpublished-commits" }
  | { action: "skip"; reason: SkipReason }
  | { action: "slim"; blocked: SkipReason | null }
  | { action: "remove" };

/** The first reason that holds, in order: what the round does with one worktree. */
export function decideIdle(f: IdleFacts, now: number, policy: IdlePolicy = DEFAULT_IDLE_POLICY): IdleDecision {
  const skip = (reason: SkipReason): IdleDecision => ({ action: "skip", reason });
  if (f.isMain) return skip("main-checkout");
  if (f.locked) return skip("locked");
  if (!f.exists) return skip("missing-folder");
  if (!f.gitOk) return skip("git-unreadable");
  // Before anything that could touch the folder: work that exists nowhere else is only reported.
  if (f.unpublished) return { action: "flag", reason: "unpublished-commits" };
  if (f.openProcess === null) return skip("process-probe-failed");
  if (f.openProcess) return skip("open-process");
  const idleMs = now - f.lastActivityMs;
  if (idleMs < policy.slimAfterHours * HOUR_MS) return skip("recently-active");
  if (idleMs < policy.removeAfterDays * DAY_MS) return { action: "slim", blocked: null };
  const blocked = removalBlocker(f);
  return blocked ? { action: "slim", blocked } : { action: "remove" };
}

function removalBlocker(f: IdleFacts): SkipReason | null {
  if (f.dirty) return "uncommitted-changes";
  if (f.untracked) return "untracked-files";
  if (f.activeCard === undefined) return "card-probe-failed";
  if (f.activeCard !== null) return "active-card";
  if (!f.sameAsOrigin && !f.inMain) return "not-on-origin";
  if (f.ownIgnored === null || !f.ownIgnored.ok) return "git-unreadable";
  if (f.ownIgnored.path !== null) return "own-ignored-file";
  return null;
}

// ── Facts ─────────────────────────────────────────────────────────────────

export interface WorktreeEntry {
  path: string;
  repo: string;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
}

const GIT_TIMEOUT_MS = 30_000;

/** The same question as `git`, asked without blocking the event loop of the server. */
function gitAsync(cwd: string, args: string[]): Promise<{ out: string; code: number }> {
  return new Promise((resolve) => {
    execFile("git", ["--no-optional-locks", "-C", cwd, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, maxBuffer: 64 << 20 }, (err, stdout) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? (err as { code: number }).code : 1) : 0;
      resolve({ out: String(stdout ?? "").trim(), code });
    });
  });
}

function git(cwd: string, args: string[]): { out: string; code: number } {
  const r = spawnSync("git", ["--no-optional-locks", "-C", cwd, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 << 20,
  });
  return { out: (r.stdout ?? "").trim(), code: r.error || r.signal ? 128 : (r.status ?? 128) };
}

/** `git worktree list --porcelain` of one repository, read as entries. */
export function listWorktrees(repo: string): WorktreeEntry[] {
  const r = git(repo, ["worktree", "list", "--porcelain"]);
  if (r.code !== 0) return [];
  const blocks = r.out.split("\n\n").filter(Boolean);
  const main = blocks[0]?.split("\n")[0]?.slice("worktree ".length) ?? repo;
  return blocks.map((block, i) => {
    const lines = block.split("\n");
    const field = (key: string) => lines.find((l) => l === key || l.startsWith(`${key} `))?.slice(key.length + 1);
    return {
      path: field("worktree")!,
      repo: main,
      branch: field("branch")?.replace(/^refs\/heads\//, "") ?? null,
      isMain: i === 0,
      locked: lines.some((l) => l === "locked" || l.startsWith("locked ")),
    };
  });
}

/** `listWorktrees` without blocking the event loop. */
export async function listWorktreesAsync(repo: string): Promise<WorktreeEntry[]> {
  const r = await gitAsync(repo, ["worktree", "list", "--porcelain"]);
  if (r.code !== 0) return [];
  const blocks = r.out.split("\n\n").filter(Boolean);
  const main = blocks[0]?.split("\n")[0]?.slice("worktree ".length) ?? repo;
  return blocks.map((block, i) => {
    const lines = block.split("\n");
    const field = (key: string) => lines.find((l) => l === key || l.startsWith(`${key} `))?.slice(key.length + 1);
    return {
      path: field("worktree")!,
      repo: main,
      branch: field("branch")?.replace(/^refs\/heads\//, "") ?? null,
      isMain: i === 0,
      locked: lines.some((l) => l === "locked" || l.startsWith("locked ")),
    };
  });
}

/**
 * The paths every process has open, cwd included, read once per round. null when
 * lsof could not answer: then no worktree can be called unused. lsof exits 1 when
 * it could not look into some process, with a good answer on stdout.
 */
export function openPathsProbe(): string[] | null {
  const r = spawnSync("lsof", ["-w", "-Fn"], { encoding: "utf8", maxBuffer: 512 << 20, timeout: 120_000 });
  if (r.error || r.signal || !r.stdout) return null;
  return r.stdout.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
}

/** The same question as `openPathsProbe`, without blocking the event loop of the server that asks it. */
export function openPathsProbeAsync(bin = "lsof"): Promise<string[] | null> {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const done = (v: string[] | null) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const child = spawn(bin, ["-w", "-Fn"], { stdio: ["ignore", "pipe", "ignore"], timeout: 120_000 });
      const timer = setTimeout(() => { child.kill(); done(null); }, 120_000);
      child.stdout.on("data", (b: Buffer) => { out += b.toString("utf8"); });
      child.on("error", () => { clearTimeout(timer); done(null); });
      // lsof exits 1 with a good answer when it could not look into some process. A signal (killed,
      // out of memory) or a worse code leaves a partial list that says nothing about the rest: "I do not know".
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        done(signal || (code !== 0 && code !== 1) || !out ? null : out.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1)));
      });
    } catch {
      done(null);
    }
  });
}

/** Pids whose working directory is inside one of the names (`lsof -d cwd`), or null when lsof could not say. */
export function cwdPidsInsideAsync(names: readonly string[], bin = "lsof"): Promise<number[] | null> {
  return new Promise((resolve) => {
    let out = "";
    let settled = false;
    const done = (v: number[] | null) => { if (!settled) { settled = true; resolve(v); } };
    try {
      const child = spawn(bin, ["-w", "-d", "cwd", "-Fpn"], { stdio: ["ignore", "pipe", "ignore"], timeout: 120_000 });
      const timer = setTimeout(() => { child.kill(); done(null); }, 120_000);
      child.stdout.on("data", (b: Buffer) => { out += b.toString("utf8"); });
      child.on("error", () => { clearTimeout(timer); done(null); });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (signal || (code !== 0 && code !== 1)) return done(null);
        const pids: number[] = [];
        let pid = 0;
        for (const l of out.split("\n")) {
          if (l.startsWith("p")) pid = Number(l.slice(1));
          else if (l.startsWith("n/") && pid > 0 && openInside([l.slice(1)], names)) pids.push(pid);
        }
        done([...new Set(pids)].filter((p) => p !== process.pid && p !== process.ppid));
      });
    } catch {
      done(null);
    }
  });
}

/**
 * Stops the processes working inside the folder: SIGTERM, then SIGKILL after a short wait, but only
 * for the pids lsof still finds inside on a second look (a pid that ended may have been reused by
 * an unrelated process meanwhile; an lsof that cannot say kills nothing more).
 */
export async function stopProcessesInside(
  names: readonly string[],
  opts: { find?: (names: readonly string[]) => Promise<number[] | null>; graceMs?: number } = {},
): Promise<number[]> {
  const find = opts.find ?? cwdPidsInsideAsync;
  const pids = (await find(names)) ?? [];
  const send = (targets: readonly number[], signal: NodeJS.Signals) => {
    for (const p of targets) { try { process.kill(p, signal); } catch { /* already gone */ } }
  };
  if (pids.length === 0) return pids;
  send(pids, "SIGTERM");
  await new Promise((r) => setTimeout(r, opts.graceMs ?? 3000));
  const still = new Set((await find(names)) ?? []);
  send(pids.filter((p) => still.has(p)), "SIGKILL");
  return pids;
}

/** Does any of the open paths sit inside one of the worktree's names? */
export function openInside(openPaths: readonly string[], names: readonly string[]): boolean {
  return openPaths.some((p) => names.some((w) => p === w || p.startsWith(`${w}/`)));
}

export interface FactsContext {
  now: number;
  policy: IdlePolicy;
  /** From `openPathsProbe`, once per round. */
  openPaths: readonly string[] | null;
  /** The active card using this worktree, null when none, undefined when unknown. */
  activeCardFor: (path: string, branch: string | null) => string | null | undefined;
  /** True when a merged pull request had exactly `tip` as head (squash merges never put the tip in main). */
  landedByPr?: (branch: string, tip: string, repo: string) => boolean;
  /** The `own-ignored-file` check; injectable for tests. */
  ownIgnored?: (path: string, repo: string) => Promise<OwnIgnoredResult>;
}

function mtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

async function isAncestor(cwd: string, a: string, b: string): Promise<boolean> {
  return (await gitAsync(cwd, ["merge-base", "--is-ancestor", a, b])).code === 0;
}

async function revParse(cwd: string, ref: string): Promise<string | null> {
  const r = await gitAsync(cwd, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
  return r.code === 0 && r.out ? r.out : null;
}

/** The facts of one worktree, read from git. Read-only: `--no-optional-locks` keeps `status` from rewriting the index. */
export async function collectIdleFacts(e: WorktreeEntry, ctx: FactsContext): Promise<IdleFacts> {
  const base: IdleFacts = {
    path: e.path, repo: e.repo, branch: e.branch, isMain: e.isMain, locked: e.locked,
    exists: existsSync(e.path), gitOk: false, dirty: false, untracked: false, inMain: false,
    sameAsOrigin: false, unpublished: false, lastActivityMs: ctx.now, openProcess: null,
    activeCard: undefined, ownIgnored: null,
  };
  if (e.isMain || e.locked || !base.exists) return base;

  const gitDir = await gitAsync(e.path, ["rev-parse", "--absolute-git-dir"]);
  if (gitDir.code !== 0) return base;
  const status = await gitAsync(e.path, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  if (status.code !== 0) return base;
  const lines = status.out.split("\n").filter(Boolean);
  const untracked = lines.some((l) => l.startsWith("?? ") && !isWorktreeJunk(l.slice(3).replace(/^"|"$/g, "")));
  const dirty = realDirtPaths(lines.filter((l) => !l.startsWith("?? ")).join("\n")).length > 0;

  // Activity: the last commit, the reflog of HEAD (commit, checkout, reset, rebase) and
  // the files being worked on. Not the index (a read-only `git status` elsewhere can
  // rewrite it) nor the folder (slimming it would restart the clock).
  const commitSec = Number((await gitAsync(e.path, ["log", "-1", "--format=%ct", "HEAD"])).out);
  const lastActivityMs = Math.max(
    Number.isFinite(commitSec) ? commitSec * 1000 : 0,
    mtimeMs(join(gitDir.out, "logs", "HEAD")),
    ...realDirtPaths(lines.join("\n")).slice(0, 200).map((rel) => mtimeMs(join(e.path, rel))),
  );

  // An unknown HEAD is a git error, never "in main": a detached worktree with a
  // commit of its own would otherwise go, and the commit with it.
  const head = await revParse(e.path, "HEAD");
  if (head === null) return base;
  const mains: string[] = [];
  for (const r of ["refs/remotes/origin/main", "refs/heads/main"]) if ((await revParse(e.path, r)) !== null) mains.push(r);
  let inMain = false;
  for (const m of mains) if (await isAncestor(e.path, head, m)) { inMain = true; break; }
  const originTip = e.branch ? await revParse(e.path, `refs/remotes/origin/${e.branch}`) : null;
  const sameAsOrigin = originTip === head;
  const onOrigin = sameAsOrigin || (originTip !== null && (await isAncestor(e.path, head, originTip)));
  const unpublished = !inMain && !onOrigin && !(e.branch && ctx.landedByPr?.(e.branch, head, e.repo));

  let real = e.path;
  try { real = realpathSync(e.path); } catch { /* listed path only */ }
  const openProcess = ctx.openPaths === null ? null : openInside(ctx.openPaths, [e.path, real]);
  const facts: IdleFacts = {
    ...base, gitOk: true, dirty, untracked, inMain, sameAsOrigin, unpublished, lastActivityMs,
    openProcess, activeCard: ctx.activeCardFor(e.path, e.branch),
  };
  // The costly question (`status --ignored`) only for what would otherwise be removed.
  if (decideIdle({ ...facts, ownIgnored: { ok: true, path: null } }, ctx.now, ctx.policy).action === "remove") {
    facts.ownIgnored = await (ctx.ownIgnored ?? ((p, repo) => findOwnIgnoredFile(p, repo)))(e.path, e.repo);
  }
  return facts;
}

/**
 * The card statuses that hold a worktree. `backlog` and `todo` are queued: a
 * re-dispatch reuses the tree, and `worktree-gc.ts` keeps them for that.
 */
export const ACTIVE_CARD_STATUSES: ReadonlySet<string> = new Set(["backlog", "todo", "in_progress", "review"]);
const ACTIVE_CARD_SQL_LIST = [...ACTIVE_CARD_STATUSES].map((s) => `'${s}'`).join(",");

/**
 * `activeCardFor` over a database opened read-only: the card of the worktree's row
 * (worktree -> topic -> task, else the latest attempt: `taskOfWorktree`), and any
 * unarchived active card that delivers on the worktree's branch. Without a
 * database every answer is "unknown", so nothing is removed (slimming still runs).
 */
export function activeCardLookup(dbPath: string | null): { activeCardFor: FactsContext["activeCardFor"]; close: () => void } {
  if (!dbPath) return { activeCardFor: () => undefined, close: () => {} };
  let db: Database;
  try {
    db = new Database(dbPath, { readonly: true });
  } catch {
    return { activeCardFor: () => undefined, close: () => {} };
  }
  return { activeCardFor: activeCardOver(db), close: () => db.close() };
}

/** `activeCardFor` over a database somebody else owns (the running server's). */
export function activeCardOver(db: Pick<Database, "prepare">): FactsContext["activeCardFor"] {
  const active = (status: string | undefined, archived: unknown) => !!status && ACTIVE_CARD_STATUSES.has(status) && !archived;
  const activeCardFor = (path: string, branch: string | null): string | null | undefined => {
    try {
      let real = path;
      try { real = realpathSync(path); } catch { /* gone: the path as listed */ }
      const rows = db.prepare("SELECT id FROM worktrees WHERE abs_path IN (?, ?)").all(path, real) as Array<{ id: string }>;
      for (const r of rows) {
        const t = taskOfWorktree(db as Database, r.id);
        if (t.taskId && active(t.status, t.archived)) return t.taskId;
      }
      if (branch) {
        try {
          const t = db.prepare(
            `SELECT id, status, archived FROM tasks WHERE delivery_branch = ? AND status IN (${ACTIVE_CARD_SQL_LIST}) AND COALESCE(archived, 0) = 0 LIMIT 1`,
          ).get(branch) as { id?: string; status?: string; archived?: number } | null;
          if (t?.id && active(t.status, t.archived)) return t.id;
        } catch { /* an older database has no delivery_branch: the row is the only link */ }
      }
      return null;
    } catch {
      return undefined;
    }
  };
  return activeCardFor;
}

// ── The round ─────────────────────────────────────────────────────────────

export interface SweepReport {
  version: 1;
  startedAt: string;
  /** Why the round touched nothing because it is switched off; null when it ran. */
  off: string | null;
  finishedAt: string;
  /** False on a dry run: nothing was touched, the counts say what would have been. */
  apply: boolean;
  policy: IdlePolicy;
  worktrees: number;
  /** `inTrashBytes`: the part of `bytes` that only moved to the Trash, so it is not in `freedBytes`. */
  removed: { count: number; bytes: number; inTrashBytes?: number; paths: string[] };
  /** `cargoCleaned`: how many of `dirs` were cargo `target` folders emptied by `cargo clean`. */
  slimmed: { worktrees: number; dirs: number; bytes: number; cargoCleaned: number };
  /** removed.bytes (less what only moved to the Trash) + slimmed.bytes. */
  freedBytes: number;
  /** Folders the cleanup gate kept, each with its reason. */
  unsaved?: Array<{ path: string; reason: string }>;
  /** Worktrees left alone, by reason. */
  skipped: Partial<Record<SkipReason, number>>;
  /** Worktrees idle past the removal threshold that were slimmed but kept, by reason. */
  removalBlocked: Partial<Record<SkipReason, number>>;
  /** Worktrees with commits found nowhere else: never touched, only reported. */
  flagged: { path: string; branch: string | null }[];
  errors: { path: string; message: string }[];
}

export interface SweepDeps extends FactsContext {
  apply: boolean;
  /**
   * `worktree_gc_mode` is `list`: the round only counts, whatever `apply` says. Required, and
   * asked again before every folder, so that no caller can forget it and a switch mid-round holds.
   */
  listOnly: () => boolean;
  /**
   * The cleanup gate (`cleanup-gate.ts`): asked before a folder is touched and again right before it goes, and the one
   * that takes it away. In `saved` a kept worktree stays whole, not slimmed.
   */
  gate?: CleanupGate;
  /**
   * Regenerable folders of one worktree; default `slimWorktree` with `dist` next to
   * a package.json and cargo's `target` emptied by `cargo clean` (rm without cargo).
   */
  slim?: (path: string) => Promise<SlimResult>;
  /**
   * The lsof asked again right before each removal (default `openPathsProbe`):
   * the round's first answer can be minutes old by then.
   */
  probeOpenPaths?: () => readonly string[] | null | Promise<readonly string[] | null>;
  /** Called once the folder is cleared for removal and before the last lsof: stops the processes working inside it (only the session-end reap sets it). */
  stopInside?: (names: readonly string[]) => Promise<unknown>;
  /** The session reap may lift Topics' own lock after checking that its owner is finished. */
  unlockTopicsLocks?: boolean;
  /** Last synchronous check before removing the checkout, after the process probe. */
  beforeRemove?: (entry: WorktreeEntry) => boolean;
  /** Where the off switch is read: default `process.env` and `sweepReportDir()`. */
  env?: NodeJS.ProcessEnv;
  switchDir?: string;
  /** Removes the worktree, never with `--force`; resolves false when git refused. */
  remove?: (entry: WorktreeEntry) => Promise<boolean>;
  log?: (line: string) => void;
}

function defaultRemove(e: WorktreeEntry): Promise<boolean> {
  return gitAsync(e.repo, ["worktree", "remove", e.path]).then((r) => r.code === 0);
}

function defaultSlim(path: string): Promise<SlimResult> {
  return slimWorktree(path, parseSlimSkip(process.env.TOPICS_WORKTREE_SLIM_SKIP), { siblingProofs: true, cargo: resolveCargo() });
}

function bump(map: Partial<Record<SkipReason, number>>, reason: SkipReason): void {
  map[reason] = (map[reason] ?? 0) + 1;
}

const OFF_VALUES: ReadonlySet<string> = new Set(["off", "0", "false", "no"]);

/**
 * Why the idle sweep is switched off, or null when it runs: `TOPICS_WORKTREE_IDLE_SWEEP`
 * set to off / 0 / false / no, or a file named `disabled` in `dir`.
 */
export function idleSweepOffReason(env: NodeJS.ProcessEnv = process.env, dir: string = sweepReportDir(env)): string | null {
  const raw = env.TOPICS_WORKTREE_IDLE_SWEEP?.trim().toLowerCase();
  if (raw && OFF_VALUES.has(raw)) return `TOPICS_WORKTREE_IDLE_SWEEP=${env.TOPICS_WORKTREE_IDLE_SWEEP}`;
  const file = join(dir, "disabled");
  return existsSync(file) ? `${file} exists` : null;
}

export async function runIdleSweep(entries: readonly WorktreeEntry[], deps: SweepDeps): Promise<SweepReport> {
  const log = deps.log ?? (() => {});
  const slim = deps.slim ?? defaultSlim;
  const remove = deps.remove ?? defaultRemove;
  const probeOpenPaths = deps.probeOpenPaths ?? openPathsProbe;
  const env = deps.env ?? process.env;
  const off = idleSweepOffReason(env, deps.switchDir ?? sweepReportDir(env));
  // A caller that says nothing gets the harmless answer.
  const acts = (): boolean => deps.apply && deps.listOnly?.() === false;
  const report: SweepReport = {
    version: 1, startedAt: new Date(deps.now).toISOString(), off, finishedAt: "", apply: acts(), policy: deps.policy,
    worktrees: entries.length, removed: { count: 0, bytes: 0, paths: [] }, slimmed: { worktrees: 0, dirs: 0, bytes: 0, cargoCleaned: 0 },
    freedBytes: 0, skipped: {}, removalBlocked: {}, flagged: [], errors: [],
  };

  const doSlim = async (e: WorktreeEntry): Promise<void> => {
    if (deps.gate?.savedOnly()) return;
    if (!acts()) { report.slimmed.worktrees++; return; }
    const r = await slim(e.path);
    if (r.removed.length > 0) {
      report.slimmed.worktrees++;
      report.slimmed.dirs += r.removed.length;
      report.slimmed.bytes += r.bytes;
      report.slimmed.cargoCleaned += r.removed.filter((d) => d.via === "cargo clean").length;
      log(`slimmed ${e.path}: ${r.removed.map((d) => d.relPath).join(", ")} (${r.bytes} bytes)`);
    }
    for (const err of r.errors) report.errors.push({ path: join(e.path, err.relPath), message: err.message });
  };

  if (off) {
    log(`idle sweep switched off (${off}): nothing touched`);
    report.finishedAt = new Date().toISOString();
    return report;
  }

  for (const e of entries) {
    let restoreLock: string | null = null;
    try {
      const lock = e.locked && deps.unlockTopicsLocks ? readLockOffDisk(e.path) : null;
      const ownedLock = lock && lockedByTopics(lock) ? lock.lockReason : null;
      const candidate = ownedLock ? { ...e, locked: false } : e;
      const d = decideIdle(await collectIdleFacts(candidate, deps), deps.now, deps.policy);
      if (d.action === "flag") {
        report.flagged.push({ path: e.path, branch: e.branch });
        log(`flagged ${e.path}: commits not on origin and not in main`);
      } else if (d.action === "skip") {
        bump(report.skipped, d.reason);
      } else if (d.action === "slim") {
        if (d.blocked) bump(report.removalBlocked, d.blocked);
        await doSlim(e);
      } else {
        if (!acts()) { report.removed.count++; report.removed.paths.push(e.path); continue; }
        // Ask again right before: the git facts first, and lsof LAST, so that nothing slow sits between
        // the answer that clears the folder and the removal (a session may have walked in meanwhile).
        const bytes = await directorySizeBytes(e.path);
        const again = decideIdle(await collectIdleFacts(candidate, { ...deps, openPaths: [] }), deps.now, deps.policy);
        if (again.action !== "remove") {
          if (again.action === "skip") bump(report.skipped, again.reason);
          else if (again.action === "slim" && again.blocked) bump(report.removalBlocked, again.blocked);
          continue;
        }
        // Before anything is stopped or written for it: a folder in use, or not saved in full, is left as it is.
        const folder = { path: e.path, repo: e.repo, branch: e.branch };
        const stays = (why: string | null | undefined): boolean => {
          if (why) { bump(report.skipped, "not-fully-saved"); (report.unsaved ??= []).push({ path: e.path, reason: why }); }
          return !!why;
        };
        const notSaved = async (): Promise<boolean> => stays(await deps.gate?.unsaved(folder));
        if (await notSaved()) continue;
        let real = e.path;
        try { real = realpathSync(e.path); } catch { /* listed path only */ }
        // Saved first: when it cannot be, nobody inside is stopped for a folder that stays.
        let unsaved = await salvageCheckout(e.path, e.repo, defaultRunGit);
        if (!unsaved && deps.stopInside) {
          await deps.stopInside([e.path, real]);
          // Again for what they left behind while stopping; it writes nothing when nothing is new.
          unsaved = await salvageCheckout(e.path, e.repo, defaultRunGit);
        }
        if (unsaved) { report.errors.push({ path: e.path, message: unsaved }); continue; }
        if (await notSaved()) continue;
        if (ownedLock) {
          if (!(await unlockOwned(defaultRunGit, e.repo, e.path, (current) => current.lockReason === ownedLock))) {
            bump(report.skipped, "locked");
            continue;
          }
          restoreLock = ownedLock;
        }
        const fresh = await probeOpenPaths();
        if (fresh === null) { bump(report.skipped, "process-probe-failed"); continue; }
        if (openInside(fresh, [e.path, real])) { bump(report.skipped, "open-process"); continue; }
        if (deps.beforeRemove && !deps.beforeRemove(e)) continue;
        const byGate = deps.gate && !deps.remove;
        if (byGate && stays(await deps.gate!.remove(folder))) continue;
        if (byGate || await remove(e)) {
          restoreLock = null;
          report.removed.count++;
          report.removed.bytes += bytes;
          if (byGate) report.removed.inTrashBytes = (report.removed.inTrashBytes ?? 0) + bytes;
          report.removed.paths.push(e.path);
          log(`removed ${e.path} (${bytes} bytes), branch ${e.branch ?? "(detached)"} kept`);
        } else {
          report.errors.push({ path: e.path, message: "git worktree remove refused" });
        }
      }
    } catch (err) {
      report.errors.push({ path: e.path, message: (err as Error)?.message ?? String(err) });
    } finally {
      if (restoreLock && existsSync(e.path)) {
        const restored = await lockOwned(defaultRunGit, e.repo, e.path, restoreLock.slice(OWNER_LOCK_PREFIX.length)).catch(() => false);
        if (!restored) report.errors.push({ path: e.path, message: "git worktree lock could not be restored" });
      }
    }
  }
  report.freedBytes = report.removed.bytes - (report.removed.inTrashBytes ?? 0) + report.slimmed.bytes;
  report.finishedAt = new Date().toISOString();
  return report;
}

/** Where the rounds leave their report: `TOPICS_WORKTREE_SWEEP_DIR`, else `~/.topics/worktree-sweep`. */
export function sweepReportDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.TOPICS_WORKTREE_SWEEP_DIR || join(topicsHome(env), "worktree-sweep");
}

/** `last.json` (replaced whole, never half-written) and one line appended to `history.jsonl`. */
export function writeSweepReport(report: SweepReport, dir: string = sweepReportDir()): string {
  mkdirSync(dir, { recursive: true });
  const last = join(dir, "last.json");
  const tmp = `${last}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(report, null, 2)}\n`);
  renameSync(tmp, last);
  appendFileSync(join(dir, "history.jsonl"), `${JSON.stringify(report)}\n`);
  return last;
}

/** One line for the log of the launchd job. */
export function summarizeSweep(r: SweepReport): string {
  const mb = (b: number) => `${(b / 1_048_576).toFixed(1)} MB`;
  const counts = (m: Partial<Record<SkipReason, number>>) =>
    Object.entries(m).map(([k, v]) => `${k} ${v}`).join(", ") || "none";
  if (r.off) return `idle sweep switched off (${r.off}): ${r.worktrees} worktrees, nothing touched`;
  return [
    `idle sweep${r.apply ? "" : " (dry run)"}: ${r.worktrees} worktrees, idle > ${r.policy.removeAfterDays} d removes, > ${r.policy.slimAfterHours} h slims`,
    `  removed ${r.removed.count} (${mb(r.removed.bytes)}${r.removed.inTrashBytes ? `, ${mb(r.removed.inTrashBytes)} of it in the Trash: free only once emptied, and Topics never empties it` : ""}), slimmed ${r.slimmed.worktrees} worktrees / ${r.slimmed.dirs} folders (${mb(r.slimmed.bytes)}, ${r.slimmed.cargoCleaned} by cargo clean), freed ${mb(r.freedBytes)}`,
    `  skipped: ${counts(r.skipped)}`,
    `  slimmed but kept: ${counts(r.removalBlocked)}`,
    `  flagged (commits not published): ${r.flagged.length}${r.flagged.map((f) => `\n    ${f.path} ${f.branch ?? "(detached)"}`).join("")}`,
    ...(r.errors.length ? [`  errors: ${r.errors.length}${r.errors.map((e) => `\n    ${e.path}: ${e.message}`).join("")}`] : []),
  ].join("\n");
}
