/**
 * The idle sweep on a synthetic tree of real git worktrees: what goes, what is
 * slimmed, what stays and why. Each worktree below breaks exactly one condition of
 * the removal; the round must keep it and count the reason.
 *
 * @covers WORKTREE-19
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIVE_CARD_STATUSES, DEFAULT_IDLE_POLICY, activeCardLookup, decideIdle, idleSweepOffReason, idlePolicyFrom, listWorktrees, openPathsProbe,
  resolveCargo, runIdleSweep, summarizeSweep, writeSweepReport, type IdleFacts, type SweepDeps, type SweepReport, type WorktreeEntry,
} from "./worktree-idle-sweep";
import { readLockOffDisk } from "./worktree-owner";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.now();

let base: string;
let repo: string;
let root: string;
let sleeper: ChildProcess | null = null;
let report: SweepReport;
const wt = (name: string) => join(root, name);

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A commit dated `ageMs` ago. */
function commitAt(cwd: string, file: string, ageMs: number): void {
  writeFileSync(join(cwd, file), `${file} ${Math.random()}\n`);
  git(cwd, "add", file);
  const when = new Date(NOW - ageMs).toISOString();
  const r = spawnSync("git", ["-C", cwd, "commit", "-q", "-m", file], {
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
  });
  if (r.status !== 0) throw new Error(`commit: ${r.stderr}`);
}

/** Every activity clock of the worktree (index, reflog of HEAD, changed files) set `ageMs` ago. */
function age(path: string, ageMs: number): void {
  const gitDir = git(path, "rev-parse", "--absolute-git-dir");
  const changed = git(path, "status", "--porcelain").split("\n").filter(Boolean).map((l) => join(path, l.slice(3)));
  const t = new Date(NOW - ageMs);
  for (const f of [join(gitDir, "index"), join(gitDir, "logs", "HEAD"), ...changed]) if (existsSync(f)) utimesSync(f, t, t);
}

