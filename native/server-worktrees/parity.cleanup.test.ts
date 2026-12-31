/**
 * @covers RUSTSRV-05
 * The cleanup in Bun and in Rust on the same inputs. What changes the disk runs on
 * twin worlds, built alike and with the same commit ids, one per side: answers and
 * what is left on disk must match.
 *
 * `cargo test` runs it in parts, from `tests/cleanup.rs`.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PERSON_ARCHIVE_REASONS } from "../../server/lib/wake-adoption";
import * as slim from "../../scripts/lib/git/worktree-slim";
import * as ledger from "../../server/services/worktree-root-ledger";
import * as rootGc from "../../server/services/worktree-root-gc";
import { checkRoot, rootsOfDatabase } from "../../server/services/worktree-root-check";
import { worktreeRootDir } from "../../server/services/worktree-root";
import { fullestWorktreeVolume } from "../../scripts/lib/git/worktree-disk";
import { worktreeRootsFor } from "../../server/lib/worktree-roots";
import { legacyNodeCheckRoot, scratchId } from "../../server/services/worktree-scratch";
import { headHoldsCommitsOffBranch, headStatusOfCheckout } from "../../server/services/worktree-head-status";
import { abandonNoticeFromRepo, composeAbandonNotice } from "../../server/services/worktree-abandon-notice";
import * as idle from "../../server/services/worktree-idle-sweep";
import * as reap from "../../server/services/worktree-session-reap";
import { summarizePlan } from "../../server/services/worktree-summary";
import { defaultRunGit } from "../../scripts/lib/git/own-commits";
import { SUBAGENT_RESUME_WINDOW_MS } from "../../server/lib/subagent-store";
import { announceCleanup } from "../../server/services/cleanup-announce";
import { createCleanupGate, CleanupRoad } from "../../server/services/cleanup-gate";
import { cleanupMode, markAnnounced, recordServerEnvMode, resolveWorktreeGcMode, worktreeGcModeLoosens } from "../../server/services/worktree-gc-mode";
import type { WorktreeGcMode } from "../../shared/worktree-settings";
import { DAY, NOW, type Json, sh, put, commit, type World, world, twins, norm, left, refs, trashOf, reportsOf, door, published, written, openWorlds } from "./parity.world";

const driver = openWorlds();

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

  test("the mode, and what loosens it", async () => {
    const words = [null, "", " ", "list", " List ", "saved", "remove", "REMOVE", "wipe"];
    for (const fromEnv of [undefined, "", "list", "saved", "remove", "wipe"]) {
      const env = fromEnv === undefined ? {} : { TOPICS_WORKTREE_GC_MODE: fromEnv };
      for (const setting of words) {
        expect([setting, fromEnv, await driver.call("resolveWorktreeGcMode", { setting, env })]).toEqual([setting, fromEnv, resolveWorktreeGcMode({ worktreeGcMode: setting }, env)]);
        for (const after of words)
          expect([setting, after, fromEnv, await driver.call("worktreeGcModeLoosens", { before: setting, after, env })]).toEqual([setting, after, fromEnv, worktreeGcModeLoosens({ worktreeGcMode: setting }, { worktreeGcMode: after }, env)]);
      }
    }
  });

  test("the first round, the switches and the words of the notice", async () => {
    const [a, b] = twins();
    const same = async (chosen: WorktreeGcMode, now: number, env: Record<string, string> = {}) => {
      const rust = await driver.call<Json>("cleanupMode", { dir: reportsOf(b), chosen, now, env });
      expect([chosen, now - NOW, env, norm(rust, b)]).toEqual([chosen, now - NOW, env, norm(cleanupMode(reportsOf(a), chosen, env, now), a)]);
    };
    const every = async () => {
      for (const chosen of ["list", "saved", "remove"] as const) for (const now of [NOW - 2 * DAY, NOW, NOW + DAY - 1, NOW + DAY, NOW + 3 * DAY]) await same(chosen, now);
      await same("saved", NOW + 3 * DAY, { TOPICS_WORKTREE_IDLE_SWEEP: "off" });
    };
    await every();
    markAnnounced(reportsOf(a), { folders: 2, bytes: 5 }, NOW);
    await driver.call("markAnnounced", { dir: reportsOf(b), folders: 2, bytes: 5, now: NOW });
    await every();
    for (const env of [{ TOPICS_WORKTREE_GC_MODE: "list" }, {}] as Record<string, string>[]) {
      recordServerEnvMode(reportsOf(a), env);
      await driver.call("recordServerEnvMode", { dir: reportsOf(b), env });
      await every();
      expect(written(b)).toEqual(written(a));
    }
    for (const w of [a, b]) put(join(reportsOf(w), "server-env.json"), "{broken");
    await every();
    for (const w of [a, b]) put(join(reportsOf(w), "disabled"), "");
    await every();
    for (const language of ["it", "en-GB", null]) for (const folders of [0, 1, 7]) for (const bytes of [0, 2e9, 1_234_567_890]) for (const own of [false, true]) {
      let said: { title: string; body: string } | null = null;
      const paths = Array.from({ length: folders }, (_, i) => `/f${i}`);
      await announceCleanup(paths, { dir: "/reports", language, trash: own ? "topics" : "system", notify: (n) => { said = { title: n.title, body: n.body }; return false; }, weigh: async () => new Map([["/f0", bytes]]) });
      const rust = await driver.call("announcementText", { dir: "/reports", folders, bytes: folders ? bytes : 0, english: !!language?.startsWith("en"), own });
      expect(rust).toEqual(said!);
    }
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
    // With no Trash, or one that refuses, an expired folder stays.
    expect(await driver.call("purgeQuarantine", { root: b.root, days: 7, now: NOW + 8 * DAY, trash: "" })).toBe(await ledger.purgeQuarantine(a.root, 7, NOW + 8 * DAY, async () => false));
    expect(left(b)).toEqual(left(a));
    for (const now of [NOW, NOW + 8 * DAY]) {
      const bun = await ledger.purgeQuarantine(a.root, 7, now, async (p) => (await door(trashOf(a))(p)).ok);
      expect(await driver.call("purgeQuarantine", { root: b.root, days: 7, now, trash: trashOf(b) })).toBe(bun);
      expect(left(b)).toEqual(left(a));
    }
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
      w.sql(`INSERT INTO worktrees VALUES ('w', 'p', '${w.wt}', 'branch', 'ready', NULL, '2026-01-02T03:04:05.678Z', 'work'), ('gone', 'p', '${join(w.root, "app/gone")}', 'branch', 'ready', NULL, '2026-01-02', NULL)`);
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

  describe("the gate", () => {
    type Gated = { name: string; change?: (w: World) => void; mode?: WorktreeGcMode; processes?: (w: World) => [string, string][]; unread?: string; noDb?: boolean; noTrash?: boolean; refuses?: string; preview?: boolean; road?: CleanupRoad; remote?: boolean; own?: string };
    const own = (rel: string) => (w: World) => put(join(w.wt, rel), "only here");
    const row = (w: World) => w.sql(`INSERT INTO worktrees VALUES ('w', 'p', '${w.wt}', 'branch', 'ready', NULL, '2026-01-02', 'work')`);
    const sql = (text: string) => (w: World) => w.sql(text);
    const local = (w: World) => commit(w.wt, "local.txt");
    const recent = new Date(NOW - DAY / 2).toISOString();
    const cases: Gated[] = [
      { name: "saved in full" },
      { name: "installed dependencies", change: (w) => { own("node_modules/a.js")(w); own("client/node_modules/b.js")(w); } },
      { name: "a changed file", change: (w) => put(join(w.wt, "a.txt"), "changed") },
      { name: "a file git never saw", change: own("new.txt") },
      { name: "an ignored file only it has", change: own(".env") },
      { name: "a video in an ignored folder", change: own("dist/final.mp4") },
      { name: "a copy of the main checkout's", change: (w) => { own("data/report.html")(w); put(join(w.repo, "data/report.html"), "only here"); } },
      { name: "a copy that differs", change: (w) => { own("data/report.html")(w); put(join(w.repo, "data/report.html"), "only herE"); } },
      { name: "a precious copy", change: (w) => { own(".env")(w); put(join(w.repo, ".env"), "only here"); } },
      { name: "a script output", change: (w) => { put(join(w.repo, ".git/info/exclude"), ".cache/checks/\n"); own(".cache/checks/server.tsbuildinfo")(w); } },
      { name: "a link with a known name", change: (w) => { put(join(w.repo, ".git/info/exclude"), ".cache/checks/\n"); mkdirSync(join(w.wt, ".cache/checks"), { recursive: true }); symlinkSync(join(w.repo, "a.txt"), join(w.wt, ".cache/checks/relay.tsbuildinfo")); } },
      { name: "a link of the main checkout", change: (w) => symlinkSync(join(w.wt, "a.txt"), join(w.repo, "from-main")) },
      { name: "a commit on the local branch only", change: local },
      { name: "a commit on another branch", change: (w) => { sh(w.wt, "checkout", "-q", "-b", "other"); local(w); } },
      { name: "a branch ahead while the folder sits on main", change: (w) => { local(w); sh(w.wt, "checkout", "-q", "--detach", "main"); } },
      { name: "a branch the remote deleted", change: (w) => { local(w); sh(w.repo, "push", "-q", "origin", "work"); sh(join(w.base, "origin.git"), "update-ref", "-d", "refs/heads/work"); } },
      { name: "no remote", remote: false },
      { name: "a remote that does not answer", change: (w) => { local(w); sh(w.repo, "remote", "set-url", "origin", join(w.base, "nowhere.git")); } },
      { name: "a process inside", processes: (w) => [["vim", join(w.wt, "sub")]] },
      { name: "processes unreadable", unread: "lsof" },
      { name: "a running agent", change: (w) => w.sql(`INSERT INTO subagents VALUES ('${w.wt}', 'running', NULL, 'k')`) },
      { name: "a resumable agent", change: (w) => w.sql(`INSERT INTO subagents VALUES ('${join(w.wt, "sub")}', 'retired', '${recent}', 'k')`) },
      { name: "an open chat", change: sql("INSERT INTO topics VALUES ('t', 'w', NULL, 0, 'k')") },
      { name: "an open card on the second chat", change: sql("INSERT INTO topics VALUES ('t1', 'w', NULL, 1, 'k1'), ('t2', 'w', NULL, 1, 'k2'); INSERT INTO tasks (id, status, archived, assigned_topic_id, delivery_branch) VALUES ('c1', 'done', 0, 't1', NULL), ('c2', 'review', 0, 't2', NULL)") },
      { name: "an open card that delivers its branch", change: sql("INSERT INTO tasks (id, status, archived, assigned_topic_id, delivery_branch) VALUES ('c', 'todo', 0, NULL, 'work')") },
      { name: "an open card whose attempt used it", change: sql("INSERT INTO tasks (id, status, archived, assigned_topic_id, delivery_branch) VALUES ('c', 'backlog', 0, NULL, NULL); INSERT INTO task_attempts VALUES ('c', 'w', 'running', NULL, NULL)") },
      { name: "a closed card and an old agent", change: (w) => { w.sql("INSERT INTO tasks (id, status, archived, assigned_topic_id, delivery_branch) VALUES ('c', 'done', 0, NULL, 'work')"); w.sql(`INSERT INTO subagents VALUES ('${w.wt}', 'retired', '2026-01-01T00:00:00.000Z', 'k')`); sh(w.repo, "worktree", "lock", "--reason", "topics:work", w.wt); }, mode: "saved" },
      { name: "somebody else's lock", change: (w) => sh(w.repo, "worktree", "lock", "--reason", "mine", w.wt) },
      { name: "no registry", noDb: true },
      { name: "not registered in git", change: (w) => rmSync(join(w.repo, ".git/worktrees"), { recursive: true }) },
      { name: "no Trash", noTrash: true },
      { name: "a Trash that refuses", refuses: "disk" },
      { name: "a preview", preview: true },
      { name: "a preview while only listing", preview: true, mode: "list", change: local },
      { name: "only listing", mode: "list" },
      { name: "remove takes local commits", mode: "remove", change: local },
      { name: "remove keeps a dirty folder", mode: "remove", change: own("new.txt") },
      { name: "remove lets regenerable names go", mode: "remove", change: own("dist/out.js") },
      // Ignored files are another module's in Rust: the driver is told what it would find.
      { name: "remove keeps a file of its own", mode: "remove", change: own(".env"), own: ".env" },
      { name: "remove keeps a lock", mode: "remove", change: (w) => sh(w.repo, "worktree", "lock", "--reason", "topics:work", w.wt) },
      { name: "a detached folder is named in the report", change: (w) => sh(w.wt, "checkout", "-q", "--detach"), road: "session-end" },
    ];
    for (const c of cases) test(c.name, async () => {
      const [a, b] = twins((w) => { if (c.remote !== false) published(w); row(w); c.change?.(w); });
      const mode = c.mode ?? "saved";
      const road = c.road ?? "gc";
      const branch = c.road === "session-end" ? null : "work";
      const db = new Database(a.dbPath);
      const processes = c.processes?.(a) ?? [];
      const gate = createCleanupGate({
        road, mode: () => mode, db: c.noDb ? null : db, reportDir: reportsOf(a),
        trash: c.noTrash ? undefined : c.refuses ? async () => ({ ok: false, error: c.refuses }) : door(trashOf(a)),
        readProcesses: async () => (c.unread ? { unread: c.unread } : processes.map(([command, cwd]) => ({ command, cwd }))),
      });
      const folder = { id: "w", path: a.wt, repo: a.repo, branch };
      gate.begin();
      const unsaved = await gate.unsaved(folder, { preview: c.preview });
      const stayed = unsaved === null && !c.preview ? await gate.remove(folder) : null;
      const report = await gate.report();
      db.close();
      const rust = await driver.call<{ unsaved: string | null; stayed: string | null; report: Json }>("gate", {
        db: c.noDb ? null : b.dbPath, preview: c.preview === true, standIn: c.own ? { ownIgnored: { file: c.own } } : {}, remove: !c.preview, folder: { id: "w", path: b.wt, repo: b.repo, branch },
        gate: { road, mode, reportDir: reportsOf(b), trash: c.noTrash ? null : trashOf(b), trashRefuses: c.refuses, processes: c.processes?.(b) ?? [], processesUnread: c.unread },
      });
      expect({ unsaved: norm(rust.unsaved, b), stayed: norm(rust.stayed, b) }).toEqual({ unsaved: norm(unsaved, a), stayed: norm(stayed, a) });
      expect([report.removed.length, rust.report.trash]).toEqual([(rust.report.removed as unknown[]).length, report.trash]);
      expect(written(b)).toEqual(written(a));
      expect(left(b)).toEqual(left(a));
      expect(refs(b)).toBe(refs(a));
    });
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
