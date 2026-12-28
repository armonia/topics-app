#!/usr/bin/env bun
/**
 * The worktrees of this repo, who owns each one, and which are ORPHANS.
 *
 * WHY. `git worktree list` showed 25 entries on 22/10/2026, four of them INSIDE the repo under
 * `.claude/worktrees` (1.6 GB that every `find` and `grep` of the checkout walked). Topics' own
 * worktrees are born in `~/.topics/worktrees` and `server/services/worktree-gc.ts` prunes them, but
 * it reads the table of worktrees it created, never `git worktree list`: the ones made by the desktop
 * app, by Claude Code subagents and by hand were nobody's job.
 *
 * An orphan is a worktree where ALL of these hold (each one is a reason to keep it):
 *   - it is not the main checkout, not locked, and not under one of Topics' worktree roots (worktree-gc's:
 *     the root the database's settings name, the default one and the past ones its rows prove);
 *   - no process has its working directory inside (`lsof`);
 *   - the tree is clean (any change, ignored files aside, keeps it);
 *   - nothing happened there for 7 days (last commit and folder mtime), because a branch that is
 *     "merged" is true of every worktree the moment it is born, at the tip of main;
 *   - its work is safe elsewhere: the branch tip is an ancestor of `origin/main`, or a merged pull
 *     request had exactly that tip as its head (squash merges never make the tip an ancestor).
 *
 *   bun run scripts/worktree-orphans.ts            print the table, remove nothing
 *   bun run scripts/worktree-orphans.ts --apply    move the orphans to the Trash, then `git worktree prune`,
 *                                                  then the idle sweep (`server/services/worktree-idle-sweep.ts`):
 *                                                  regenerable folders of worktrees idle 24 h go, clean published
 *                                                  worktrees idle N days (`--idle-days`, default 7) go, worktrees
 *                                                  with unpublished commits are only reported; the counts land in
 *                                                  `~/.topics/worktree-sweep/last.json` (without --apply: printed only)
 *                                                  Off switch for the idle sweep, no code to touch:
 *                                                  TOPICS_WORKTREE_IDLE_SWEEP=off, or `touch ~/.topics/worktree-sweep/disabled`
 *   bun run scripts/worktree-orphans.ts --check    exit 1 when the Topics worktree root has leaked: ghosts,
 *                                                  unregistered orphans, rows without a folder, or a scan over 2 s
 *                                                  (reads the database read-only: --db, TOPICS_DB, DATA_DIR, or the
 *                                                  `data/topics.db` of this repo's main checkout)
 *
 * `--apply` obeys the machine setting `worktree_gc_mode`, read from that database: with `list`, or when
 * it cannot be read, both passes print what they would do and remove nothing; with `saved` (the default)
 * they take only what `server/services/cleanup-gate.ts` calls saved in full, and slim nothing.
 * Commits only a folder's reflog, autostash or private refs reach are put under a ref before it goes.
 *
 * Only the folder goes (`trash`, never `rm`): the branch stays, and so does every commit on it.
 */
import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const MIN_IDLE_DAYS = 7;
const DAY_MS = 86_400_000;

export interface WorktreeFacts {
  path: string;
  branch: string | null;
  isMain: boolean;
  locked: boolean;
  /** Managed by `worktree-gc` (a worktree under `~/.topics/worktrees`). */
  boardManaged: boolean;
  liveProcess: boolean;
  dirty: boolean;
  /** The later of the last commit and the folder's mtime. */
  lastActivityMs: number;
  /** Tip is an ancestor of origin/main, or a merged PR had exactly this tip. */
  landed: boolean;
}

export interface Verdict {
  orphan: boolean;
  reason: string;
}

/** The first reason to KEEP the worktree, or the reason it is an orphan. */
export function verdict(w: WorktreeFacts, now: number): Verdict {
  const keep = (reason: string): Verdict => ({ orphan: false, reason });
  if (w.isMain) return keep("main checkout");
  if (w.boardManaged) return keep("managed by worktree-gc");
  if (w.locked) return keep("locked");
  if (w.liveProcess) return keep("a process is inside");
  if (w.dirty) return keep("uncommitted work");
  const idleDays = (now - w.lastActivityMs) / DAY_MS;
  if (idleDays < MIN_IDLE_DAYS) return keep(`active ${Math.floor(idleDays)} days ago`);
  if (!w.branch) return keep("detached HEAD");
  if (!w.landed) return keep("branch not in origin/main and no merged PR with this tip");
  return { orphan: true, reason: `idle ${Math.floor(idleDays)} days, clean, work landed` };
}

