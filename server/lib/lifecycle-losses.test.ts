/**
 * THE COUNTER OF LIFECYCLE LOSSES: every count has a positive and a negative case.
 *
 * Runs on the real schema (the embedded migration chain), so a renamed column
 * breaks here and not in the bar that depends on it. Nothing is mocked: the
 * rows are the ones the server writes, and the git cases use a real repository
 * in a scratch folder.
 * @covers LOSSLESS-01
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { EMBEDDED_MIGRATIONS } from "../../scripts/lib/db/migrations-embedded";
import { LAND_CARRY_PREFIX } from "../services/land-carry";
import { USER_ABORT_LOG_TITLE } from "./cancelled-notice";
import { LAST_RECENT_MESSAGES_AT_SQL, lastRecentMessages } from "./ripresa-boot";
import { countLosses, lostUncommitted, snapshotUncommitted } from "./lifecycle-losses";

// Far from the wall clock on purpose: the count reads the clock it is given and never SQLite's own `now`.
const NOW = Date.parse("2020-03-10T12:00:00.000Z");
const iso = (agoMin: number) => new Date(NOW - agoMin * 60_000).toISOString();
const opts = { staleMin: 10, localMachineId: "local" };

let db: Database;
let scratch: string;

beforeEach(() => {
  db = new Database(":memory:");
  for (const m of EMBEDDED_MIGRATIONS) db.run(m.sql);
  db.run("PRAGMA foreign_keys = OFF");
  scratch = mkdtempSync("/tmp/ll-");
});
afterEach(() => {
  db.close();
  rmSync(scratch, { recursive: true, force: true });
});

function topic(id: string, archived = 0): string {
  const sk = `topic:${id}`;
  db.run("INSERT INTO topics (id, name, slug, session_key, archived, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, id, id, sk, archived, iso(600), iso(600)]);
  return sk;
}

let seq = 0;
function message(sk: string, role: "user" | "assistant", agoMin: number, blocks: unknown[] | null, extra: { partial?: number; parent?: string } = {}): string {
  const id = `m${++seq}`;
  db.run(
    "INSERT INTO messages (id, session_key, role, content, blocks, partial, timestamp, sort_order, parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [id, sk, role, "x", blocks ? JSON.stringify(blocks) : null, extra.partial ?? 0, iso(agoMin), seq, extra.parent ?? null],
  );
  return id;
}

const cutByShutdown = { kind: "error", text: "Turno interrotto: il server si è riavviato.", cause: "server-shutdown" };
const tool = { kind: "tool", toolCall: { id: "t1", name: "bash", args: {}, status: "success" } };

/** A chat whose last turn was cut by a restart `agoMin` minutes ago. */
function cutChat(id: string, agoMin: number, archived = 0): string {
  const sk = topic(id, archived);
  const u = message(sk, "user", agoMin + 5, null);
  message(sk, "assistant", agoMin, [{ kind: "text", text: "sto lavorando" }, tool, cutByShutdown], { parent: u });
  return sk;
}

function task(id: string, fields: Record<string, unknown>): void {
  const row = { project_id: "p", text: id, status: "in_progress", created_at: iso(900), updated_at: iso(60), ...fields, id };
  const cols = Object.keys(row);
  db.run(`INSERT INTO tasks (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`, Object.values(row) as never[]);
}

