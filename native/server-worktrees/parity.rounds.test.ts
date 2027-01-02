/**
 * @covers RUSTSRV-05
 * The rounds of the cleanup, run by Rust on worlds built as those Bun ran them on
 * (`parity.rounds.cases.json`); `tests/cleanup.rs` runs them in parts.
 */
import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorktreeGcMode } from "../../shared/worktree-settings";
import { recordedCases } from "../recorded";
import { DAY, NOW, type Json, sh, put, commit, type World, world, still, norm, left, refs, trashOf, reportsOf, published, written, openWorlds } from "./parity.world";

/** A merged pull request, as Bun reads it from GitHub. */
type MergedPull = { number: number; state: string; mergeCommit: string; headRefOid: string; armed: boolean; dequeued: boolean; intoDefault: boolean };

const driver = openWorlds();
const bunSaid = recordedCases(import.meta.path);
/** Holds what the driver did to what Bun did, both with the instants of the run written as distances. */
const held = (key: string, value: unknown) => expect(still(value)).toEqual(bunSaid.take(key));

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
    const gated = (["saved", "remove"] as const).flatMap((gate) => rounds.map((r) => ({ ...r, gate, name: `${gate} gate: ${r.name}` })));
    for (const round of [...rounds, ...gated] as Array<Round & { gate?: WorktreeGcMode }>) test(round.name, async () => {
      const build = (w: World) => { if (round.gate) published(w); round.change?.(w); };
      const b = world(build);
      const asked = (w: World): Json => ({ now: NOW + 30 * DAY, apply: true, open: [], openLater: [], ...round.ask?.(w) });
      const rust = await driver.call("runIdleSweep", {
        ...asked(b), ...(round.gate ? { db: b.dbPath, gate: { mode: round.gate, reportDir: reportsOf(b), trash: trashOf(b) } } : {}), repo: b.repo, policy, env: {}, switchDir: b.base, card: asked(b).unknown ? "unknown" : round.card ? { held: round.card } : "free",
        standIn: round.own ? { ownIgnored: { file: round.own } } : {},
      });
      held(`sweep: ${round.name}`, { answer: norm(rust, b), written: written(b), left: left(b), refs: refs(b), listed: norm((await driver.call("listWorktrees", { path: b.repo })), b) });
    });
  });

  /** Which task a worktree belongs to: another module's, handed to the driver as Bun read it. */
  const tasksOf = (key: string, w: World, ids: string[]) => bunSaid.take<Json>(`tasks of ${key}`);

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
      ["queued card", (w) => { chat(w, "'c', NULL, NULL, 1, 'k'"); w.sql("INSERT INTO tasks (id, status, archived, assigned_topic_id, delivery_branch) VALUES ('t', 'todo', 0, 'c', 'work')"); }],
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
      const build = (w: World) => {
        w.sql(`INSERT INTO worktrees VALUES ('w', 'p', '${top(w)}', 'branch', 'ready', NULL, '${old}', 'work')`);
        change(w);
      };
      const b = world(build);
      const ask = { now: NOW, activeChats: ["live"] };
      // The paths are the driver's own world's: Bun's are its world's, written alike.
      const names = [top(b)];
      held(`session ${name}: owners`, norm(await driver.call("sessionOwners", { ...ask, db: b.dbPath, row: "w", names }), b));
      for (const [i, roots] of [(w: World) => [w.root], (w: World) => [w.repo]].entries()) {
        held(`session ${name}: finished paths ${i}`, norm(await driver.call("finishedSessionPaths", { ...ask, db: b.dbPath, roots: roots(b) }), b));
      }
      const standIn = { tasks: name === "no registry" ? {} : tasksOf(`session ${name}`, b, ["w"]) };
      for (const [i, roots] of [(w: World) => [w.repo], (w: World) => [w.root]].entries()) {
        const rust = await driver.call<{ outcome: Json; acts: string[] }>("reapSession", { ...ask, db: b.dbPath, path: b.wt, roots: roots(b), openLater: [], env: {}, switchDir: b.base, standIn });
        const removed = bunSaid.take<boolean>(`session ${name}: removed ${i}`);
        held(`session ${name}: outcome ${i}`, norm(rust.outcome, b));
        const settled = bunSaid.take<{ ref: string | null } | null>(`session ${name}: the row after ${i}`);
        if (removed) expect(rust.acts).toEqual(settled ? [`begin w ${settled.ref}`, "finish w true"] : ["forget w"]);
        else expect(rust.acts).toEqual([]);
      }
      held(`session ${name}: left`, { left: left(b), refs: refs(b) });
    });

    const gates = [["saved", true], ["remove", true], ["saved", false]] as const;
    for (const [mode, hasTrash] of gates) for (const [name, change] of changes) test(`${mode} round${hasTrash ? "" : " with no Trash"}: ${name}`, async () => {
      const build = (w: World) => {
        published(w);
        w.sql(`INSERT INTO worktrees VALUES ('w', 'p', '${top(w)}', 'branch', 'ready', NULL, '${old}', 'work')`);
        change(w);
        // The session that is over; one world has dropped the table of children.
        if (name !== "no children table") w.sql(`INSERT INTO subagents VALUES ('${top(w)}', 'stopped', '${old}', 'done')`);
      };
      const b = world(build);
      const standIn = { tasks: name === "no registry" ? {} : tasksOf(`${mode} round, trash ${hasTrash}: ${name}`, b, ["w"]) };
      const rust = await driver.call("reapRound", {
        now: NOW, activeChats: ["live"], db: b.dbPath, roots: [b.root], openLater: [], env: {}, switchDir: b.base, standIn,
        gate: { road: "session-end", mode, reportDir: reportsOf(b), trash: hasTrash ? trashOf(b) : null },
      });
      held(`${mode} round, trash ${hasTrash}: ${name}`, { answer: norm(rust, b), written: written(b), left: left(b), refs: refs(b) });
    });
  });


  describe("the collector", () => {
    type Case = { name: string; marked?: string; change?: (w: World) => void; host?: (w: World) => Json; own?: Json; ask?: Json; sql?: string; saved?: boolean; remote?: boolean };
    const task = (status: string, more = "") => `INSERT INTO topics VALUES ('chat-one-two', 'w', NULL, 0, 'k'); INSERT INTO tasks (id, status, archived, assigned_topic_id, delivery_branch) VALUES ('t', '${status}', 0, 'chat-one-two', NULL); ${more}`;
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
    // A branch squashed on main, then main moved on: only its pull request says it landed.
    const branch = (w: World, name: string, file: string) => { sh(w.repo, "checkout", "-q", "-b", name); commit(w.repo, file); sh(w.repo, "checkout", "-q", "main"); };
    const squash = (w: World, name: string, file: string) => {
      sh(w.repo, "merge", "-q", "--squash", name);
      sh(w.repo, "commit", "-qm", `land ${name}`);
      sh(w.repo, "tag", `land-${name.replace("/", "-")}`);
      put(join(w.repo, file), "main moved on");
      sh(w.repo, "commit", "-qam", `after ${name}`);
    };
    const landed = (w: World, name: string, file: string) => { branch(w, name, file); squash(w, name, file); };
    const pull = (w: World, name: string, number = 7): MergedPull => ({
      number, state: "MERGED", mergeCommit: sh(w.repo, "rev-parse", `land-${name.replace("/", "-")}`), headRefOid: sh(w.repo, "rev-parse", name), armed: false, dequeued: false, intoDefault: true,
    });
    const left1 = (w: World) => landed(w, "topics/left", "b.txt");
    const named = (status: string) => `INSERT INTO tasks (id, status, archived, delivery_branch) VALUES ('n', '${status}', 0, 'topics/left')`;
    const known = (w: World): Json => ({ mergedPulls: { "topics/left": [pull(w, "topics/left")] } });
    const late = (w: World) => { left1(w); sh(w.repo, "checkout", "-q", "topics/left"); commit(w.repo, "late.txt"); sh(w.repo, "checkout", "-q", "main"); };
    const leftovers: Case[] = [
      { name: "leftover branch, squashed", change: left1, host: known },
      { name: "leftover branch, listed twice", change: left1, host: (w) => ({ ...known(w), settings: { ...settings, listOnly: true } }), ask: { times: 2 } },
      { name: "leftover branch in the opened preview", change: left1, host: known, ask: { ask: "plan", weigh: true } },
      { name: "leftover branch with a later commit, its card closed", change: late, sql: named("done"), host: known, ask: { times: 2 } },
      { name: "leftover branch of an open card", change: left1, sql: named("review"), host: known },
      { name: "leftover branch checked out", change: (w) => { left1(w); sh(w.repo, "worktree", "add", "-q", join(w.base, "elsewhere"), "topics/left"); }, host: known },
      { name: "leftover branch with no pull request", change: left1 },
      { name: "leftover branch, GitHub mute", change: left1, host: () => ({ githubMute: "rate limit" }) },
      { name: "leftover branch, merge taken back", change: (w) => { left1(w); sh(w.repo, "rm", "-q", "b.txt"); sh(w.repo, "commit", "-qm", "revert"); }, sql: named("done"), host: known },
      { name: "leftover branch, cards unreadable", change: (w) => { left1(w); w.sql("DROP TABLE tasks"); }, host: known },
      // One more than a pass judges: the second pass starts after the last.
      { name: "more leftover branches than one pass judges", change: (w) => { late(w); for (let i = 100; i < 201; i++) sh(w.repo, "branch", `topics/n${i}`, "topics/left"); }, host: (w) => ({ mergedPulls: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`topics/n${100 + i}`, [pull(w, "topics/left")]])) }), ask: { times: 2 } },
      { name: "closed card on a squashed branch", sql: task("done"), change: (w) => { commit(w.wt, "b.txt"); squash(w, "work", "b.txt"); }, host: (w) => ({ mergedPulls: { work: [pull(w, "work")] } }) },
      { name: "closed card, a commit after the squash", sql: task("done"), change: (w) => { commit(w.wt, "b.txt"); squash(w, "work", "b.txt"); commit(w.wt, "late.txt"); }, host: (w) => ({ mergedPulls: { work: [pull(w, "work")] } }) },
    ];
    const saved = { ...settings, savedOnly: true };
    const cleanups: Case[] = [
      { name: "no Trash", sql: task("done"), host: () => ({ trash: null }) },
      { name: "a Trash that refuses", sql: task("done"), host: () => ({ trashRefuses: "disk" }) },
      { name: "a report of what went", sql: task("done"), host: (w) => ({ reportDir: reportsOf(w) }) },
      { name: "the first round tells", sql: task("done"), host: (w) => ({ reportDir: reportsOf(w), settings: { ...saved, listOnly: true, firstRound: true, held: "primo giro" } }) },
      { name: "a later listing round tells nothing", sql: task("done"), host: (w) => ({ reportDir: reportsOf(w), settings: { ...saved, listOnly: true, held: "primo giro" } }) },
      { name: "a ghost and an expired quarantine", marked: "app/ghost", change: (w) => { put(join(w.root, "app/ghost/x")); put(join(w.root, ".quarantine/2020-01-01/app/old/x.txt")); } },
    ];
    // Every case again with the default rule, on a repository with a remote.
    const inSaved: Case[] = [...cases, ...leftovers, ...cleanups].map((c) => ({ ...c, name: `saved: ${c.name}`, saved: true }))
      .concat([
        { name: "saved: local commits stay", saved: true, sql: task("done"), change: (w: World) => commit(w.wt, "b.txt"), host: (w: World) => ({ reportDir: reportsOf(w) }) },
        { name: "saved: no remote", saved: true, remote: false, sql: task("done") },
        { name: "saved: the branch is kept and the folder goes", saved: true, sql: task("done"), host: (w: World) => ({ reportDir: reportsOf(w) }) },
      ]);
    const all = [...cases, ...leftovers, ...cleanups, ...inSaved];
    const previews: Case[] = all.filter((c) => !c.ask).map((c) => ({ ...c, name: `preview: ${c.name}`, ask: { ask: "plan" } }));
    for (const c of [...all, ...previews]) test(c.name, async () => {
      const build = (w: World) => { if (c.saved && c.remote !== false) published(w); if (c.sql) w.sql(c.sql); c.change?.(w); };
      const b = world(build);
      const host = (w: World): Json => {
        const made: Json = { settings, roots: { root: w.root, extraRoots: [] }, projects: [{ id: "p", slug: "app", path: w.repo }], rows: [row(w)], trash: trashOf(w), ...c.host?.(w) };
        return c.saved ? { ...made, settings: { ...(made.settings as Json), savedOnly: true } } : made;
      };
      // The root and one folder of it are marked as Topics's own, by the driver: the ledger case holds its marks to Bun's.
      if (c.marked) {
        await driver.call("writeRootSentinel", { root: b.root, now: NOW });
        await driver.call("markFolderOwned", { root: b.root, path: join(b.root, c.marked), worktreeId: "w" });
      }
      // Reasons are a map in Bun and an ordered list in Rust.
      const reasons = (v: unknown) => (Array.isArray(v) ? v.map((s: Json | null) => s && Array.isArray(s.keptReasons) ? { ...s, keptReasons: Object.fromEntries(s.keptReasons as [string, number][]) } : s) : v);
      // Each side has its own words before the error of the database.
      const said = (value: unknown, w: World) => JSON.parse(JSON.stringify(norm(value, w)).replaceAll(/:+( \w+:)? no such table/g, " no such table"));
      // The ref that keeps the tip of a deleted branch is dated by its side.
      const kept = (w: World) => refs(w).replaceAll(/\d{4}-\d\d-\d\dT\d{6}Z/g, "<stamp>");
      const idleDays = bunSaid.take<number | null>(`idle days: ${c.name}`);
      const rust = await driver.call<{ answer: unknown; acts: string[] }>("runGc", {
        ...c.ask, db: b.dbPath, host: { ...host(b), idleDays: idleDays === null ? {} : { t: idleDays } }, standIn: { tasks: tasksOf(`collector: ${c.name}`, b, ["w", "w2"]), ...(c.own ? { ownIgnored: c.own } : {}) },
      });
      held(`collector: ${c.name}`, { done: said({ answer: reasons(rust.answer), acts: rust.acts }, b), written: written(b), left: left(b), refs: kept(b) });
    });
  });
});