/** Who made it, read off the path: the only trace there is. */
export function ownerOf(path: string, repo: string, boardRoots: readonly string[] = []): string {
  if (path.startsWith(join(repo, ".claude", "worktrees", "agent-"))) return "Claude Code subagent";
  if (path.startsWith(join(repo, ".claude", "worktrees"))) return "desktop app session";
  if (boardRoots.some((r) => path.startsWith(`${r}/`))) return "Topics board card";
  if (path.includes("/scratchpad/")) return "agent session scratch";
  return "by hand, next to the repo";
}

const git = (args: string[], cwd: string): string => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

function mainCheckout(): string {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], process.cwd());
  return common.endsWith("/.git") ? common.slice(0, -"/.git".length) : process.cwd();
}

/**
 * Working directories of every process, once: the same probe `scripts/disk-report.ts` uses.
 * `null` means lsof could not answer (not installed, killed): nothing can then be called idle.
 * lsof exits 1 when it could not look into some process, with a good answer on stdout.
 */
function liveCwds(): string[] | null {
  const r = spawnSync("lsof", ["-d", "cwd", "-Fn"], { encoding: "utf8", maxBuffer: 64 << 20 });
  if (r.error || r.signal || !r.stdout) return null;
  return r.stdout.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
}

function mergedPrHeads(branch: string, repo: string): string[] {
  try {
    const out = execFileSync("gh", ["pr", "list", "--head", branch, "--state", "merged", "--json", "headRefOid", "--jq", ".[].headRefOid"], {
      cwd: repo,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
    });
    return out.split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/** Dirty unless git says clean: a failed `git status` (corrupt index, ownership) is not "clean". */
function isDirty(path: string): boolean {
  // Read-only: a plain `status` may rewrite the index, and the idle sweep that runs next must not read that as activity.
  const r = spawnSync("git", ["--no-optional-locks", "status", "--porcelain"], { cwd: path, encoding: "utf8" });
  return r.status !== 0 || r.stdout.trim() !== "";
}

function collect(repo: string, now: number, boardRoots: readonly string[]): WorktreeFacts[] {
  const cwds = liveCwds();
  const entries = git(["worktree", "list", "--porcelain"], repo).split("\n\n").filter(Boolean);
  return entries.map((block, i) => {
    const field = (key: string): string | undefined => block.split("\n").find((l) => l === key || l.startsWith(`${key} `))?.slice(key.length + 1);
    const path = field("worktree")!;
    const branch = field("branch")?.replace("refs/heads/", "") ?? null;
    const exists = existsSync(path);
    const tip = branch ? git(["rev-parse", branch], repo) : "";
    const ancestor = branch ? spawnSync("git", ["merge-base", "--is-ancestor", branch, "origin/main"], { cwd: repo }).status === 0 : false;
    const lastCommit = exists ? Number(git(["log", "-1", "--format=%ct"], path)) * 1000 : 0;
    return {
      path,
      branch,
      isMain: i === 0,
      locked: block.split("\n").some((l) => l === "locked" || l.startsWith("locked ")),
      boardManaged: boardRoots.some((r) => path.startsWith(`${r}/`)),
      liveProcess: cwds === null || cwds.some((c) => c === path || c.startsWith(`${path}/`)),
      dirty: !exists || isDirty(path),
      lastActivityMs: exists && lastCommit > 0 ? Math.max(lastCommit, statSync(path).mtimeMs) : now,
      landed: ancestor || (branch !== null && tip !== "" && mergedPrHeads(branch, repo).includes(tip)),
    };
  });
}

/**
 * The database of this installation: an explicit `--db` (the only candidate then:
 * a wrong path must not quietly check another database), else TOPICS_DB,
 * DATA_DIR, or the `data/topics.db` of the main checkout. Null when none exists.
 */
function findDatabase(): { dbPath: string | null; tried: string[] } {
  const at = process.argv.indexOf("--db");
  const dataDir = process.env.DATA_DIR ?? process.env.TOPICS_DATA_DIR;
  const tried = at >= 0 ? [process.argv[at + 1] ?? ""] : [
    process.env.TOPICS_DB,
    dataDir ? join(dataDir, "topics.db") : undefined,
    join(mainCheckout(), "data", "topics.db"),
  ].filter((p): p is string => !!p);
  return { dbPath: tried.find((p) => existsSync(p)) ?? null, tried };
}

if (import.meta.main && process.argv.includes("--check")) {
  const { dbPath, tried } = findDatabase();
  if (!dbPath) {
    console.error(`no database found (tried ${tried.join(", ")}): the check cannot tell a leak from a tracked folder`);
    process.exit(2);
  }
  const { checkRoot, rootsOfDatabase } = await import("../server/services/worktree-root-check");
  const { rows, root, extraRoots, projects } = rootsOfDatabase(dbPath);
  const result = checkRoot({ rows, root, extraRoots, projectPaths: projects.map((p) => p.path) });
  for (const line of result.problems) console.log(line);
  for (const line of result.notes) console.log(line);
  const c = result.counts;
  console.log(`${root}: ${rows.length} rows, ${c.ghosts} ghosts, ${c.orphans} unregistered orphans, ${c.rowsWithoutFolder} rows without a folder, ${result.notes.length} to look at, scan ${Math.round(result.scanMs)} ms`);
  process.exit(result.exit);
} else if (import.meta.main && process.argv.includes("--check-projects")) {
  // Exit 1 when a project's own path is a worktree and it has no parent project.
  const { dbPath, tried } = findDatabase();
  if (!dbPath) {
    console.error(`no database found (tried ${tried.join(", ")})`);
    process.exit(2);
  }
  const { runProjectsCheck } = await import("../server/services/project-worktree-check");
  const { rootsOfDatabase } = await import("../server/services/worktree-root-check");
  process.exit(runProjectsCheck(dbPath, rootsOfDatabase(dbPath).root));
} else if (import.meta.main) {
  const repo = mainCheckout();
  const now = Date.now();
  const asked = process.argv.includes("--apply");
  // Topics' roots come from its database: a root set in Settings lives anywhere, and its
  // checkouts are worktree-gc's, never this script's. Without a database, only the default.
  const { dbPath } = findDatabase();
  const { rootsOfDatabase, worktreeGcModeOfDatabase } = await import("../server/services/worktree-root-check");
  const { cleanupMode } = await import("../server/services/worktree-gc-mode");
  const { sweepReportDir } = await import("../server/services/worktree-idle-sweep");
  // The switch-off file, a `list` in the server's environment and the first round hold this command too.
  const modeNow = () => cleanupMode(sweepReportDir(), worktreeGcModeOfDatabase(dbPath));
  const listOnly = (): boolean => modeNow().mode === "list";
  const apply = asked && !listOnly();
  const { createCleanupGate } = await import("../server/services/cleanup-gate");
  const { Database } = await import("bun:sqlite");
  const { folderTrash, usesSystemTrash } = await import("../server/services/topics-trash");
  // The same `trash` command this script has always used, found on the job's PATH.
  const toTrash = async (path: string) => {
    const r = spawnSync("trash", [path], { encoding: "utf8" });
    return { ok: r.status === 0, error: r.error?.message ?? (r.stderr ?? "").trim() };
  };
  const registry = apply && dbPath ? new Database(dbPath, { readonly: true }) : null;
  const gate = createCleanupGate({
    road: "nightly", mode: () => modeNow().mode, held: () => modeNow().held, db: registry, reportDir: sweepReportDir(),
    trash: usesSystemTrash() ? toTrash : folderTrash(registry),
  });
  if (asked) gate.begin();
  const { defaultWorktreeRootDir } = await import("../server/services/worktree-root");
  const boardRoots = dbPath ? (({ root, extraRoots }) => [root, ...extraRoots])(rootsOfDatabase(dbPath)) : [defaultWorktreeRootDir()];
  const rows = collect(repo, now, boardRoots).map((facts) => ({ facts, v: verdict(facts, now) }));
  const short = (p: string): string => p.replace(homedir(), "~");
  const insideRepo = (p: string): boolean => p.startsWith(`${join(repo, ".claude", "worktrees")}/`);
  for (const { facts, v } of rows) {
    const when = new Date(facts.lastActivityMs).toISOString().slice(0, 10);
    console.log(
      `${v.orphan ? "ORPHAN" : "keep  "}  ${ownerOf(facts.path, repo, boardRoots).padEnd(26)} ${when}  ${(facts.branch ?? "(detached)").padEnd(44)} ${short(facts.path)}  — ${v.reason}`,
    );
  }
  const orphans = rows.filter((r) => r.v.orphan);
  const inside = rows.filter((r) => !r.facts.isMain && insideRepo(r.facts.path));
  console.log(`\n${rows.length} worktrees, ${inside.length} inside the repo, ${orphans.length} orphans${apply ? "" : asked ? ` (worktree_gc_mode: list only, nothing goes: ${modeNow().held ?? "the setting says list, or cannot be read"})` : " (dry run; --apply removes them)"}`);
  if (apply) {
    const { createOnlyCopyGuard, salvageCheckout } = await import("../server/services/worktree-gc-salvage");
    const { defaultRunGit } = await import("../server/services/own-commits");
    const onlyCopy = createOnlyCopyGuard(defaultRunGit, () => repo);
    for (const { facts } of orphans) {
      if (listOnly()) break;
      const folder = { path: facts.path, repo, branch: facts.branch };
      // The gate twice: before a ref is written for a folder that stays, and right before it goes.
      const why = await gate.unsaved(folder) ?? await onlyCopy.keeps({ id: facts.path, absPath: facts.path, projectId: "" })
        ?? await salvageCheckout(facts.path, repo, defaultRunGit) ?? await gate.unsaved(folder);
      if (why) { console.log(`kept ${short(facts.path)}: ${why}`); continue; }
      const stayed = await gate.remove(folder);
      console.log(stayed ? `kept ${short(facts.path)}: ${stayed}` : `trashed ${short(facts.path)}`);
    }
    if (orphans.length && !gate.savedOnly()) git(["worktree", "prune"], repo);
  }

  // Second pass, over every worktree of every known repository: the idle rule
  // (server/services/worktree-idle-sweep.ts). Regenerable folders go after 24 h,
  // clean published worktrees after N days, unpublished commits are only reported.
  // Destructured on purpose: an `import()` kept whole is opaque to knip, which
  // would then call every export of the module used (check:deadcode-blindspots).
  const { idlePolicyFrom, listWorktrees, activeCardLookup, openPathsProbe, summarizeSweep, writeSweepReport } = await import(
    "../server/services/worktree-idle-sweep"
  );
  const { runNightSweep } = await import("../server/services/worktree-session-reap");
  const { readRootInputs } = await import("../server/services/worktree-root-check");
  const policy = idlePolicyFrom(process.argv);
  const projectRepos = dbPath ? readRootInputs(dbPath).projects.map((p) => p.path) : [];
  const repos = [...new Set([repo, ...projectRepos.filter((p) => existsSync(join(p, ".git")) && statSync(join(p, ".git")).isDirectory())])];
  const entries = repos.flatMap((r) => listWorktrees(r));
  const cards = activeCardLookup(dbPath);
  // Who owns a locked checkout. Written only when one is removed (its row, or the ref a reopened chat restores).
  const owners = dbPath ? new Database(dbPath, apply ? { readwrite: true } : { readonly: true }) : new Database(":memory:");
  owners.run("PRAGMA busy_timeout = 10000");
  owners.run("PRAGMA foreign_keys = ON");
  try {
    const report = await runNightSweep(entries, {
      apply,
      listOnly,
      gate: asked ? gate : undefined,
      now,
      policy,
      openPaths: openPathsProbe(),
      activeCardFor: cards.activeCardFor,
      landedByPr: (branch, tip, r) => mergedPrHeads(branch, r).includes(tip),
      log: (line) => console.log(line.replace(homedir(), "~")),
    }, { db: owners, roots: boardRoots });
    console.log(`\n${summarizeSweep(report).replaceAll(homedir(), "~")}`);
    if (asked) console.log(`report: ${short(writeSweepReport(report))}`);
    if (asked) {
      const { removed, inTrashBytes } = await gate.report({ ...report.skipped, ...report.removalBlocked }, [...(report.unsaved ?? []), ...report.flagged.map((f) => ({ path: f.path, reason: "unpublished-commits" }))]);
      console.log(`cleanup (${gate.mode()}): ${removed.length} folders removed, ${(inTrashBytes / 1e9).toFixed(1)} GB in the Trash (free only once it is emptied), trace in ${short(join(sweepReportDir(), "removals.jsonl"))}`);
    }
  } finally {
    owners.close();
    cards.close();
    registry?.close();
  }
}