describe("cutTurns", () => {
  it("counts a turn cut by a restart that nobody resumed", () => {
    const sk = cutChat("cut1", 30);
    expect(countLosses(db, NOW, opts).cutTurns.ids).toEqual([sk]);
  });
  it("does not count a cut younger than the grace the boot still has", () => {
    cutChat("cut2", 1);
    expect(countLosses(db, NOW, opts).cutTurns.count).toBe(0);
  });
  it("does not count a turn the boot resumed (the chat's last row is the new answer)", () => {
    const sk = cutChat("cut3", 30);
    message(sk, "assistant", 20, [{ kind: "text", text: "ecco il risultato" }]);
    expect(countLosses(db, NOW, opts).cutTurns.count).toBe(0);
  });
  it("does not count a cut in an archived chat", () => {
    cutChat("cut4", 30, 1);
    expect(countLosses(db, NOW, opts).cutTurns.count).toBe(0);
  });
  it("counts a person's message the restart left unanswered and the boot did not pick up", () => {
    const sk = topic("un1");
    message(sk, "user", 30, null);
    expect(countLosses(db, NOW, opts).cutTurns.ids).toEqual([sk]);
  });
  it("does not count a person's message sent seconds ago, nor one the person stopped, nor one in a card's chat", () => {
    const fresh = topic("un2");
    message(fresh, "user", 0.5, null);
    const stopped = topic("un3");
    message(stopped, "user", 30, null);
    db.run("INSERT INTO activity_log (id, session_key, category, title, timestamp) VALUES ('a1', ?, 'stream', ?, ?)", [stopped, USER_ABORT_LOG_TITLE, iso(29)]);
    const carded = topic("un4");
    message(carded, "user", 30, null);
    task("c-un4", { status: "in_progress", assigned_topic_id: "un4", dispatch_state: "working", in_progress_at: iso(40) });
    expect(countLosses(db, NOW, { staleMin: 0, localMachineId: null }).cutTurns.ids).toEqual([]);
  });
  it("does not count a person's message older than the resume window", () => {
    const sk = topic("un5");
    message(sk, "user", 25 * 60 + 30, null);
    expect(countLosses(db, NOW, opts).cutTurns.count).toBe(0);
  });
  it("does not count a turn the person stopped (no verdict of ours on it)", () => {
    const sk = topic("cut5");
    const u = message(sk, "user", 35, null);
    message(sk, "assistant", 30, [{ kind: "text", text: "parziale" }, tool], { parent: u });
    expect(countLosses(db, NOW, opts).cutTurns.count).toBe(0);
  });
});

describe("the recent-rows window", () => {
  it("is cut on the clock it is given: same rows as SQLite's own clock when that is the wall clock, none outside 25 hours", () => {
    const sk = topic("win1");
    const wall = Date.now();
    const at = (agoMin: number) => new Date(wall - agoMin * 60_000).toISOString();
    db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES ('w-in', ?, 'user', 'x', ?, 1)", [sk, at(24 * 60)]);
    const old = topic("win2");
    db.run("INSERT INTO messages (id, session_key, role, content, timestamp, sort_order) VALUES ('w-out', ?, 'user', 'x', ?, 2)", [old, at(26 * 60)]);
    const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);
    expect(ids(lastRecentMessages(db, wall))).toEqual(["w-in"]);
    // The same rows SQLite's own clock gives (the cut the sweep used before it took a clock).
    const onSqliteClock = LAST_RECENT_MESSAGES_AT_SQL.replace("?", "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-25 hours')");
    expect(ids(db.query(onSqliteClock).all() as Array<{ id: string }>)).toEqual(["w-in"]);
    // Seen from two days later, the same rows are out of the window: the cut follows the given clock.
    expect(lastRecentMessages(db, wall + 48 * 3_600_000)).toEqual([]);
  });
});

describe("stuckCards", () => {
  it("counts a card left in `starting` with no run open", () => {
    task("c-start", { dispatch_state: "starting", node_run_open: 0, in_progress_at: iso(30) });
    expect(countLosses(db, NOW, opts).stuckCards.ids).toEqual(["c-start"]);
  });
  it("does not count a `starting` card that has its run, or one still inside the grace", () => {
    task("c-run", { dispatch_state: "starting", node_run_open: 1, in_progress_at: iso(30) });
    task("c-new", { dispatch_state: "starting", node_run_open: 0, in_progress_at: iso(1) });
    expect(countLosses(db, NOW, opts).stuckCards.count).toBe(0);
  });
  it("counts a card pinned to this machine, with a chip and no turn", () => {
    task("c-local", { dispatch_state: "queued", machine_id: "local", in_progress_at: iso(40) });
    expect(countLosses(db, NOW, opts).stuckCards.ids).toEqual(["c-local"]);
  });
  it("does not count a pinned card whose chat has a turn open, nor a card of another machine", () => {
    const sk = topic("live");
    message(sk, "assistant", 40, [{ kind: "text", text: "in corso" }], { partial: 1 });
    task("c-live", { dispatch_state: "working", machine_id: "local", assigned_topic_id: "live", in_progress_at: iso(40) });
    task("c-node", { dispatch_state: "queued", machine_id: "node-1", in_progress_at: iso(40) });
    expect(countLosses(db, NOW, opts).stuckCards.count).toBe(0);
  });
  it("counts a done or review card still wearing the `working` chip", () => {
    task("c-done", { status: "done", dispatch_state: "working", updated_at: iso(120) });
    task("c-rev", { status: "review", dispatch_state: "working", updated_at: iso(120) });
    expect(countLosses(db, NOW, opts).stuckCards.ids.sort()).toEqual(["c-done", "c-rev"]);
  });
  it("does not count a done card with no chip", () => {
    task("c-ok", { status: "done", dispatch_state: null, updated_at: iso(120) });
    expect(countLosses(db, NOW, opts).stuckCards.count).toBe(0);
  });
});

