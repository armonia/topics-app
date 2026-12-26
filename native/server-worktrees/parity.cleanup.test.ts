/**
 * The cleanup in Bun and in Rust on the same inputs. What changes the disk runs on
 * twin worlds, built alike and with the same commit ids, one per side: answers and
 * what is left on disk must match.
 *
 * `cargo test` runs it in parts, from `tests/cleanup.rs`.
 *
 * @covers RUSTSRV-01
 */
import { afterAll, afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import * as slim from "../../server/services/worktree-slim";
import * as ledger from "../../server/services/worktree-root-ledger";
import * as rootGc from "../../server/services/worktree-root-gc";
import { checkRoot, rootsOfDatabase } from "../../server/services/worktree-root-check";
import { worktreeRootDir } from "../../server/services/worktree-root";
import { fullestWorktreeVolume } from "../../server/lib/worktree-disk";
import { worktreeRootsFor } from "../../server/lib/worktree-roots";
import { legacyNodeCheckRoot, scratchId } from "../../server/services/worktree-scratch";
import { headHoldsCommitsOffBranch, headStatusOfCheckout } from "../../server/services/worktree-head-status";
import { abandonNoticeFromRepo, composeAbandonNotice } from "../../server/services/worktree-abandon-notice";
import * as idle from "../../server/services/worktree-idle-sweep";
import * as reap from "../../server/services/worktree-session-reap";
import { createWorktreeGcRunner } from "../../server/services/worktree-gc-runner";
import { toPlanPayload } from "../../server/services/worktree-plan-payload";
import { summarizePlan } from "../../server/services/worktree-summary";
import { taskOfWorktree } from "../../server/services/worktree-task-of";
import { taskIdleDays } from "../../server/services/worktree-task-idle";
import { defaultRunGit } from "../../server/services/own-commits";
import { SUBAGENT_RESUME_WINDOW_MS } from "../../server/lib/subagent-store";
import { PERSON_ARCHIVE_REASONS } from "../../server/lib/wake-adoption";
import { startDriver } from "./driver";

const driver = startDriver();
const bases: string[] = [];
let made: string | null = null;
/** Windows may still hold a file of a git that just ended: the next call tries again. */
function clear() {
  for (const base of bases.splice(0)) try { rmSync(base, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { bases.push(base); }
}
afterEach(clear);
afterAll(() => {
  driver.stop();
  if (made) bases.push(made);
  clear();
});

// A case may start fifty gits, on a machine that is busy with others.
setDefaultTimeout(180_000);
const DAY = 86_400_000;
const NOW = Date.now();
type Json = Record<string, unknown>;

const WHEN = { GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@localhost", ...args], { cwd, encoding: "utf8", env: { ...process.env, ...WHEN }, stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Big enough to weigh something on every filesystem. */
function put(path: string, text = "x".repeat(8192)) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

function commit(dir: string, file: string) {
  put(join(dir, file), file);
  sh(dir, "add", "-A");
  sh(dir, "commit", "-qm", file);
}

const SCHEMA = `
  CREATE TABLE worktrees (id TEXT, project_id TEXT, abs_path TEXT, mode TEXT, status TEXT, archived_checkout_ref TEXT, created_at TEXT);
  CREATE TABLE projects (slug TEXT, path TEXT);
  CREATE TABLE app_settings (worktree_root TEXT);
  CREATE TABLE topics (id TEXT, worktree_id TEXT, project_path TEXT, archived INTEGER, session_key TEXT);
  CREATE TABLE tasks (id TEXT, status TEXT, archived INTEGER, assigned_topic_id TEXT, delivery_branch TEXT);
  CREATE TABLE task_attempts (task_id TEXT, worktree_id TEXT, state TEXT, created_at TEXT, ended_at TEXT);
  CREATE TABLE task_comments (task_id TEXT, kind TEXT, created_at TEXT);
  CREATE TABLE messages (session_key TEXT, timestamp TEXT);
  CREATE TABLE subagents (cwd TEXT, state TEXT, ended_at TEXT, session_key TEXT);
  CREATE TABLE retirements (kind TEXT, ref_id TEXT, reason TEXT);`;

interface World { base: string; repo: string; root: string; wt: string; dbPath: string; sql(sql: string): void }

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
function world(change: (w: World) => void = () => {}): World {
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

/** The same world twice: one for Bun, one for Rust. */
function twins(change?: (w: World) => void): [World, World] {
  return [world(change), world(change)];
}

/** Paths relative to the world, forward slashes; no sizes, quarantine stamps or ids of commits made now. */
function norm(value: unknown, w: World): unknown {
  const text = JSON.stringify(value ?? null, (key, v) => {
    if (["bytes", "scanMs", "finishedAt", "freedBytes", "slimmedBytes", "ageMs"].includes(key)) return undefined;
    return typeof v === "string" ? v.replaceAll(/\\+/g, "/").replaceAll(w.base.replaceAll("\\", "/"), "<base>") : v;
  });
  return JSON.parse(text.replaceAll(/\d{4}-\d\d-\d\d-\d{13}/g, "<stamp>").replaceAll(/\d+(\.\d)? (MB|bytes)/g, "<size>").replaceAll(/\([0-9a-f]{7,}\)/g, "(<sha>)"));
}

/** Every file and folder left in a world, `.git` and the database aside. */
function left(w: World): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === ".git" || e.name.startsWith("topics.db")) continue;
      const path = join(dir, e.name);
      out.push(relative(w.base, path).replaceAll("\\", "/").replaceAll(/\d{4}-\d\d-\d\d-\d{13}/g, "<stamp>"));
      if (e.isDirectory()) walk(path);
    }
  };
  walk(w.base);
  return out.sort();
}

/** By tree: a residue is committed at the time of its side. */
const refs = (w: World) => sh(w.repo, "for-each-ref", "--format=%(refname) %(tree)");

/** `undefined` and `null` read alike in JSON. */
const plain = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

function* booleans(names: string[]): Generator<Json> {
  for (let bits = 0; bits < 1 << names.length; bits++) yield Object.fromEntries(names.map((name, i) => [name, (bits >> i & 1) === 1]));
}

describe("pure decisions", () => {
  test("classes of a root entry, every combination", async () => {
    const names = ["hasRow", "folderPresent", "inRoot", "hasDotGit", "standaloneRepo", "inGitList", "isSymlink", "liveInside", "projectKnown", "creatorMarked", "owned", "registrationLost"];
    const cases = [...booleans(names)].flatMap((facts) => [0, DAY].map((ageMs) => ({ ...facts, ageMs })));
    const answers = await Promise.all(cases.map((facts) => driver.call("classifyRootEntry", facts)));
    cases.forEach((facts, i) => expect(answers[i]).toEqual(rootGc.classifyRootEntry(facts as never)));
  });

  test("the idle decision, every combination", async () => {
    const names = ["isMain", "locked", "exists", "gitOk", "dirty", "untracked", "inMain", "sameAsOrigin", "unpublished"];
    const cards = [["free", null], [{ held: "t" }, "t"], ["unknown", undefined]] as const;
    const owns = [[null, null], ["none", { ok: true, path: null }], [{ file: ".env" }, { ok: true, path: ".env" }], ["unreadable", { ok: false }]] as const;
    const policy = { removeAfterDays: 7, slimAfterHours: 24 };
    const calls: Array<[Promise<unknown>, unknown]> = [];
    let n = 0;
    for (const facts of booleans(names)) for (const openProcess of [null, true, false]) for (const [card, activeCard] of cards) for (const [own, ownIgnored] of owns) {
      const lastActivityMs = NOW - [0, 2 * DAY, 8 * DAY][n++ % 3]!;
      const base = { ...facts, openProcess, lastActivityMs };
      calls.push([driver.call("decideIdle", { facts: { ...base, activeCard: card, ownIgnored: own }, now: NOW, policy }), idle.decideIdle({ ...base, activeCard, ownIgnored } as never, NOW, policy)]);
    }
    for (const [rust, bun] of calls) {
      const { reason, ...flag } = bun as Json;
      expect(await rust).toEqual(flag.action === "flag" ? flag : reason === undefined ? flag : { ...flag, reason });
    }
  });

  test("policies, switches, names, notices", async () => {
    const policies: Array<[string[], Record<string, string>]> = [
      [[], {}], [["--idle-days", "3"], {}], [["--idle-days"], { TOPICS_WORKTREE_IDLE_DAYS: "2.5" }], [["--idle-days", "-1"], { TOPICS_WORKTREE_IDLE_DAYS: "x" }],
      [["--slim-hours", "999"], {}], [[], { TOPICS_WORKTREE_SLIM_HOURS: "5", TOPICS_WORKTREE_IDLE_DAYS: "" }],
    ];
    for (const [argv, env] of policies) expect(await driver.call("idlePolicyFrom", { argv, env })).toEqual(plain(idle.idlePolicyFrom(argv, env)));
    for (const value of [undefined, "", "on", "OFF", " no ", "0", "false"]) {
      const env = value === undefined ? {} : { TOPICS_WORKTREE_IDLE_SWEEP: value };
      expect(await driver.call("idleSweepOffReason", { env, dir: "/nowhere" })).toBe(idle.idleSweepOffReason(env, "/nowhere"));
    }
    for (const folder of ["work", "My Folder", "123-abc", "éà", "___", "a".repeat(80), "Fix/Thing--2"])
      for (const taken of [[], ["work", "work-2", "adopted"]])
        expect(await driver.call("nameForAdopted", { folder, taken })).toBe(rootGc.nameForAdopted(folder, new Set(taken)));
    for (const names of [["/a/b"], ["/a/b/", "/c"], ["C:\\x"], ["a\\b"]]) expect(await driver.call("underPaths", { column: "cwd", names })).toEqual(reap.underPaths("cwd", names));
    expect(await driver.call("sessionConstants")).toEqual({ reasons: [...PERSON_ARCHIVE_REASONS], window: SUBAGENT_RESUME_WINDOW_MS });
    const open = ["/a/b/c", "/ab"];
    for (const names of [["/a/b"], ["/a"], ["/ab"], ["/abc"], []]) expect(await driver.call("openInside", { open, names })).toBe(idle.openInside(open, names));
    for (const reason of ["branch sparito. ", ""]) for (const branch of ["topics/x", null]) for (const state of ["present", "gone", "unverified"] as const)
      for (const ahead of [null, 0, 3]) for (const landed of [true, false]) for (const commit of ["0123456789", null]) for (const fate of ["backlog", "stays"] as const)
        expect(await driver.call("composeAbandonNotice", { reason, branch, state, ahead, landed, commit, fate })).toBe(
          composeAbandonNotice({ reason, branchName: branch, branchState: state, aheadOfMain: ahead, deliveryLanded: landed, deliveryCommit: commit, taskFate: fate }),
        );
  });

  test("slimming choices", async () => {
    expect(await driver.call("slimNames")).toEqual([...slim.SLIM_DIR_NAMES]);
    for (const name of [...slim.SLIM_DIR_NAMES, "target", "dist", "data"]) for (const markers of [[], ["CACHEDIR.TAG"]]) for (const skip of [undefined, "node_modules, target"])
      expect(await driver.call("isSlimmableDirName", { name, markers, skip })).toBe(slim.isSlimmableDirName(name, (m) => markers.includes(m), slim.parseSlimSkip(skip)));
    const lists = { candidates: ["a", "b", "c", "d"], ignored: ["a", "b"], tracked: ["b", "c"] };
    expect(await driver.call("pickSlimTargets", lists)).toEqual(plain(slim.pickSlimTargets(lists.candidates, new Set(lists.ignored), new Set(lists.tracked))));
    for (const bytes of [0, 1, 52_428, 1_048_576, 123_456_789]) expect(await driver.call("formatMb", { bytes })).toBe(slim.formatMb(bytes));
  });

  test("roots, disks, short names, summary", async () => {
    const w = world();
    for (const env of [{ TOPICS_HOME: w.base }, { TOPICS_HOME: w.base, TOPICS_WORKTREES_DIR: w.root }, { TOPICS_HOME: w.base, TOPICS_WORKTREES_DIR: "" }])
      for (const setting of [null, " ", w.root]) expect(await driver.call("worktreeRootDir", { env, setting })).toBe(worktreeRootDir(env, setting));
    const volumes: Record<string, [number, number, number]> = { [join(w.base, "one")]: [4096, 5_000_000, 9_000_000], [w.base]: [4096, 1_000_000, 0] };
    const stat = (p: string) => { const v = volumes[p]; if (!v) throw new Error("absent"); return { bsize: v[0], bavail: v[1], blocks: v[2] }; };
    for (const roots of [[], [join(w.base, "one")], [join(w.base, "one"), join(w.base, "two", "deep")]])
      expect(await driver.call("fullestVolume", { roots, volumes })).toEqual(fullestWorktreeVolume(roots, stat));
    for (const parts of [["a"], ["a", "b"], ["é", ""]]) expect(await driver.call("scratchId", { parts })).toBe(scratchId(...parts));
    for (const home of [w.base, w.root]) expect(await driver.call("legacyNodeCheckRoot", { home, tmp: w.repo, defaultHome: w.base })).toBe(legacyNodeCheckRoot(home, w.repo, w.base));
    const entry = (cls: string, bytes: number | null) => ({ absPath: "/x", projectId: null, projectName: null, rowId: null, cls, rootAction: "wait", plannedAction: null, reason: "", bytes, from: null });
    for (const entries of [[], [entry("tracked", 5), entry("orphan", null), entry("ghost", 7), entry("foreign", 9), entry("quarantined", 1)]]) for (const freeGb of [null, 12.345]) {
      const plan = { entries, foreignCount: 1, scanMs: 3, overCap: [] };
      expect(await driver.call("summarizePlan", { plan, root: "/r", freeGb, at: NOW })).toEqual(plain(summarizePlan(plan as never, "/r", freeGb, new Date(NOW))));
    }
  });
});

describe("the disk", () => {
  const litter = (w: World) => {
    put(join(w.wt, "node_modules/x.js"));
    put(join(w.wt, "web/node_modules/y.js"));
    put(join(w.wt, "web/package.json"), "{}");
    put(join(w.wt, "web/dist/out.js"));
    put(join(w.wt, "lib/package.json"), "{}");
    put(join(w.wt, "lib/dist/.env"));
    put(join(w.wt, "target/CACHEDIR.TAG"));
    put(join(w.wt, "data/only-copy.txt"));
    put(join(w.wt, "test-results/r.txt"));
    put(join(w.wt, ".next/patched.js"));
    sh(w.wt, "add", "-f", ".next/patched.js");
    put(join(w.wt, "a/b/c/d/e/node_modules/deep.js"));
  };

  test("slimming", async () => {
    const broken = (w: World) => { litter(w); writeFileSync(join(w.wt, ".git"), "gitdir: /nowhere\n"); };
    for (const change of [litter, broken, () => {}]) for (const siblingProofs of [false, true]) for (const skip of ["", "node_modules"]) {
      const [a, b] = twins(change);
      const bun = await slim.slimWorktree(a.wt, slim.parseSlimSkip(skip), { siblingProofs });
      expect(norm(await driver.call("slimWorktree", { root: b.wt, siblingProofs, skip }), b)).toEqual(norm(bun, a));
      expect(left(b)).toEqual(left(a));
    }
  });

  test("ledger and quarantine", async () => {
    const [a, b] = twins((w) => {
      put(join(w.root, "app/ghost/left.txt"));
      put(join(w.root, "app/late/left.txt"));
      put(join(w.root, ".quarantine/2020-01-01/app/old/x.txt"));
      put(join(w.root, ".quarantine/not-a-day/app/kept/x.txt"));
      put(join(w.root, ".quarantine/2020-01-01/app/file.txt"));
    });
    const both = async (fn: string, args: (w: World) => Json, bun: (w: World) => unknown) => {
      const mine = await bun(a);
      expect(norm(await driver.call(fn, { now: NOW, ...args(b) }), b)).toEqual(norm(mine, a));
      expect(left(b)).toEqual(left(a));
    };
    const at = (w: World, name: string) => join(w.root, "app", name);
    for (const rel of ["app/work", "app", "_scratch/x", "app/.x", "a/b/c", "../x", ""]) await both("slugAndName", (w) => ({ root: w.root, path: join(w.root, rel) }), (w) => ledger.slugAndName(w.root, join(w.root, rel)));
    await both("hasRootSentinel", (w) => ({ root: w.root }), (w) => ledger.hasRootSentinel(w.root));
    await both("writeRootSentinel", (w) => ({ root: w.root }), (w) => ledger.writeRootSentinel(w.root, new Date(NOW)));
    await both("hasRootSentinel", (w) => ({ root: w.root }), (w) => ledger.hasRootSentinel(w.root));
    const rows = (w: World) => [w.wt, join(w.base, "other/app/x"), join(w.root, "unknown/x")];
    await both("pastRootsFromRows", (w) => ({ rows: rows(w), slugs: ["app"] }), (w) => ledger.pastRootsFromRows(rows(w).map((absPath) => ({ absPath })), new Set(["app"])));
    await both("quarantineGhostFolder", (w) => ({ root: w.root, path: at(w, "ghost") }), (w) => rootGc.quarantineGhostFolder(w.root, at(w, "ghost"), new Date(NOW)));
    for (const name of ["ghost", "late", "work"]) {
      await both("markFolderOwned", (w) => ({ root: w.root, path: at(w, name), worktreeId: "w" }), (w) => ledger.markFolderOwned(w.root, at(w, name), { worktreeId: "w" }));
      await both("folderOwned", (w) => ({ root: w.root, path: at(w, name) }), (w) => ledger.folderOwned(w.root, at(w, name)));
      await both("quarantineGhostFolder", (w) => ({ root: w.root, path: at(w, name) }), (w) => rootGc.quarantineGhostFolder(w.root, at(w, name), new Date(NOW)));
    }
    const listed = (list: ledger.QuarantinedFolder[]) => [...list].sort((x, y) => (x.path < y.path ? -1 : 1));
    expect(norm(listed(await driver.call("listQuarantine", { root: b.root })), b)).toEqual(norm(listed(ledger.listQuarantine(a.root)), a));
    const held = (w: World) => ledger.listQuarantine(w.root).find((q) => q.from.endsWith("late"))!.path;
    await both("restoreQuarantined", (w) => ({ root: w.root, path: held(w) }), (w) => ledger.restoreQuarantined(w.root, held(w)));
    await both("restoreQuarantined", (w) => ({ root: w.root, path: at(w, "nothing") }), (w) => ledger.restoreQuarantined(w.root, at(w, "nothing")));
    expect(await driver.call<Json>("purgeQuarantine", { root: b.root, days: 7, now: NOW })).toEqual({ Ok: await ledger.purgeQuarantine(a.root, 7, NOW) });
    expect(left(b)).toEqual(left(a));
    expect(await driver.call<Json>("purgeQuarantine", { root: b.root, days: 7, now: NOW + 8 * DAY })).toEqual({ Ok: await ledger.purgeQuarantine(a.root, 7, NOW + 8 * DAY) });
    expect(left(b)).toEqual(left(a));
  });

  test("scan, check and roots of a database", async () => {
    const w = world((w) => {
      put(join(w.root, "app/ghost/x"));
      put(join(w.root, "app/owned/x"));
      put(join(w.root, "app/file.txt"));
      put(join(w.root, "clone/.git/HEAD"));
      put(join(w.root, "project/src/x"));
      put(join(w.root, "app/repo/.git/HEAD"));
      put(join(w.root, "app/lost/.git"), "gitdir: /nowhere/worktrees/lost\n");
      put(join(w.root, ".quarantine/2020-01-01/app/old/x.txt"));
      ledger.writeRootSentinel(w.root);
      ledger.markFolderOwned(w.root, join(w.root, "app/owned"));
      w.sql(`INSERT INTO worktrees VALUES ('w', 'p', '${w.wt}', 'branch', 'ready', NULL, '2026-01-02T03:04:05.678Z'), ('gone', 'p', '${join(w.root, "app/gone")}', 'branch', 'ready', NULL, '2026-01-02')`);
      w.sql(`INSERT INTO projects VALUES ('app', '${w.repo}')`);
    });
    const byPath = (list: Json[]) => [...list].sort((x, y) => (String(x.absPath) < String(y.absPath) ? -1 : 1));
    const projects = [join(w.root, "project")];
    const bun = rootGc.scanWorktreeRoot(w.root, NOW + 5 * DAY, { projectPaths: new Set(projects) });
    const rust = await driver.call<{ entries: Json[]; checkouts: string[] }>("scanWorktreeRoot", { root: w.root, now: NOW + 5 * DAY, projects });
    expect(rust.checkouts.sort()).toEqual([...bun.checkouts].sort());
    const [mine, theirs] = [byPath(rust.entries), byPath(bun.entries as unknown as Json[])];
    expect(norm(mine, w)).toEqual(norm(theirs, w));
    mine.forEach((e, i) => expect(Math.abs(Number(e.ageMs) - Number(theirs[i]!.ageMs))).toBeLessThan(2));
    for (const now of [NOW, NOW + 5 * DAY]) for (const extraRoots of [[], [w.repo]]) {
      const rows = [{ id: "w", projectId: "p", absPath: w.wt, status: "ready" as const, createdAtMs: 0 }, { id: "gone", projectId: "p", absPath: join(w.root, "app/gone"), status: "ready" as const, createdAtMs: 0 }];
      const check = checkRoot({ rows, root: w.root, extraRoots, now, projectPaths: projects });
      const sorted = (c: typeof check) => ({ ...c, problems: [...c.problems].sort(), notes: [...c.notes].sort() });
      expect(norm(sorted(await driver.call("checkRoot", { rows, root: w.root, extraRoots, now, projects })), w)).toEqual(norm(sorted(check), w));
    }
    for (const env of [{ TOPICS_HOME: w.base }, { TOPICS_HOME: w.base, TOPICS_WORKTREES_DIR: w.repo }]) {
      const all = rootsOfDatabase(w.dbPath, env);
      expect(await driver.call("rootsOfDatabase", { path: w.dbPath, env, now: NOW })).toEqual({ root: all.root, extraRoots: all.extraRoots, created: all.rows.map((r) => r.createdAtMs) });
    }
    expect(() => rootsOfDatabase(join(w.base, "missing.db"), {})).toThrow();
    expect(await driver.call("rootsOfDatabase", { path: join(w.base, "missing.db"), now: NOW })).toEqual({ failed: true });
  });

  test("HEAD, notices, worktrees of a repository", async () => {
    const changes: Array<(w: World) => void> = [
      () => {},
      (w) => commit(w.wt, "b.txt"),
      (w) => sh(w.wt, "checkout", "-q", "--detach"),
      (w) => { sh(w.wt, "checkout", "-q", "--detach"); commit(w.wt, "alone.txt"); },
      (w) => { sh(w.wt, "checkout", "-q", "--detach"); commit(w.wt, "alone.txt"); sh(w.repo, "update-ref", "refs/topics/archive/t", sh(w.wt, "rev-parse", "HEAD")); },
      (w) => writeFileSync(join(w.wt, ".git"), "gitdir: /nowhere\n"),
      (w) => rmSync(w.wt, { recursive: true, force: true }),
      (w) => sh(w.wt, "checkout", "-q", "--orphan", "empty"),
      (w) => sh(w.repo, "worktree", "lock", w.wt),
    ];
    for (const change of changes) {
      const w = world(change);
      for (const mode of ["branch", "reuse", "detached"] as const) for (const branch of ["work", "nothing", null]) for (const repo of [w.repo, null])
        expect(await driver.call("headStatus", { path: w.wt, branch, mode, repo })).toBe(await headStatusOfCheckout({ absPath: w.wt, branchName: branch, mode }, repo, defaultRunGit));
      expect(await driver.call("headHoldsCommitsOffBranch", { path: w.wt, branch: "work", repo: w.repo })).toBe(await headHoldsCommitsOffBranch({ absPath: w.wt, branchName: "work" }, w.repo, defaultRunGit));
      for (const branch of ["work", "nothing", null]) for (const repo of [w.repo, join(w.base, "missing"), null])
        expect(await driver.call("abandonNotice", { reason: "r", repo, branch })).toBe(await abandonNoticeFromRepo({ reason: "r", repoPath: repo, branchName: branch }));
      for (const path of [w.repo, w.wt, w.root]) expect(norm(await driver.call("listWorktrees", { path }), w)).toEqual(norm(idle.listWorktrees(path), w));
    }
    const w = world();
    const main = dirname(sh(w.wt, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const paths = [w.wt, w.repo, w.root, w.wt];
    for (const known of [[main], []]) expect(await driver.call("worktreeRootsFor", { paths, known })).toEqual(await worktreeRootsFor(paths, new Set(known)));
  });
});

describe("rounds:", () => {
  describe("the idle sweep", () => {
    type Round = { name: string; change?: (w: World) => void; ask?: (w: World) => Json; card?: string | null; own?: string };
    const inside = (w: World) => [`${sh(w.wt, "rev-parse", "--show-toplevel")}/src/x`];
    const rounds: Round[] = [
      { name: "goes" },
      { name: "dry", ask: () => ({ apply: false }) },
      { name: "recent", ask: () => ({ now: NOW }) },
      { name: "slimmed", ask: () => ({ now: NOW + 3 * DAY }), change: (w) => put(join(w.wt, "node_modules/x.js")) },
      { name: "probe failed", ask: () => ({ open: null }) },
      { name: "open", ask: (w) => ({ open: inside(w) }) },
      { name: "second probe failed", ask: () => ({ openLater: null }) },
      { name: "opened meanwhile", ask: (w) => ({ openLater: inside(w) }) },
      { name: "refused", ask: () => ({ refuse: true }) },
      { name: "card", card: "t" },
      { name: "card unknown", card: undefined, ask: () => ({ unknown: true }) },
      { name: "own ignored", own: ".env", change: (w) => put(join(w.wt, ".env")) },
      { name: "untracked", change: (w) => put(join(w.wt, "draft.txt")) },
      { name: "dirty", change: (w) => put(join(w.wt, "a.txt"), "changed") },
      { name: "unpublished", change: (w) => commit(w.wt, "b.txt") },
      { name: "landed by pr", ask: () => ({ landed: true }), change: (w) => commit(w.wt, "b.txt") },
      { name: "on origin", change: (w) => { commit(w.wt, "b.txt"); sh(w.repo, "update-ref", "refs/remotes/origin/work", "work"); } },
      { name: "locked", change: (w) => sh(w.repo, "worktree", "lock", "--reason", "mine", w.wt), ask: () => ({ unlock: true }) },
      { name: "own lock", change: (w) => sh(w.repo, "worktree", "lock", "--reason", "topics:work", w.wt), ask: () => ({ unlock: true }) },
      { name: "own lock restored", change: (w) => sh(w.repo, "worktree", "lock", "--reason", "topics:work", w.wt), ask: () => ({ unlock: true, openLater: null }) },
      { name: "gone", change: (w) => rmSync(w.wt, { recursive: true, force: true }) },
      { name: "no .git", change: (w) => rmSync(join(w.wt, ".git")) },
      { name: "broken HEAD", change: (w) => writeFileSync(join(w.repo, ".git/worktrees/work/HEAD"), "ref: refs/heads/nowhere\n") },
      { name: "off", change: (w) => put(join(w.base, "disabled")) },
    ];
    const policy = { removeAfterDays: 7, slimAfterHours: 24 };
    for (const round of rounds) test(round.name, async () => {
      const [a, b] = twins(round.change);
      const asked = (w: World): Json => ({ now: NOW + 30 * DAY, apply: true, open: [], openLater: [], ...round.ask?.(w) });
      const ask = asked(a) as { now: number; apply: boolean; open: string[] | null; openLater: string[] | null; refuse?: boolean; landed?: boolean; unlock?: boolean; unknown?: boolean };
      const log: string[] = [];
      const report = await idle.runIdleSweep(idle.listWorktrees(a.repo), {
        now: ask.now, policy, apply: ask.apply, openPaths: ask.open, probeOpenPaths: () => ask.openLater,
        activeCardFor: () => (ask.unknown ? undefined : round.card ?? null), landedByPr: () => ask.landed === true, unlockTopicsLocks: ask.unlock,
        beforeRemove: () => !ask.refuse, listOnly: () => false, env: {}, switchDir: a.base, log: (line) => { log.push(line); },
      });
      const rust = await driver.call("runIdleSweep", {
        ...asked(b), repo: b.repo, policy, env: {}, switchDir: b.base, card: ask.unknown ? "unknown" : round.card ? { held: round.card } : "free",
        standIn: round.own ? { ownIgnored: { file: round.own } } : {},
      });
      expect({ [round.name]: norm(rust, b) }).toEqual({ [round.name]: norm({ summary: idle.summarizeSweep(report), report, log }, a) });
      expect(left(b)).toEqual(left(a));
      expect(refs(b)).toBe(refs(a));
      expect(norm(idle.listWorktrees(b.repo), b)).toEqual(norm(idle.listWorktrees(a.repo), a));
    });
  });

  const tasksOf = (w: World, ids: string[]) => {
    const db = new Database(w.dbPath);
    const found = ids.flatMap((id) => { const t = taskOfWorktree(db, id); return t.taskId ? [[id, t] as const] : []; });
    db.close();
    return Object.fromEntries(found);
  };

  describe("finished sessions", () => {
    const recent = new Date(NOW - DAY / 2).toISOString();
    const old = new Date(NOW - 3 * DAY).toISOString();
    const top = (w: World) => sh(w.wt, "rev-parse", "--show-toplevel");
    const chat = (w: World, values: string) => w.sql(`INSERT INTO topics VALUES (${values})`);
    const changes: Array<[string, (w: World) => void]> = [
      ["free", () => {}],
      ["running child", (w) => w.sql(`INSERT INTO subagents VALUES ('${top(w)}/src', 'running', NULL, 's')`)],
      ["resumable child", (w) => w.sql(`INSERT INTO subagents VALUES ('${top(w)}', 'stopped', '${recent}', 's')`)],
      ["finished child", (w) => w.sql(`INSERT INTO subagents VALUES ('${w.wt}', 'retired', '${old}', 's')`)],
      ["open chat", (w) => chat(w, "'c', 'w', NULL, 0, 'k'")],
      ["chat inside", (w) => chat(w, `'c', NULL, '${top(w)}', 0, 'k'`)],
      ["archived chat inside", (w) => chat(w, `'c', NULL, '${top(w)}', 1, 'k'`)],
      ["archived by nobody", (w) => chat(w, "'c', 'w', NULL, 1, 'k'")],
      ["archived by a person", (w) => { chat(w, "'c', 'w', NULL, 1, 'k'"); w.sql("INSERT INTO retirements VALUES ('topic', 'c', 'archive')"); }],
      ["archived, still answering", (w) => { chat(w, "'c', 'w', NULL, 1, 'live'"); w.sql("INSERT INTO retirements VALUES ('topic', 'c', 'archive')"); }],
      ["child chat", (w) => { chat(w, "'c', 'w', NULL, 1, 'k'"); w.sql("INSERT INTO subagents VALUES ('/x', 'stopped', NULL, 'k')"); }],
      ["queued card", (w) => { chat(w, "'c', NULL, NULL, 1, 'k'"); w.sql("INSERT INTO tasks VALUES ('t', 'todo', 0, 'c', 'work')"); }],
      ["no row", (w) => w.sql("DELETE FROM worktrees")],
      ["reuse", (w) => w.sql("UPDATE worktrees SET mode = 'reuse'")],
      ["archived row", (w) => w.sql("UPDATE worktrees SET archived_checkout_ref = 'x'")],
      ["no children table", (w) => w.sql("DROP TABLE subagents")],
      ["no registry", (w) => w.sql("DROP TABLE worktrees")],
      ["dirty", (w) => put(join(w.wt, "draft.txt"))],
      ["unpublished", (w) => commit(w.wt, "b.txt")],
      ["detached", (w) => sh(w.wt, "checkout", "-q", "--detach")],
      ["foreign lock", (w) => sh(w.repo, "worktree", "lock", w.wt)],
      ["own lock", (w) => sh(w.repo, "worktree", "lock", "--reason", "topics:work", w.wt)],
      ["off", (w) => put(join(w.base, "disabled"))],
    ];
    for (const [name, change] of changes) test(name, async () => {
      const [a, b] = twins((w) => {
        w.sql(`INSERT INTO worktrees VALUES ('w', 'p', '${top(w)}', 'branch', 'ready', NULL, '${old}')`);
        change(w);
      });
      const chatActive = (key: string) => key === "live";
      const db = new Database(a.dbPath);
      const names = [top(a)];
      const owners = reap.sessionOwners({ db, chatActive }, "w", names, NOW);
      const ask = { now: NOW, activeChats: ["live"] };
      expect({ [name]: await driver.call("sessionOwners", { ...ask, db: a.dbPath, row: "w", names }) }).toEqual({ [name]: owners });
      for (const roots of [[a.root], [a.repo]]) expect(await driver.call("finishedSessionPaths", { ...ask, db: a.dbPath, roots })).toEqual(reap.finishedSessionPaths(db, NOW, roots));
      const standIn = { tasks: name === "no registry" ? {} : tasksOf(b, ["w"]) };
      for (const roots of [(w: World) => [w.repo], (w: World) => [w.root]]) {
        const bun = await reap.reapSessionWorktree(a.wt, { db, chatActive, now: NOW, listOnly: () => false, roots: roots(a), probeOpenPaths: async () => [], stopInside: async () => {}, env: {}, switchDir: a.base });
        const rust = await driver.call<{ outcome: Json; acts: string[] }>("reapSession", { ...ask, db: b.dbPath, path: b.wt, roots: roots(b), openLater: [], env: {}, switchDir: b.base, standIn });
        expect({ [name]: rust.outcome }).toEqual({ [name]: bun as unknown as Json });
        const settled = name === "no registry" ? null : db.prepare("SELECT archived_checkout_ref AS ref FROM worktrees").get() as { ref: string | null } | null;
        if (bun.removed) expect(rust.acts).toEqual(settled ? [`begin w ${settled.ref}`, "finish w true"] : ["forget w"]);
        else expect(rust.acts).toEqual([]);
      }
      db.close();
      expect(left(b)).toEqual(left(a));
      expect(refs(b)).toBe(refs(a));
    });
  });

  /** The scripted server, the Bun way: every act is written with the words of `stand_in.rs`. */
  function bunHost(w: World, host: Json, acts: string[]) {
    const list = (key: string) => (host[key] ?? []) as string[];
    const rows = (host.rows as Json[]).map((r) => ({ ...r, createdAt: r.createdAtMs === null ? "?" : new Date(Number(r.createdAtMs)).toISOString() }));
    const checkouts = (host.checkouts ?? {}) as Record<string, { id: string; absPath: string; projectId: string }>;
    const commits = (host.deliveryCommits ?? {}) as Record<string, string>;
    const projects = host.projects as Array<{ id: string; slug: string; path: string }>;
    const db = new Database(w.dbPath);
    const runner = createWorktreeGcRunner({
      db,
      worktreeStore: {
        list: () => rows as never,
        update: (id: string) => { if (id !== "new") acts.push(`repair ${id}`); return null; },
        create: (input: unknown) => { acts.push(`register ${JSON.stringify(input)}`); return { id: "new" }; },
        listNamesForProject: () => new Set<string>(),
      },
      // Never the processes of the real machine.
      readProcesses: async () => (host.processesUnread
        ? { unread: String(host.processesUnread) }
        : ((host.processes ?? []) as [string, string][]).map(([command, cwd]) => ({ command, cwd }))),
      worktreeManager: {
        delete: async (id: string, opts: { deleteBranch?: boolean; includeForeign?: boolean; heldNow?: () => Promise<string | null> } = {}) => {
          const why = await opts.heldNow?.();
          if (why) { acts.push(`held ${id} ${why}`); return false; }
          acts.push(`delete ${id} branch=${opts.deleteBranch !== false} foreign=${opts.includeForeign === true}`);
          if (host.deleteError) throw new Error(String(host.deleteError));
          return host.deleteRefused !== true;
        },
        isMaterialising: (id: string) => list("materialising").includes(id),
      },
      roots: () => host.roots as never,
      externalActiveAt: (path) => list("externalActive").includes(path),
      projectStore: { get: (id) => projects.find((p) => p.id === id), list: () => projects },
      settings: () => host.settings as never,
      getTopicBySessionKey: () => null,
      resolveTopicCwd: () => null,
      liveCwds: () => list("liveCwds"),
      chatActive: (key) => list("activeChats").includes(key),
      svc: {
        get: (id: string) => ({ task: { id, projectId: "p", deliveryCommit: commits[id] ?? null } }),
        release: (r: { taskId: string; keepStatus?: boolean; reason: string }) => {
          acts.push(`release ${r.taskId} ${r.keepStatus ? "keep" : "park"}: ${r.reason}`);
          if (host.releaseError) throw new Error(String(host.releaseError));
        },
        addComment: (c: { taskId: string; content: string; once?: boolean }) => acts.push(`comment ${c.taskId} once=${c.once === true}: ${c.content}`),
        setDeliveryBranch: (id: string, branch: string) => acts.push(`stamp ${id} ${branch}`),
      },
      broadcast: (msg) => { const m = msg as { type: string; task?: { id: string } }; if (m.type === "task:updated") acts.push(`announce ${m.task!.id}`); },
      isInFlight: (id) => list("inFlight").includes(id),
      worktreeOfTask: (id) => checkouts[id] ?? null,
      deliveryIsOnMain: async () => (host.deliveryOnMain ?? null) as boolean | null,
      previewList: () => list("previews").map((taskId) => ({ taskId })),
      previewTeardown: async (id) => { acts.push(`teardown ${id}`); },
      listOwnedScripts: () => list("scripts").map((projectPath) => ({ processId: "x", pid: 1, projectPath, source: "script", status: "running" })),
    });
    return { runner, close: () => db.close() };
  }

  describe("the collector", () => {
    type Case = { name: string; change?: (w: World) => void; host?: (w: World) => Json; own?: Json; ask?: Json; sql?: string };
    const task = (status: string, more = "") => `INSERT INTO topics VALUES ('chat-one-two', 'w', NULL, 0, 'k'); INSERT INTO tasks VALUES ('t', '${status}', 0, 'chat-one-two', NULL); ${more}`;
    const quiet = "INSERT INTO task_comments VALUES ('t', 'comment', '2026-01-01T00:00:00.000Z');";
    const row = (w: World, more: Json = {}): Json => ({ id: "w", projectId: "p", absPath: w.wt, branchName: "work", mode: "branch", status: "ready", createdAtMs: 1000, ...more });
    const settings = { abandonDays: 7, gcForeign: "merged", maxPerProject: 20, quarantineDays: 7, listOnly: false };
    const second = (w: World) => { sh(w.repo, "worktree", "add", "-q", "-b", "second", join(w.root, "app/second")); };
    const tight = (w: World): Json => ({ settings: { ...settings, maxPerProject: 1 }, rows: [row(w), row(w, { id: "w2", absPath: join(w.root, "app/second"), branchName: "second", createdAtMs: 2000 })] });
    const away = (w: World): Json => ({ roots: { root: join(w.base, "elsewhere"), extraRoots: [] } });
    const cases: Case[] = [
      { name: "orphan row on main" },
      { name: "done on main", sql: task("done") },
      { name: "done with commits", sql: task("done"), change: (w) => commit(w.wt, "b.txt") },
      { name: "done and dirty", sql: task("done"), change: (w) => put(join(w.wt, "draft.txt")) },
      { name: "orphan and dirty", change: (w) => put(join(w.wt, "draft.txt")) },
      { name: "review on main", sql: task("review") },
      { name: "review on main, own ignored", sql: task("review"), change: (w) => put(join(w.wt, ".env")), own: { file: ".env" } },
      { name: "review with commits is slimmed", sql: task("review"), change: (w) => { commit(w.wt, "b.txt"); put(join(w.wt, "node_modules/x.js")); } },
      { name: "slim put off by a script", sql: task("review"), change: (w) => { commit(w.wt, "b.txt"); put(join(w.wt, "node_modules/x.js")); }, host: (w) => ({ previews: ["t"], checkouts: { t: { id: "w", absPath: w.wt, projectId: "p", name: "work" } } }) },
      { name: "at work", sql: task("in_progress") },
      { name: "silent for long", sql: task("in_progress", quiet), change: (w) => commit(w.wt, "b.txt") },
      { name: "silent, park refused", sql: task("in_progress", quiet), host: () => ({ releaseError: "busy" }) },
      { name: "silent, commits off the branch", sql: task("in_progress", quiet), change: (w) => { sh(w.wt, "checkout", "-q", "--detach"); commit(w.wt, "alone.txt"); } },
      { name: "branch gone under a review", sql: task("review"), change: (w) => { sh(w.wt, "checkout", "-q", "--detach"); sh(w.repo, "branch", "-D", "work"); }, host: () => ({ deliveryCommits: { t: "0123456789" }, deliveryOnMain: true }) },
      { name: "branch gone under a queued card", sql: task("todo"), change: (w) => { sh(w.wt, "checkout", "-q", "--detach"); sh(w.repo, "branch", "-D", "work"); } },
      { name: "live session", sql: task("done"), host: (w) => ({ liveCwds: [join(w.wt, "src")] }) },
      { name: "chat on the row", sql: task("done"), host: () => ({ activeChats: ["topic:chat-one"] }) },
      { name: "outside tool", sql: task("done"), host: (w) => ({ externalActive: [w.wt] }) },
      { name: "script inside", sql: task("done"), host: (w) => ({ scripts: [w.wt] }) },
      { name: "sub-agent", sql: task("done"), change: (w) => w.sql(`INSERT INTO subagents VALUES ('${w.wt}', 'running', NULL, 's')`) },
      { name: "in flight", sql: task("done"), host: () => ({ inFlight: ["t"] }) },
      { name: "a process inside", sql: task("done"), host: (w) => ({ processes: [["python3", join(w.wt, "src")]] }) },
      { name: "processes unreadable", sql: task("done"), host: () => ({ processesUnread: "Windows" }) },
      { name: "open chat", sql: task("done"), change: (w) => w.sql(`INSERT INTO topics VALUES ('other', NULL, '${w.wt}', 0, 'o')`) },
      { name: "list only", sql: task("done"), host: () => ({ settings: { ...settings, listOnly: true } }) },
      { name: "another branch", sql: task("done"), change: (w) => { sh(w.wt, "checkout", "-q", "-b", "other"); commit(w.wt, "elsewhere.txt"); } },
      { name: "hidden file", sql: task("done"), change: (w) => { sh(w.wt, "update-index", "--skip-worktree", "a.txt"); put(join(w.wt, "a.txt"), "local"); } },
      { name: "foreign lock", sql: task("done"), change: (w) => sh(w.repo, "worktree", "lock", "--reason", "mine", w.wt) },
      { name: "delete refused, five times", sql: task("done"), host: () => ({ deleteRefused: true }), ask: { times: 5 } },
      { name: "delete fails", sql: task("done"), host: () => ({ deleteError: "boom" }) },
      { name: "pending repaired", host: (w) => ({ rows: [row(w, { status: "pending" })] }), sql: task("in_progress") },
      { name: "pending without folder", host: (w) => ({ rows: [row(w, { status: "pending", absPath: join(w.root, "app/never") })] }) },
      { name: "pending materialising", host: (w) => ({ rows: [row(w, { status: "pending" })], materialising: ["w"] }) },
      { name: "pending just born", host: (w) => ({ rows: [row(w, { status: "pending", createdAtMs: Date.now() })] }) },
      { name: "error row", host: (w) => ({ rows: [row(w, { status: "error" })] }) },
      { name: "archived row", host: (w) => ({ rows: [row(w, { archivedCheckoutRef: "refs/heads/work" })] }) },
      { name: "no .git", sql: task("done"), change: (w) => rmSync(join(w.wt, ".git")) },
      { name: "registration lost", sql: task("done"), change: (w) => rmSync(join(w.repo, ".git/worktrees/work"), { recursive: true }) },
      { name: "folder gone", sql: task("done"), change: (w) => rmSync(w.wt, { recursive: true, force: true }) },
      { name: "made by another tool today", host: (w) => ({ rows: [row(w, { source: "codex", createdAtMs: Date.now() })] }) },
      { name: "foreign on main", host: away },
      { name: "foreign with an ignored file", host: away, change: (w) => put(join(w.wt, ".env")), own: { file: ".env" } },
      { name: "foreign and dirty", host: away, change: (w) => put(join(w.wt, "draft.txt")) },
      { name: "foreign with a task", host: away, sql: task("done") },
      { name: "foreign of unknown age", host: (w) => ({ ...away(w), rows: [row(w, { createdAtMs: null })] }) },
      { name: "foreign, switched off", host: (w) => ({ ...away(w), settings: { ...settings, gcForeign: "off" } }) },
      { name: "over the cap", host: tight, change: second, sql: task("review") },
      { name: "over the cap, asked for a project", host: tight, change: (w) => { second(w); put(join(w.wt, "node_modules/x.js")); }, ask: { ask: "cap", project: "p" } },
      { name: "over the cap, oldest at work", host: tight, change: second, sql: task("in_progress"), ask: { ask: "cap" } },
      { name: "slim of a task", host: (w) => ({ checkouts: { t: { id: "w", absPath: w.wt, projectId: "p", name: "work" } } }), change: (w) => put(join(w.wt, "node_modules/x.js")), ask: { ask: "slimTask", task: "t" } },
      { name: "slim of a task in flight", host: (w) => ({ inFlight: ["t"], checkouts: { t: { id: "w", absPath: w.wt, projectId: "p", name: "work" } } }), change: (w) => put(join(w.wt, "node_modules/x.js")), ask: { ask: "slimTask", task: "t" } },
      { name: "orphan with a creator", host: () => ({ rows: [] }), change: (w) => writeFileSync(join(w.repo, ".git/worktrees/work/topics-owner"), JSON.stringify({ worktreeId: "x", projectId: "p", createdAt: "", creator: "codex", session: { id: "s1", transcript: "/t.jsonl" } })) },
      { name: "vanished with our lock", host: () => ({ rows: [] }), change: (w) => { sh(w.repo, "worktree", "lock", "--reason", "topics:work", w.wt); rmSync(w.wt, { recursive: true, force: true }); } },
      { name: "vanished claude checkout", change: (w) => { sh(w.wt, "checkout", "-q", "--detach"); commit(w.wt, "alone.txt"); sh(w.repo, "worktree", "lock", "--reason", "claude-code:s", w.wt); rmSync(w.wt, { recursive: true, force: true }); } },
    ];
    const previews: Case[] = cases.filter((c) => !c.ask).map((c) => ({ ...c, name: `preview: ${c.name}`, ask: { ask: "plan" } }));
    for (const c of [...cases, ...previews]) test(c.name, async () => {
      const [a, b] = twins((w) => { if (c.sql) w.sql(c.sql); c.change?.(w); });
      const host = (w: World): Json => ({ settings, roots: { root: w.root, extraRoots: [] }, projects: [{ id: "p", slug: "app", path: w.repo }], rows: [row(w)], ...c.host?.(w) });
      const acts: string[] = [];
      const said = (kind: string) => (...parts: unknown[]) => {
        const line = parts.map((p) => (p instanceof Error ? p.message : String(p))).join(": ");
        // The probe of the dirt belongs to another module, stood in for on the Rust side.
        if (!line.startsWith("[worktree] ")) acts.push(`${kind} ${line}`);
      };
      const spies = [spyOn(console, "log").mockImplementation(said("log")), spyOn(console, "warn").mockImplementation(said("warn")), spyOn(console, "error").mockImplementation(said("warn"))];
      const { runner, close } = bunHost(a, host(a), acts);
      let answer: unknown;
      try {
        if (c.ask?.ask === "plan") {
          const plan = await runner.planWorktreeGc();
          answer = plan && { plan, payload: toPlanPayload(plan, (id) => `name of ${id}`) };
        } else if (c.ask?.ask === "cap") answer = await runner.enforceCap(c.ask.project as string | undefined);
        else if (c.ask?.ask === "slimTask") answer = await runner.slimWorktreeOfTask(String(c.ask.task));
        else { const all = []; for (let i = 0; i < Number(c.ask?.times ?? 1); i++) all.push(await runner.runWorktreeGc()); answer = all; }
      } finally { for (const spy of spies) spy.mockRestore(); }
      const db = new Database(b.dbPath);
      const idleDays = taskIdleDays(db, "t");
      db.close();
      const rust = await driver.call<{ answer: unknown; acts: string[] }>("runGc", {
        ...c.ask, db: b.dbPath, host: { ...host(b), idleDays: idleDays === null ? {} : { t: idleDays } }, standIn: { tasks: tasksOf(b, ["w", "w2"]), ...(c.own ? { ownIgnored: c.own } : {}) },
      });
      close();
      // Reasons are a map in Bun and an ordered list in Rust.
      const reasons = (v: unknown) => (Array.isArray(v) ? v.map((s: Json | null) => s && Array.isArray(s.keptReasons) ? { ...s, keptReasons: Object.fromEntries(s.keptReasons as [string, number][]) } : s) : v);
      expect({ [c.name]: norm({ answer: reasons(rust.answer), acts: rust.acts }, b) }).toEqual({ [c.name]: norm({ answer: answer ?? null, acts }, a) });
      expect({ [c.name]: left(b) }).toEqual({ [c.name]: left(a) });
      expect({ [c.name]: refs(b) }).toEqual({ [c.name]: refs(a) });
    });
  });
});