/** Regenerable folders, all ignored by the repo's .gitignore. */
function addCacheFolders(path: string): void {
  mkdirSync(join(path, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(path, "node_modules", "left-pad", "index.js"), "x".repeat(4096));
  mkdirSync(join(path, ".next", "cache"), { recursive: true });
  writeFileSync(join(path, ".next", "cache", "a"), "x".repeat(4096));
  mkdirSync(join(path, "dist"), { recursive: true });
  writeFileSync(join(path, "dist", "app.js"), "x");
  mkdirSync(join(path, "test-results"), { recursive: true });
  writeFileSync(join(path, "test-results", "trace.zip"), "x");
  mkdirSync(join(path, "playwright-report"), { recursive: true });
  writeFileSync(join(path, "playwright-report", "index.html"), "x");
  mkdirSync(join(path, "crate", "target", "debug"), { recursive: true });
  writeFileSync(join(path, "crate", "target", "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
  writeFileSync(join(path, "crate", "target", "debug", "bin"), "x");
}

/** A worktree on a new branch from main. */
function addWorktree(name: string): string {
  const path = wt(name);
  git(repo, "worktree", "add", "-q", "-b", `topics/${name}`, path, "main");
  return path;
}

beforeAll(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "idle-sweep-")));
  const origin = join(base, "origin.git");
  repo = join(base, "repo");
  root = join(base, "worktrees");
  mkdirSync(root);
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  git(base, "clone", "-q", origin, repo);
  git(repo, "checkout", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n.next/\ndist/\ntest-results/\nplaywright-report/\ntarget/\n.env\n");
  writeFileSync(join(repo, "package.json"), "{}\n");
  // A real cargo package, so `crate/target` is emptied by `cargo clean` when cargo is here.
  mkdirSync(join(repo, "crate", "src"), { recursive: true });
  writeFileSync(join(repo, "crate", "Cargo.toml"), '[package]\nname = "crate"\nversion = "0.1.0"\nedition = "2021"\n');
  writeFileSync(join(repo, "crate", "src", "lib.rs"), "");
  git(repo, "add", ".gitignore", "package.json", "crate");
  commitAt(repo, "README", 30 * DAY);
  git(repo, "push", "-q", "-u", "origin", "main");

  // Removed: idle 8 days, clean, branch on origin at the same commit.
  const published = addWorktree("published");
  commitAt(published, "work.txt", 8 * DAY);
  git(published, "push", "-q", "origin", "topics/published");
  addCacheFolders(published);
  age(published, 8 * DAY);

  // Removed: idle 8 days, no commit of its own, HEAD already in main.
  const inMain = addWorktree("in-main");
  age(inMain, 8 * DAY);

  // Kept and untouched: a commit that is nowhere else. Its node_modules stays too.
  const unpublished = addWorktree("unpublished");
  commitAt(unpublished, "only-here.txt", 8 * DAY);
  addCacheFolders(unpublished);
  age(unpublished, 8 * DAY);

  // Kept, slimmed: an untracked file.
  const untracked = addWorktree("untracked");
  writeFileSync(join(untracked, "notes.txt"), "mine\n");
  addCacheFolders(untracked);
  age(untracked, 8 * DAY);

  // Kept, slimmed: a tracked file modified.
  const dirty = addWorktree("dirty");
  writeFileSync(join(dirty, "README"), "changed\n");
  age(dirty, 8 * DAY);

  // Kept, slimmed: an active card uses it.
  const card = addWorktree("card");
  addCacheFolders(card);
  age(card, 8 * DAY);

  // Kept, untouched: a process stands inside.
  const busy = addWorktree("busy");
  addCacheFolders(busy);
  age(busy, 8 * DAY);
  // A file held open deep inside, from a process whose cwd is elsewhere.
  mkdirSync(join(busy, "sub"));
  writeFileSync(join(busy, "sub", "held.log"), "x");
  sleeper = spawn("sleep", ["120"], { cwd: base, stdio: [openSync(join(busy, "sub", "held.log"), "r"), "ignore", "ignore"] });
  await new Promise((r) => setTimeout(r, 300));

  // Kept, slimmed: its own ignored .env would go with `git worktree remove`.
  const env = addWorktree("own-env");
  writeFileSync(join(env, ".env"), "SECRET=1\n");
  age(env, 8 * DAY);

  // Kept: origin moved ahead, HEAD is not the same commit.
  const behind = addWorktree("behind");
  commitAt(behind, "a.txt", 9 * DAY);
  git(behind, "push", "-q", "origin", "topics/behind");
  commitAt(behind, "b.txt", 9 * DAY);
  git(behind, "push", "-q", "origin", "topics/behind");
  git(behind, "reset", "-q", "--hard", "HEAD~1");
  age(behind, 8 * DAY);

  // Slimmed, kept: idle 2 days. A node_modules that is a symlink is not its to remove.
  const twoDays = addWorktree("two-days");
  commitAt(twoDays, "w.txt", 2 * DAY);
  git(twoDays, "push", "-q", "origin", "topics/two-days");
  addCacheFolders(twoDays);
  mkdirSync(join(base, "shared-modules"));
  mkdirSync(join(twoDays, "pkg"));
  symlinkSync(join(base, "shared-modules"), join(twoDays, "pkg", "node_modules"));
  // `dist` counts only next to a package.json, and never with a precious file inside.
  mkdirSync(join(twoDays, "pkg", "dist"));
  writeFileSync(join(twoDays, "pkg", "dist", "data.bin"), "x");
  mkdirSync(join(twoDays, "web", "dist"), { recursive: true });
  writeFileSync(join(twoDays, "web", "package.json"), "{}\n");
  writeFileSync(join(twoDays, "web", "dist", ".env.local"), "TOKEN=1\n");
  git(twoDays, "add", "web/package.json");
  commitAt(twoDays, "w2.txt", 2 * DAY);
  git(twoDays, "push", "-q", "origin", "topics/two-days");
  age(twoDays, 2 * DAY);

  // Untouched: last commit 8 days ago, but a file being written right now.
  const editing = addWorktree("editing");
  addCacheFolders(editing);
  age(editing, 8 * DAY);
  writeFileSync(join(editing, "draft.md"), "in progress\n");

  // Untouched: active an hour ago.
  const fresh = addWorktree("fresh");
  addCacheFolders(fresh);
  age(fresh, HOUR);

  const probe = openPathsProbe();
  const openPaths = probe ?? [join(busy, "sub", "held.log")];
  report = await runIdleSweep(listWorktrees(repo), {
    listOnly: () => false,
    apply: true,
    now: NOW,
    policy: DEFAULT_IDLE_POLICY,
    env: {},
    switchDir: join(base, "switch"),
    openPaths,
    // Without lsof on this machine, the fresh look right before a removal sees what the first one saw.
    probeOpenPaths: () => openPathsProbe() ?? openPaths,
    activeCardFor: (path) => (path === card ? "card-6c7b841a" : null),
    landedByPr: () => false,
  });
}, 60_000);