describe("outbox", () => {
  const sqlNow = (agoMin: number) => new Date(NOW - agoMin * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const delivery = (key: string, state: string, agoMin: number) =>
    db.run("INSERT INTO deliveries (key, kind, state, created_at, updated_at) VALUES (?, 'job', ?, ?, ?)", [key, state, iso(agoMin), iso(agoMin)]);
  it("counts a queued delivery and a send the restart cut (`unknown`: nobody retries it)", () => {
    db.run("INSERT INTO pending_deliveries (task_id, pathname, body_json, created_at) VALUES ('t1', '/p', '{}', ?)", [sqlNow(60)]);
    delivery("job-1", "unknown", 60);
    expect(countLosses(db, NOW, opts).outbox.ids.sort()).toEqual(["delivery:job-1", "pending:t1"]);
  });
  it("does not count a mail waiting for the person's yes (`pending`), nor a send in flight (`delivering`)", () => {
    delivery("mail:waiting-1", "pending", 600);
    delivery("job-live", "delivering", 60);
    expect(countLosses(db, NOW, opts).outbox.count).toBe(0);
  });
  it("does not count a young row, nor a delivery that went out or was refused with a reason", () => {
    db.run("INSERT INTO pending_deliveries (task_id, pathname, body_json, created_at) VALUES ('t2', '/p', '{}', ?)", [sqlNow(1)]);
    delivery("job-young", "unknown", 1);
    for (const state of ["delivered", "delivery_failed", "not_delivered", "empty"]) delivery(`job-${state}`, state, 60);
    expect(countLosses(db, NOW, opts).outbox.count).toBe(0);
  });
});

describe("idleSeats", () => {
  function machine(id: string, slots: number | null, beatAgoMin: number, baseUrl: string | null = null): void {
    db.run(
      "INSERT INTO machines (id, name, hostname, arch, platform, daemon_version, status, slots, last_heartbeat_at, last_seen_at, created_at, updated_at, base_url) VALUES (?, ?, ?, '', '', '1', 'online', ?, ?, ?, ?, ?, ?)",
      [id, id, id, slots, iso(beatAgoMin), iso(beatAgoMin), iso(900), iso(900), baseUrl],
    );
  }
  it("counts a live machine with zero seats", () => {
    machine("pc", 0, 0.5);
    expect(countLosses(db, NOW, opts).idleSeats.ids).toEqual(["pc"]);
  });
  it("counts a live machine behind an open wake breaker, not behind an expired one", () => {
    machine("pc", 4, 0.5);
    machine("pc2", 4, 0.5);
    const file = join(scratch, "breakers.json");
    writeFileSync(file, JSON.stringify({ wake: { pc: { fails: 2, openUntil: NOW + 600_000 }, pc2: { fails: 2, openUntil: NOW - 1 } }, hang: {} }));
    expect(countLosses(db, NOW, { ...opts, breakersFile: file }).idleSeats.ids).toEqual(["pc"]);
  });
  // Case 3 of 28/11: the wake breaker read a PC as off while its beat was arriving.
  // The dispatcher's breaker yields to the node's own beat after the failure; the count must agree.
  it("a wake window closed by the node's own beat after the failure is not an idle seat; one before it is", () => {
    machine("pc", 4, 0.5, "http://pc.local:3334");
    machine("pc-stale", 4, 0.5, "http://pc2.local:3334");
    const file = join(scratch, "breakers.json");
    writeFileSync(file, JSON.stringify({
      wake: {
        pc: { fails: 2, openUntil: NOW + 600_000, lastFailureAt: NOW - 120_000 },
        "pc-stale": { fails: 2, openUntil: NOW + 600_000, lastFailureAt: NOW - 10_000 },
      },
      hang: {},
    }));
    expect(countLosses(db, NOW, { ...opts, breakersFile: file }).idleSeats.ids).toEqual(["pc-stale"]);
  });
  it("the cloud row's beat proves nothing, and the hang window does not yield to a beat", () => {
    machine("cloud", 4, 0.5, "claude-cloud://default");
    machine("hung", 4, 0.5, "http://pc.local:3334");
    const file = join(scratch, "breakers.json");
    writeFileSync(file, JSON.stringify({
      wake: { cloud: { fails: 2, openUntil: NOW + 600_000, lastFailureAt: NOW - 120_000 } },
      hang: { hung: { fails: 2, openUntil: NOW + 600_000, lastFailureAt: NOW - 120_000 } },
    }));
    expect(countLosses(db, NOW, { ...opts, breakersFile: file }).idleSeats.ids.sort()).toEqual(["cloud", "hung"]);
  });
  it("does not count a machine with seats and no breaker, nor a machine that is really silent", () => {
    machine("ok", 4, 0.5);
    machine("gone", 0, 30);
    expect(countLosses(db, NOW, opts).idleSeats.count).toBe(0);
  });
});

it("total is the sum of the four counts, and a clean database is zero", () => {
  expect(countLosses(db, NOW, opts).total).toBe(0);
  cutChat("sum1", 30);
  task("sum-c", { status: "done", dispatch_state: "working", updated_at: iso(120) });
  const losses = countLosses(db, NOW, opts);
  expect(losses.total).toBe(2);
  expect(losses.total).toBe(losses.cutTurns.count + losses.stuckCards.count + losses.outbox.count + losses.idleSeats.count);
});

// ── the land's question: is every uncommitted file still somewhere? ──

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function repo(): string {
  const dir = join(scratch, "repo");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "kept.txt"), "base\n");
  writeFileSync(join(dir, "ignored.log"), "noise\n");
  writeFileSync(join(dir, ".gitignore"), "*.log\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

describe("snapshotUncommitted / lostUncommitted", () => {
  it("sees modified, staged and untracked files, and not ignored ones", () => {
    const dir = repo();
    writeFileSync(join(dir, "kept.txt"), "edited\n");
    writeFileSync(join(dir, "staged.txt"), "staged\n");
    git(dir, "add", "staged.txt");
    writeFileSync(join(dir, "new.txt"), "new\n");
    writeFileSync(join(dir, "ignored.log"), "more noise\n");
    expect([...snapshotUncommitted(dir).keys()].sort()).toEqual(["kept.txt", "new.txt", "staged.txt"]);
  });

  it("loses nothing while the files are where they were", () => {
    const dir = repo();
    writeFileSync(join(dir, "new.txt"), "new\n");
    expect(lostUncommitted(snapshotUncommitted(dir), dir)).toEqual([]);
  });

  it("loses a file that was thrown away, and only that one", () => {
    const dir = repo();
    writeFileSync(join(dir, "new.txt"), "new\n");
    writeFileSync(join(dir, "other.txt"), "other\n");
    const before = snapshotUncommitted(dir);
    rmSync(join(dir, "new.txt"));
    expect(lostUncommitted(before, dir)).toEqual(["new.txt"]);
  });

  it("does not lose a file that moved into a commit", () => {
    const dir = repo();
    writeFileSync(join(dir, "new.txt"), "new\n");
    const before = snapshotUncommitted(dir);
    git(dir, "add", "new.txt");
    git(dir, "commit", "-q", "-m", "saved");
    expect(lostUncommitted(before, dir)).toEqual([]);
  });

  it("does not lose a file whose content is in a land-carry ref, but a stash is no place", () => {
    const dir = repo();
    writeFileSync(join(dir, "carried.txt"), "carried\n");
    writeFileSync(join(dir, "stashed.txt"), "stashed\n");
    const before = snapshotUncommitted(dir);
    // The land's photo: a commit on a temporary index, parked under the carry ref.
    const index = join(scratch, "carry-index");
    const env = { ...process.env, GIT_INDEX_FILE: index, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
    const run = (args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", env }).stdout.trim();
    run(["add", "carried.txt"]);
    const tree = run(["write-tree"]);
    const commit = run(["commit-tree", tree, "-p", "HEAD", "-m", "photo"]);
    git(dir, "update-ref", `${LAND_CARRY_PREFIX}t-1`, commit);
    git(dir, "stash", "push", "-q", "-u", "-m", "ll-test-stash", "--", "stashed.txt");
    rmSync(join(dir, "carried.txt"), { force: true });
    expect(lostUncommitted(before, dir)).toEqual(["stashed.txt"]);
  });
});
