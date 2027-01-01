/**
 * @covers RUSTSRV-05
 * The cleanup in Rust against what Bun did on the same inputs
 * (`parity.cleanup.cases.json`). What changes the disk runs on a world built as
 * Bun's was, with the same commit ids: answers and what is left on disk must match.
 *
 * `cargo test` runs it in parts, from `tests/cleanup.rs`.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { WorktreeGcMode } from "../../shared/worktree-settings";
import { recordedCases } from "../recorded";
import { DAY, NOW, type Json, sh, put, commit, type World, world, still, norm, left, refs, trashOf, reportsOf, published, written, openWorlds } from "./parity.world";

const driver = openWorlds();
const bunSaid = recordedCases(import.meta.path);
/** Holds what the driver did to what Bun did, both with the instants of the run written as distances. */
const held = (key: string, value: unknown, as: (v: unknown) => unknown = (v) => v) => expect(as(still(value))).toEqual(as(bunSaid.take(key)));


function* booleans(names: string[]): Generator<Json> {
  for (let bits = 0; bits < 1 << names.length; bits++) yield Object.fromEntries(names.map((name, i) => [name, (bits >> i & 1) === 1]));
}

describe("pure decisions", () => {
  test("classes of a root entry, every combination", async () => {
    const names = ["hasRow", "folderPresent", "inRoot", "hasDotGit", "standaloneRepo", "inGitList", "isSymlink", "liveInside", "projectKnown", "creatorMarked", "owned", "registrationLost"];
    const cases = [...booleans(names)].flatMap((facts) => [0, DAY].map((ageMs) => ({ ...facts, ageMs })));
    const answers = await Promise.all(cases.map((facts) => driver.call("classifyRootEntry", facts)));
    held("classes of a root entry", answers);
  });

  test("the idle decision, every combination", async () => {
    const names = ["isMain", "locked", "exists", "gitOk", "dirty", "untracked", "inMain", "sameAsOrigin", "unpublished"];
    const cards = [["free", null], [{ held: "t" }, "t"], ["unknown", undefined]] as const;
    const owns = [[null, null], ["none", { ok: true, path: null }], [{ file: ".env" }, { ok: true, path: ".env" }], ["unreadable", { ok: false }]] as const;
    const policy = { removeAfterDays: 7, slimAfterHours: 24 };
    const calls: Array<Promise<unknown>> = [];
    let n = 0;
    for (const facts of booleans(names)) for (const openProcess of [null, true, false]) for (const [card] of cards) for (const [own] of owns) {
      const lastActivityMs = NOW - [0, 2 * DAY, 8 * DAY][n++ % 3]!;
      const base = { ...facts, openProcess, lastActivityMs };
      calls.push(driver.call("decideIdle", { facts: { ...base, activeCard: card, ownIgnored: own }, now: NOW, policy }));
    }
    held("the idle decision", await Promise.all(calls));
  });

  test("policies, switches, names, notices", async () => {
    const policies: Array<[string[], Record<string, string>]> = [
      [[], {}], [["--idle-days", "3"], {}], [["--idle-days"], { TOPICS_WORKTREE_IDLE_DAYS: "2.5" }], [["--idle-days", "-1"], { TOPICS_WORKTREE_IDLE_DAYS: "x" }],
      [["--slim-hours", "999"], {}], [[], { TOPICS_WORKTREE_SLIM_HOURS: "5", TOPICS_WORKTREE_IDLE_DAYS: "" }],
    ];
    for (const [i, [argv, env]] of policies.entries()) held(`idle policy ${i}`, await driver.call("idlePolicyFrom", { argv, env }));
    for (const value of [undefined, "", "on", "OFF", " no ", "0", "false"]) {
      const env = value === undefined ? {} : { TOPICS_WORKTREE_IDLE_SWEEP: value };
      held(`sweep off ${value}`, await driver.call("idleSweepOffReason", { env, dir: "/nowhere" }));
    }
    for (const folder of ["work", "My Folder", "123-abc", "éà", "___", "a".repeat(80), "Fix/Thing--2"])
      for (const taken of [[], ["work", "work-2", "adopted"]])
        held(`name for ${folder} with ${taken.length} taken`, await driver.call("nameForAdopted", { folder, taken }));
    for (const names of [["/a/b"], ["/a/b/", "/c"], ["C:\\x"], ["a\\b"]]) held(`under paths ${names}`, await driver.call("underPaths", { column: "cwd", names }));
    held("session constants", await driver.call("sessionConstants"));
    const open = ["/a/b/c", "/ab"];
    for (const names of [["/a/b"], ["/a"], ["/ab"], ["/abc"], []]) held(`open inside ${names}`, await driver.call("openInside", { open, names }));
    let n = 0;
    for (const reason of ["branch sparito. ", ""]) for (const branch of ["topics/x", null]) for (const state of ["present", "gone", "unverified"] as const)
      for (const ahead of [null, 0, 3]) for (const landed of [true, false]) for (const commit of ["0123456789", null]) for (const fate of ["backlog", "stays"] as const)
        held(`abandon notice ${n++}`, await driver.call("composeAbandonNotice", { reason, branch, state, ahead, landed, commit, fate }));
  });

  test("the mode, and what loosens it", async () => {
    const words = [null, "", " ", "list", " List ", "saved", "remove", "REMOVE", "wipe"];
    for (const fromEnv of [undefined, "", "list", "saved", "remove", "wipe"]) {
      const env = fromEnv === undefined ? {} : { TOPICS_WORKTREE_GC_MODE: fromEnv };
      for (const setting of words) {
        held(`mode of ${setting} under ${fromEnv}`, [setting, fromEnv, await driver.call("resolveWorktreeGcMode", { setting, env })]);
        for (const after of words)
          held(`loosens ${setting}>${after} under ${fromEnv}`, [setting, after, fromEnv, await driver.call("worktreeGcModeLoosens", { before: setting, after, env })]);
      }
    }
  });

  test("the first round, the switches and the words of the notice", async () => {
    const b = world();
    let n = 0;
    const same = async (chosen: WorktreeGcMode, now: number, env: Record<string, string> = {}) => {
      const rust = await driver.call<Json>("cleanupMode", { dir: reportsOf(b), chosen, now, env });
      held(`cleanup mode ${n++}`, [chosen, now - NOW, env, norm(rust, b)]);
    };
    const every = async () => {
      for (const chosen of ["list", "saved", "remove"] as const) for (const now of [NOW - 2 * DAY, NOW, NOW + DAY - 1, NOW + DAY, NOW + 3 * DAY]) await same(chosen, now);
      await same("saved", NOW + 3 * DAY, { TOPICS_WORKTREE_IDLE_SWEEP: "off" });
    };
    await every();
    await driver.call("markAnnounced", { dir: reportsOf(b), folders: 2, bytes: 5, now: NOW });
    await every();
    for (const env of [{ TOPICS_WORKTREE_GC_MODE: "list" }, {}] as Record<string, string>[]) {
      await driver.call("recordServerEnvMode", { dir: reportsOf(b), env });
      await every();
      held(`reports with env ${JSON.stringify(env)}`, written(b));
    }
    put(join(reportsOf(b), "server-env.json"), "{broken");
    await every();
    put(join(reportsOf(b), "disabled"), "");
    await every();
    for (const language of ["it", "en-GB", null]) for (const folders of [0, 1, 7]) for (const bytes of [0, 2e9, 1_234_567_890]) for (const own of [false, true]) {
      const rust = await driver.call("announcementText", { dir: "/reports", folders, bytes: folders ? bytes : 0, english: !!language?.startsWith("en"), own });
      held(`announcement ${language} ${folders} ${bytes} ${own}`, rust);
    }
  });

  test("slimming choices", async () => {
    const slimNames = bunSaid.take<string[]>("the names that slim");
    expect(await driver.call("slimNames")).toEqual(slimNames);
    for (const name of [...slimNames, "target", "dist", "data"]) for (const markers of [[], ["CACHEDIR.TAG"]]) for (const skip of [undefined, "node_modules, target"])
      held(`slimmable ${name} ${markers} ${skip}`, await driver.call("isSlimmableDirName", { name, markers, skip }));
    const lists = { candidates: ["a", "b", "c", "d"], ignored: ["a", "b"], tracked: ["b", "c"] };
    held("slim targets", await driver.call("pickSlimTargets", lists));
    for (const bytes of [0, 1, 52_428, 1_048_576, 123_456_789]) held(`megabytes ${bytes}`, await driver.call("formatMb", { bytes }));
  });

  test("roots, disks, short names, summary", async () => {
    const w = world();
    let n = 0;
    const inWorld = (value: unknown) => norm(value, w);
    for (const env of [{ TOPICS_HOME: w.base }, { TOPICS_HOME: w.base, TOPICS_WORKTREES_DIR: w.root }, { TOPICS_HOME: w.base, TOPICS_WORKTREES_DIR: "" }])
      for (const setting of [null, " ", w.root]) held(`worktree root ${n++}`, inWorld(await driver.call("worktreeRootDir", { env, setting })));
    const volumes: Record<string, [number, number, number]> = { [join(w.base, "one")]: [4096, 5_000_000, 9_000_000], [w.base]: [4096, 1_000_000, 0] };
    for (const roots of [[], [join(w.base, "one")], [join(w.base, "one"), join(w.base, "two", "deep")]])
      held(`fullest volume of ${roots.length}`, inWorld(await driver.call("fullestVolume", { roots, volumes })));
    for (const parts of [["a"], ["a", "b"], ["é", ""]]) held(`scratch id ${parts}`, await driver.call("scratchId", { parts }));
    for (const home of ["/fixed/home", "/fixed/other"]) held(`legacy node check root ${n++}`, inWorld(await driver.call("legacyNodeCheckRoot", { home, tmp: "/fixed/tmp", defaultHome: "/fixed/home" })));
    const entry = (cls: string, bytes: number | null) => ({ absPath: "/x", projectId: null, projectName: null, rowId: null, cls, rootAction: "wait", plannedAction: null, reason: "", bytes, from: null });
    for (const entries of [[], [entry("tracked", 5), entry("orphan", null), entry("ghost", 7), entry("foreign", 9), entry("quarantined", 1)]]) for (const freeGb of [null, 12.345]) {
      const plan = { entries, foreignCount: 1, scanMs: 3, overCap: [] };
      held(`summary ${n++}`, await driver.call("summarizePlan", { plan, root: "/r", freeGb, at: NOW }));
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

  // The folders are met in the order the file system lists them, which differs from one machine to another.
  const byPath = (value: unknown) => {
    const sorted = (list: Json[]) => [...list].sort((a, b) => String(a.relPath).localeCompare(String(b.relPath)));
    const out = value as { removed?: Json[]; refused?: Json[] };
    return { ...out, ...(out.removed ? { removed: sorted(out.removed) } : {}), ...(out.refused ? { refused: sorted(out.refused) } : {}) };
  };

  test("slimming", async () => {
    const broken = (w: World) => { litter(w); writeFileSync(join(w.wt, ".git"), "gitdir: /nowhere\n"); };
    for (const [c, change] of [litter, broken, () => {}].entries()) for (const siblingProofs of [false, true]) for (const skip of ["", "node_modules"]) {
      const b = world(change);
      const key = `slimming ${c}, proofs ${siblingProofs}, skip ${skip}`;
      held(key, norm(await driver.call("slimWorktree", { root: b.wt, siblingProofs, skip }), b), byPath);
      held(`${key}: left`, left(b));
    }
  });

  test("ledger and quarantine", async () => {
    const litter = (w: World) => {
      put(join(w.root, "app/ghost/left.txt"));
      put(join(w.root, "app/late/left.txt"));
      put(join(w.root, ".quarantine/2020-01-01/app/old/x.txt"));
      put(join(w.root, ".quarantine/not-a-day/app/kept/x.txt"));
      put(join(w.root, ".quarantine/2020-01-01/app/file.txt"));
    };
    const b = world(litter);
    let n = 0;
    const both = async (fn: string, args: (w: World) => Json) => {
      const step = `ledger ${n++}: ${fn}`;
      held(step, norm(await driver.call(fn, { now: NOW, ...args(b) }), b));
      held(`${step}, left`, left(b));
    };
    const at = (w: World, name: string) => join(w.root, "app", name);
    for (const rel of ["app/work", "app", "_scratch/x", "app/.x", "a/b/c", "../x", ""]) await both("slugAndName", (w) => ({ root: w.root, path: join(w.root, rel) }));
    await both("hasRootSentinel", (w) => ({ root: w.root }));
    await both("writeRootSentinel", (w) => ({ root: w.root }));
    await both("hasRootSentinel", (w) => ({ root: w.root }));
    const rows = (w: World) => [w.wt, join(w.base, "other/app/x"), join(w.root, "unknown/x")];
    await both("pastRootsFromRows", (w) => ({ rows: rows(w), slugs: ["app"] }));
    await both("quarantineGhostFolder", (w) => ({ root: w.root, path: at(w, "ghost") }));
    for (const name of ["ghost", "late", "work"]) {
      await both("markFolderOwned", (w) => ({ root: w.root, path: at(w, name), worktreeId: "w" }));
      await both("folderOwned", (w) => ({ root: w.root, path: at(w, name) }));
      await both("quarantineGhostFolder", (w) => ({ root: w.root, path: at(w, name) }));
    }
    const listed = (list: Array<{ path: string }>) => [...list].sort((x, y) => (x.path < y.path ? -1 : 1));
    held("the quarantine", norm(listed(await driver.call("listQuarantine", { root: b.root })), b));
    const late = async (w: World) => (await driver.call<Array<{ path: string; from: string }>>("listQuarantine", { root: w.root })).find((q) => q.from.endsWith("late"))!.path;
    const mine = await late(b);
    await both("restoreQuarantined", (w) => ({ root: w.root, path: mine }));
    await both("restoreQuarantined", (w) => ({ root: w.root, path: at(w, "nothing") }));
    // With no Trash, or one that refuses, an expired folder stays.
    held("purge with no Trash", await driver.call("purgeQuarantine", { root: b.root, days: 7, now: NOW + 8 * DAY, trash: "" }));
    held("purge with no Trash: left", left(b));
    for (const now of [NOW, NOW + 8 * DAY]) {
      held(`purge ${(now - NOW) / DAY} days on`, await driver.call("purgeQuarantine", { root: b.root, days: 7, now, trash: trashOf(b) }));
      held(`purge ${(now - NOW) / DAY} days on: left`, left(b));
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
      w.sql(`INSERT INTO worktrees VALUES ('w', 'p', '${w.wt}', 'branch', 'ready', NULL, '2026-01-02T03:04:05.678Z', 'work'), ('gone', 'p', '${join(w.root, "app/gone")}', 'branch', 'ready', NULL, '2026-01-02', NULL)`);
      w.sql(`INSERT INTO projects VALUES ('app', '${w.repo}')`);
    });
    // The driver writes the marks Bun wrote, held to Bun's by the ledger case.
    await driver.call("writeRootSentinel", { root: w.root, now: NOW });
    await driver.call("markFolderOwned", { root: w.root, path: join(w.root, "app/owned"), worktreeId: "w" });
    const byPath = (list: Json[]) => [...list].sort((x, y) => (String(x.absPath) < String(y.absPath) ? -1 : 1));
    const projects = [join(w.root, "project")];
    const rust = await driver.call<{ entries: Json[]; checkouts: string[] }>("scanWorktreeRoot", { root: w.root, now: NOW + 5 * DAY, projects });
    const mine = byPath(rust.entries);
    held("the scan of a root", { checkouts: norm(rust.checkouts.sort(), w), entries: norm(mine, w), ages: mine.map((e) => Math.round(Number(e.ageMs) / 60_000)) });
    for (const now of [NOW, NOW + 5 * DAY]) for (const extraRoots of [[], [w.repo]]) {
      const rows = [{ id: "w", projectId: "p", absPath: w.wt, status: "ready" as const, createdAtMs: 0 }, { id: "gone", projectId: "p", absPath: join(w.root, "app/gone"), status: "ready" as const, createdAtMs: 0 }];
      const sorted = (c: { problems: string[]; notes: string[] }) => ({ ...c, problems: [...c.problems].sort(), notes: [...c.notes].sort() });
      held(`check of the root, ${(now - NOW) / DAY} days on, ${extraRoots.length} extra`, norm(sorted(await driver.call("checkRoot", { rows, root: w.root, extraRoots, now, projects })), w));
    }
    for (const env of [{ TOPICS_HOME: w.base }, { TOPICS_HOME: w.base, TOPICS_WORKTREES_DIR: w.repo }]) {
      held(`roots of the database, ${Object.keys(env).length} settings`, norm(await driver.call("rootsOfDatabase", { path: w.dbPath, env, now: NOW }), w));
    }
    expect(await driver.call("rootsOfDatabase", { path: join(w.base, "missing.db"), now: NOW })).toEqual({ failed: true });
  });

  describe("the gate", () => {
    type Gated = { name: string; change?: (w: World) => void; mode?: WorktreeGcMode; processes?: (w: World) => [string, string][]; unread?: string; noDb?: boolean; noTrash?: boolean; refuses?: string; preview?: boolean; road?: "gc" | "session-end"; remote?: boolean; own?: string };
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
      const build = (w: World) => { if (c.remote !== false) published(w); row(w); c.change?.(w); };
      const b = world(build);
      const mode = c.mode ?? "saved";
      const road = c.road ?? "gc";
      const branch = c.road === "session-end" ? null : "work";
      const rust = await driver.call<{ unsaved: string | null; stayed: string | null; report: Json }>("gate", {
        db: c.noDb ? null : b.dbPath, preview: c.preview === true, standIn: c.own ? { ownIgnored: { file: c.own } } : {}, remove: !c.preview, folder: { id: "w", path: b.wt, repo: b.repo, branch },
        gate: { road, mode, reportDir: reportsOf(b), trash: c.noTrash ? null : trashOf(b), trashRefuses: c.refuses, processes: c.processes?.(b) ?? [], processesUnread: c.unread },
      });
      held(`gate: ${c.name}`, { unsaved: norm(rust.unsaved, b), stayed: norm(rust.stayed, b), removed: (rust.report.removed as unknown[]).length, trash: rust.report.trash, written: written(b), left: left(b), refs: refs(b) });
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
    let n = 0;
    for (const change of changes) {
      const w = world(change);
      for (const mode of ["branch", "reuse", "detached"] as const) for (const branch of ["work", "nothing", null]) for (const repo of [w.repo, null])
      {
        held(`head status ${n++}`, await driver.call("headStatus", { path: w.wt, branch, mode, repo }));
      }
      held(`commits off the branch ${n++}`, await driver.call("headHoldsCommitsOffBranch", { path: w.wt, branch: "work", repo: w.repo }));
      for (const branch of ["work", "nothing", null]) for (const repo of [w.repo, join(w.base, "missing"), null])
      {
        held(`notice from the repository ${n++}`, await driver.call("abandonNotice", { reason: "r", repo, branch }));
      }
      for (const path of [w.repo, w.wt, w.root]) held(`worktrees listed ${n++}`, norm(await driver.call("listWorktrees", { path }), w));
    }
    const w = world();
    const main = dirname(sh(w.wt, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    const paths = [w.wt, w.repo, w.root, w.wt];
    for (const known of [[main], []]) {
      held(`roots for the paths, ${known.length} known`, norm(await driver.call("worktreeRootsFor", { paths, known }), w));
    }
  });
});