afterAll(() => {
  sleeper?.kill();
  if (base) rmSync(base, { recursive: true, force: true });
});

const CACHE_FOLDERS = ["node_modules", ".next", "dist", "test-results", "playwright-report", "crate/target"];
const cacheFoldersLeft = (name: string) => CACHE_FOLDERS.filter((d) => existsSync(join(wt(name), d)));

describe("idle sweep on a synthetic tree", () => {
  it("removes the worktree idle 8 days, clean and on origin, and keeps its branch", () => {
    expect(existsSync(wt("published"))).toBe(false);
    expect(existsSync(wt("in-main"))).toBe(false);
    expect(report.removed.paths.sort()).toEqual([wt("in-main"), wt("published")].sort());
    expect(git(repo, "rev-parse", "--verify", "topics/published")).not.toBe("");
    expect(listWorktrees(repo).map((e) => e.path)).not.toContain(wt("published"));
  });

  it("never touches a worktree with unpublished commits: it is only flagged", () => {
    expect(existsSync(wt("unpublished"))).toBe(true);
    expect(cacheFoldersLeft("unpublished")).toEqual(CACHE_FOLDERS);
    expect(report.flagged).toEqual([{ path: wt("unpublished"), branch: "topics/unpublished" }]);
  });

  it("keeps the worktree with untracked files, slimming it", () => {
    expect(existsSync(join(wt("untracked"), "notes.txt"))).toBe(true);
    expect(cacheFoldersLeft("untracked")).toEqual([]);
    expect(report.removalBlocked["untracked-files"]).toBe(1);
  });

  it("keeps the worktree with uncommitted changes", () => {
    expect(existsSync(wt("dirty"))).toBe(true);
    expect(report.removalBlocked["uncommitted-changes"]).toBe(1);
  });

  it("keeps the worktree an active card uses", () => {
    expect(existsSync(wt("card"))).toBe(true);
    expect(report.removalBlocked["active-card"]).toBe(1);
  });

  it("keeps, untouched, the worktree a process has files open in", () => {
    expect(existsSync(wt("busy"))).toBe(true);
    expect(cacheFoldersLeft("busy")).toEqual(CACHE_FOLDERS);
    expect(report.skipped["open-process"]).toBe(1);
  });

  it("keeps the worktree whose own ignored file would be lost", () => {
    expect(existsSync(join(wt("own-env"), ".env"))).toBe(true);
    expect(report.removalBlocked["own-ignored-file"]).toBe(1);
  });

  it("keeps the worktree whose HEAD is not the commit on origin", () => {
    expect(existsSync(wt("behind"))).toBe(true);
    expect(report.removalBlocked["not-on-origin"]).toBe(1);
  });

  it("frees the regenerable folders of a worktree idle 2 days, and keeps the worktree", () => {
    expect(existsSync(wt("two-days"))).toBe(true);
    expect(existsSync(join(wt("two-days"), "w.txt"))).toBe(true);
    expect(cacheFoldersLeft("two-days")).toEqual([]);
    expect(lstatSync(join(wt("two-days"), "pkg", "node_modules")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(wt("two-days"), "pkg", "dist", "data.bin"))).toBe(true);
    expect(existsSync(join(wt("two-days"), "web", "dist", ".env.local"))).toBe(true);
    expect(git(wt("two-days"), "status", "--porcelain")).toBe("");
  });

  it("leaves alone a worktree active an hour ago, or with a file edited now", () => {
    expect(cacheFoldersLeft("fresh")).toEqual(CACHE_FOLDERS);
    expect(cacheFoldersLeft("editing")).toEqual(CACHE_FOLDERS);
    expect(report.skipped["recently-active"]).toBe(2);
  });

  it("counts what it freed and what it skipped", () => {
    expect(report.worktrees).toBe(13);
    expect(report.skipped["main-checkout"]).toBe(1);
    expect(report.removed.count).toBe(2);
    expect(report.removed.bytes).toBeGreaterThan(0);
    // two-days, untracked, card (+ dirty / own-env / behind, which had nothing to free).
    expect(report.slimmed.worktrees).toBe(3);
    expect(report.slimmed.dirs).toBe(18);
    // 3 worktrees x (node_modules 4096 + .next 4096 + 4 one-byte files) at least.
    expect(report.slimmed.bytes).toBeGreaterThanOrEqual(3 * (2 * 4096 + 4));
    expect(report.freedBytes).toBe(report.removed.bytes + report.slimmed.bytes);
    // The card asks for `cargo clean` on cargo's target: one per slimmed worktree.
    // Without cargo on this machine the sweep falls back to rm (tested in worktree-slim.test.ts).
    expect(report.slimmed.cargoCleaned).toBe(resolveCargo() ? 3 : 0);
    expect(report.errors).toEqual([]);
    const dir = join(base, "report");
    const last = writeSweepReport(report, dir);
    writeSweepReport(report, dir);
    expect(JSON.parse(readFileSync(last, "utf8")).removed.count).toBe(2);
    expect(readFileSync(join(dir, "history.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
    expect(summarizeSweep(report)).toContain("flagged (commits not published): 1");
  });
});

/** A clean worktree idle 8 days whose branch is on origin at the same commit: removable. */
function publishedEntry(name: string): WorktreeEntry {
  const path = addWorktree(name);
  commitAt(path, `${name}.txt`, 8 * DAY);
  git(path, "push", "-q", "origin", `topics/${name}`);
  age(path, 8 * DAY);
  return listWorktrees(repo).find((e) => e.path === path)!;
}

/** A round over `entries` that records removals instead of making them. */
async function stubbedRound(entries: WorktreeEntry[], patch: Partial<SweepDeps> = {}): Promise<{ r: SweepReport; removed: string[]; slimCalls: string[] }> {
  const removed: string[] = [];
  const slimCalls: string[] = [];
  const r = await runIdleSweep(entries, {
    listOnly: () => false,
    apply: true,
    now: NOW,
    policy: DEFAULT_IDLE_POLICY,
    env: {},
    switchDir: join(base, "no-switch"),
    openPaths: [],
    probeOpenPaths: () => [],
    activeCardFor: () => null,
    landedByPr: () => false,
    ownIgnored: () => Promise.resolve({ ok: true, path: null }),
    slim: (p) => { slimCalls.push(p); return Promise.resolve({ removed: [], bytes: 0, refused: [], errors: [] }); },
    remove: (e) => { removed.push(e.path); return Promise.resolve(true); },
    ...patch,
  });
  return { r, removed, slimCalls };
}

describe("the question asked again right before a removal", () => {
  it("removes a clean published worktree when nothing changed in between", async () => {
    const entry = publishedEntry("control");
    const { r, removed } = await stubbedRound([entry]);
    expect(removed).toEqual([entry.path]);
    expect(r.removed.count).toBe(1);
  });

  it("keeps a worktree a card took between the round's first look and the removal", async () => {
    const entry = publishedEntry("late");
    let asked = 0;
    const { r, removed } = await stubbedRound([entry], {
      // Free at the first look, taken by a card at the second.
      activeCardFor: () => (asked++ === 0 ? null : "card-late"),
    });
    expect(asked).toBe(2);
    expect(removed).toEqual([]);
    expect(existsSync(entry.path)).toBe(true);
    expect(r.removed.count).toBe(0);
    expect(r.removalBlocked["active-card"]).toBe(1);
  });

  it("asks lsof again: a process that opened a file inside after the first look keeps the worktree", async () => {
    const entry = publishedEntry("late-process");
    let probes = 0;
    const { r, removed } = await stubbedRound([entry], {
      // The round's snapshot saw nobody; the fresh look sees a file held open inside.
      openPaths: [],
      probeOpenPaths: () => { probes++; return [join(entry.path, "server.log")]; },
    });
    expect(probes).toBe(1);
    expect(removed).toEqual([]);
    expect(r.skipped["open-process"]).toBe(1);
  });

  it("keeps the worktree when the fresh lsof does not answer", async () => {
    const entry = publishedEntry("late-lsof");
    const { r, removed } = await stubbedRound([entry], { probeOpenPaths: () => null });
    expect(removed).toEqual([]);
    expect(r.skipped["process-probe-failed"]).toBe(1);
  });
});

/** @covers WORKTREE-20 */
describe("owned locks in a session reap", () => {
  function lockedEntry(name: string, reason: string): WorktreeEntry {
    const entry = publishedEntry(name);
    git(repo, "worktree", "lock", "--reason", reason, entry.path);
    return listWorktrees(repo).find((worktree) => worktree.path === entry.path)!;
  }

  it("allows a session reap to remove the worktree locked by Topics", async () => {
    const entry = lockedEntry("owned-lock", "topics:owned-lock");
    const idle = await stubbedRound([entry], { remove: undefined });
    expect(idle.r.skipped.locked).toBe(1);
    const reap = await stubbedRound([entry], { unlockTopicsLocks: true, remove: undefined });
    expect(reap.r.removed.count).toBe(1);
    expect(existsSync(entry.path)).toBe(false);
    expect(git(repo, "branch", "--list", "topics/owned-lock")).toContain("topics/owned-lock");
  });

  it("keeps a lock taken outside Topics", async () => {
    const entry = lockedEntry("foreign-lock", "manual lock");
    const reap = await stubbedRound([entry], { unlockTopicsLocks: true, remove: undefined });
    expect(reap.r.skipped.locked).toBe(1);
    expect(readLockOffDisk(entry.path)?.lockReason).toBe("manual lock");
  });

  it("restores the lock when the final process probe cannot answer", async () => {
    const entry = lockedEntry("unknown-lock", "topics:unknown-lock");
    const reap = await stubbedRound([entry], {
      unlockTopicsLocks: true, remove: undefined, probeOpenPaths: () => null,
    });
    expect(reap.r.skipped["process-probe-failed"]).toBe(1);
    expect(readLockOffDisk(entry.path)?.lockReason).toBe("topics:unknown-lock");
  });

  it("restores the lock when git refuses removal", async () => {
    const entry = lockedEntry("refused-lock", "topics:refused-lock");
    const reap = await stubbedRound([entry], {
      unlockTopicsLocks: true, remove: undefined,
      probeOpenPaths: () => {
        writeFileSync(join(entry.path, "README"), "dirty before removal\n");
        return [];
      },
    });
    expect(reap.r.errors).toEqual([{ path: entry.path, message: "git worktree remove refused" }]);
    expect(readLockOffDisk(entry.path)?.lockReason).toBe("topics:refused-lock");
  });
});

describe("a git that cannot resolve HEAD", () => {
  it("never removes the worktree: a detached commit of its own would be orphaned", async () => {
    // Detached, one commit found nowhere else, clean, idle 8 days.
    const path = wt("detached");
    git(repo, "worktree", "add", "-q", "--detach", path, "main");
    commitAt(path, "lonely.txt", 8 * DAY);
    age(path, 8 * DAY);
    const entry = listWorktrees(repo).find((e) => e.path === path)!;
    expect(entry.branch).toBe(null);

    // A git on PATH that answers everything but `rev-parse ... HEAD^{commit}`.
    const realGit = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
    const bin = join(base, "broken-git-bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = "HEAD^{commit}" ] && exit 128; done\nexec "${realGit}" "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${bin}:${savedPath}`;
    let round: Awaited<ReturnType<typeof stubbedRound>>;
    try {
      round = await stubbedRound([entry]);
    } finally {
      process.env.PATH = savedPath;
    }
    expect(round.removed).toEqual([]);
    expect(round.slimCalls).toEqual([]);
    expect(round.r.skipped["git-unreadable"]).toBe(1);
    expect(existsSync(join(path, "lonely.txt"))).toBe(true);
  });
});

describe("the off switch", () => {
  it("reads TOPICS_WORKTREE_IDLE_SWEEP and the `disabled` file, and is on otherwise", () => {
    const dir = join(base, "switch-reason");
    mkdirSync(dir, { recursive: true });
    expect(idleSweepOffReason({}, dir)).toBe(null);
    expect(idleSweepOffReason({ TOPICS_WORKTREE_IDLE_SWEEP: "on" }, dir)).toBe(null);
    for (const v of ["off", "OFF", "0", "false", "no"]) {
      expect(idleSweepOffReason({ TOPICS_WORKTREE_IDLE_SWEEP: v }, dir)).toBe(`TOPICS_WORKTREE_IDLE_SWEEP=${v}`);
    }
    writeFileSync(join(dir, "disabled"), "");
    expect(idleSweepOffReason({}, dir)).toBe(`${join(dir, "disabled")} exists`);
    // The report directory follows TOPICS_WORKTREE_SWEEP_DIR when no directory is given.
    expect(idleSweepOffReason({ TOPICS_WORKTREE_SWEEP_DIR: dir })).toBe(`${join(dir, "disabled")} exists`);
  });

  it("switched off by the environment, the round touches nothing and says why", async () => {
    const entry = publishedEntry("off-env");
    const { r, removed, slimCalls } = await stubbedRound([entry], { env: { TOPICS_WORKTREE_IDLE_SWEEP: "off" } });
    expect(removed).toEqual([]);
    expect(slimCalls).toEqual([]);
    expect(r.off).toBe("TOPICS_WORKTREE_IDLE_SWEEP=off");
    expect(r.removed.count).toBe(0);
    expect(summarizeSweep(r)).toContain("switched off");
    expect(existsSync(entry.path)).toBe(true);
  });

  it("switched off by the file, the round touches nothing", async () => {
    const entry = publishedEntry("off-file");
    const dir = join(base, "switch-file");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "disabled"), "");
    const { r, removed, slimCalls } = await stubbedRound([entry], { switchDir: dir });
    expect(removed).toEqual([]);
    expect(slimCalls).toEqual([]);
    expect(r.off).toBe(`${join(dir, "disabled")} exists`);
  });
});

describe("decideIdle", () => {
  const removable: IdleFacts = {
    path: "/w/x", repo: "/r", branch: "topics/x", isMain: false, locked: false, exists: true, gitOk: true,
    dirty: false, untracked: false, inMain: false, sameAsOrigin: true, unpublished: false,
    lastActivityMs: NOW - 8 * DAY, openProcess: false, activeCard: null, ownIgnored: { ok: true, path: null },
  };

  it("removes only when every condition holds", () => {
    expect(decideIdle(removable, NOW)).toEqual({ action: "remove" });
  });

  it.each([
    ["locked", { locked: true }, { action: "skip", reason: "locked" }],
    ["git did not answer", { gitOk: false }, { action: "skip", reason: "git-unreadable" }],
    ["lsof did not answer", { openProcess: null }, { action: "skip", reason: "process-probe-failed" }],
    ["the card database did not answer", { activeCard: undefined }, { action: "slim", blocked: "card-probe-failed" }],
    ["own ignored files unreadable", { ownIgnored: { ok: false } }, { action: "slim", blocked: "git-unreadable" }],
    ["idle 6 days", { lastActivityMs: NOW - 6 * DAY }, { action: "slim", blocked: null }],
  ] as const)("keeps it when %s", (_label, patch, expected) => {
    expect(decideIdle({ ...removable, ...patch } as IdleFacts, NOW)).toEqual(expected as never);
  });

  it("honours a configured threshold", () => {
    const policy = { removeAfterDays: 10, slimAfterHours: 24 };
    expect(decideIdle(removable, NOW, policy)).toEqual({ action: "slim", blocked: null });
    expect(decideIdle({ ...removable, lastActivityMs: NOW - 11 * DAY }, NOW, policy)).toEqual({ action: "remove" });
  });
});

describe("idlePolicyFrom", () => {
  it("reads the flag over the env over the default, and never a non-positive number", () => {
    expect(idlePolicyFrom([], {})).toEqual({ removeAfterDays: 7, slimAfterHours: 24 });
    expect(idlePolicyFrom([], { TOPICS_WORKTREE_IDLE_DAYS: "14" }).removeAfterDays).toBe(14);
    expect(idlePolicyFrom(["--idle-days", "3"], { TOPICS_WORKTREE_IDLE_DAYS: "14" }).removeAfterDays).toBe(3);
    expect(idlePolicyFrom(["--idle-days", "0"], {}).removeAfterDays).toBe(7);
    expect(idlePolicyFrom([], { TOPICS_WORKTREE_IDLE_DAYS: "nope", TOPICS_WORKTREE_SLIM_HOURS: "-1" })).toEqual({ removeAfterDays: 7, slimAfterHours: 24 });
    expect(idlePolicyFrom(["--idle-days", "0.5"], {}).slimAfterHours).toBe(12);
  });
});

describe("activeCardLookup", () => {
  it("finds the active card through the worktree row or the delivery branch, and says unknown without a database", () => {
    const dir = mkdtempSync(join(tmpdir(), "idle-cards-"));
    try {
      const dbPath = join(dir, "topics.db");
      const db = new Database(dbPath);
      db.run("CREATE TABLE worktrees (id TEXT PRIMARY KEY, abs_path TEXT)");
      db.run("CREATE TABLE topics (id TEXT PRIMARY KEY, worktree_id TEXT)");
      db.run("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT)");
      db.run("INSERT INTO worktrees VALUES ('w1', '/wt/review'), ('w2', '/wt/done'), ('w3', '/wt/backlog')");
      db.run("INSERT INTO topics VALUES ('t1', 'w1'), ('t2', 'w2'), ('t3', 'w3')");
      db.run(
        "INSERT INTO tasks VALUES ('c1', 'review', 0, 't1', NULL), ('c2', 'done', 0, 't2', NULL), ('c3', 'in_progress', 0, NULL, 'topics/b'), ('c4', 'todo', 1, NULL, 'topics/archived'), ('c5', 'backlog', 0, 't3', NULL), ('c6', 'backlog', 0, NULL, 'topics/queued')",
      );
      db.close();
      const { activeCardFor, close } = activeCardLookup(dbPath);
      expect(activeCardFor("/wt/review", null)).toBe("c1");
      expect(activeCardFor("/wt/done", "topics/done")).toBe(null);
      expect(activeCardFor("/wt/other", "topics/b")).toBe("c3");
      expect(activeCardFor("/wt/other", "topics/archived")).toBe(null);
      // Backlog is queued, as in worktree-gc.ts: through the row and through the branch.
      expect(activeCardFor("/wt/backlog", null)).toBe("c5");
      expect(activeCardFor("/wt/other", "topics/queued")).toBe("c6");
      expect([...ACTIVE_CARD_STATUSES].sort()).toEqual(["backlog", "in_progress", "review", "todo"]);
      close();
      expect(activeCardLookup(null).activeCardFor("/wt/review", null)).toBe(undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
