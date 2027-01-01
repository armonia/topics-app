/**
 * The Rust routes of slice S7 against the answers recorded from the Bun routers
 * (`parity.cases.json`), on files, a database and a fake switchboard made here,
 * with data the recorded contract does not have (voices with something to say,
 * rules, log lines, proxy rows). The answers do not move with the clock.
 *
 *   cargo build --release --manifest-path native/server-machine/Cargo.toml
 *   cargo build --release --manifest-path native/server-db/Cargo.toml
 *   bun test ./native/server-machine/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Database } from "bun:sqlite";
import { recordedCases } from "../recorded";

const DRIVER = process.env.TOPICS_MACHINE_DRIVER ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");
const MIGRATOR = join(import.meta.dir, "../server-db/target/release", process.platform === "win32" ? "driver_db.exe" : "driver_db");
const HOUR = 3_600_000;

const root = mkdtempSync(join(tmpdir(), "machine-parity-"));
const home = join(root, "home");
const channels = join(root, "channels");
const history = join(root, "history");
process.env.TZ = "Europe/Rome";
const NOW = Date.now();
/** The wall clock `k` days back: the proxy rows hang from it, so the day and hour of each one never move. */
const daysAgo = (k: number, hour = 0, ms = 0) => {
  const d = new Date(NOW);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - k, hour, 0, 0, ms).getTime();
};
const cases = recordedCases(import.meta.path, { root });
const was = cases.take;
const iso = (ago: number) => new Date(NOW - ago).toISOString();

let dbPath: string;
let env: Record<string, string>;
let switchboard: ReturnType<typeof Bun.serve>;
let driver: ReturnType<typeof startDriver>;

function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-machine/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  return {
    ask: (message: unknown) => new Promise<{ status: number; contentType: string; body: string } | null>((done) => {
      waiting.push((line) => done(JSON.parse(line)));
      child.stdin!.write(`${JSON.stringify(message)}\n`);
    }),
    stop: () => void child.stdin!.end(),
  };
}

/** Proxy rows spread over the windows, with what makes a sum or an order go wrong: odd names, ties, junk. */
function proxyRows(): unknown[] {
  const models = ["claude-opus-5-5", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-opus-5-9", "claude-haiku-4.5", "us.anthropic.claude-sonnet-4-5-v1:0", "gpt-4o-mini", "o3-mini", "kimi-k2", "claude-fable-5-1[1m]"];
  const accounts = ["a@example.com", "B@example.com", "_x", "é", "e", ""];
  const repos = ["/w/alpha", "/w/Beta/", "C:\\w\\gamma", "", "/w/_under", "/w/a-b"];
  const rows: unknown[] = [null, 7, { model: "no-ts" }, { ts: "1" }];
  for (let i = 0; i < 400; i++) {
    rows.push({
      ts: i < 10 ? daysAgo(0, 0, i) : daysAgo(Math.floor(i / 10), 3 + (i % 18)), model: models[i % models.length], account: accounts[i % accounts.length],
      repo: repos[i % repos.length], branch: i % 3 ? `topics/b"${i % 4}` : "", inputTokens: (i * 1237) % 200_000,
      outputTokens: (i * 331) % 9000, cacheReadTokens: i % 2 ? (i * 7919) % 300_000 : 0, cacheCreationTokens: i % 5 ? 0 : 1200,
    });
  }
  rows.push({ ts: daysAgo(0), inputTokens: -4, outputTokens: "9" });
  return rows;
}

beforeAll(async () => {
  for (const dir of [home, channels, history]) mkdirSync(dir, { recursive: true });
  const rows = proxyRows();
  switchboard = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json(rows) });
  env = {
    HOME: home, TZ: "Europe/Rome", TOPICS_SWITCHBOARD_URL: `http://127.0.0.1:${switchboard.port}/`,
    JARVIS_CHANNELS_HOME: channels, JARVIS_CHANNELS_DB: join(channels, "channels.sqlite"), TOPICS_USAGE_HISTORY_DIR: history,
  };

  dbPath = join(root, "topics.db");
  migrate(dbPath);
  const db = new Database(dbPath);
  db.query("UPDATE app_settings SET mailboxes_json = ?, topics_check_json = ? WHERE id = 1").run(
    JSON.stringify([
      { name: " work ", rulesEnabled: true, adapter: { argv: ["/bin/true"], canDraft: true }, classifier: { argv: [" "] } },
      { name: "off", rulesEnabled: false }, { name: "work", rulesEnabled: true },
      { name: "second", rulesEnabled: true, classifier: { argv: ["x"] } },
    ]),
    JSON.stringify({ checks: [{ name: "disk", command: "true" }, { name: "" }], thresholds: { totalMoves: 2, seatsRedHours: 0.1 } }),
  );
  const rule = db.query("INSERT INTO mail_rules (id, mailbox, position, name, condition, actions, stop, enabled, created_at) VALUES (?,?,?,?,?,?,?,?,?)");
  rule.run("r2", "work", 2, "Second", `{"subjectContains":"b"}`, `[{"kind":"alert"}]`, 1, 0, iso(0));
  rule.run("r1", "work", 1, "First è", `{"from":"@example.com"}`, `[{"kind":"card","projectId":"p"}]`, 0, 1, iso(0));
  const action = db.query("INSERT INTO mail_rule_actions (rule_id, rule_name, mailbox, message_row_id, sender, provider_id, action_index, kind, param, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 5; i++) action.run("r1", "First", "work", i, "s@example.com", `m${i}`, 0, "alert", i % 2 ? "p" : null, iso(i));

  const move = (id: string, ago: number, silent: boolean, cured = false) => ({ id, at: NOW - ago, to: "n", silent, cured });
  const sample = (ago: number, extra: object) => ({
    at: NOW - ago, todo: 3, stuck: [], moves: [],
    machines: [
      { id: "n1", name: "one", online: true, slots: ago > HOUR ? 4 : 0, cards: 1, heartbeatAt: NOW },
      { id: "n2", name: "two", online: false, slots: null, cards: 2, heartbeatAt: 0 },
    ],
    ...extra,
  });
  const put = db.query("INSERT INTO topics_check_samples (at, sample_json) VALUES (?, ?)");
  for (const s of [
    sample(2 * HOUR, {}),
    sample(20 * 60_000, {}),
    sample(60_000, {
      stuck: [{ id: "a", status: "todo", hours: 1.25, cause: "memory" }, { id: "b", status: "todo", hours: 2.5, cause: "plan" }, { id: "c", status: "todo", hours: 3, cause: "plan" }],
      moves: [move("x", 1000, true), move("x", 2000, true), move("x", 3000, false), move("x", 4000, false), move("y", 5000, false, true)],
      checks: [{ name: "disk", ok: false, reason: null }, { name: "net", ok: true, reason: null }],
      cures: [{ key: "k1", outcome: "cured", note: "a note" }, { key: "k2", outcome: "capped" }, { key: "k3", outcome: "investigated", note: "a note" }],
    }),
  ]) put.run(s.at, JSON.stringify(s));
  db.query("INSERT INTO topics_check_daily (day, verdict_json) VALUES (?, ?)").run("2000-01-01", JSON.stringify({ day: "2000-01-01", at: 1, color: "red", reason: null, line: "x", cardId: null, cardNote: "capped" }));
  db.query("INSERT INTO topics_check_paused_pins (kind, ref_id, machine_id, paused_at) VALUES (?,?,?,?)").run("board", "b1", "gone", iso(3.6 * HOUR));
  db.query("INSERT INTO topics_check_paused_pins (kind, ref_id, machine_id, paused_at) VALUES (?,?,?,?)").run("board", "b2", "gone2", iso(1000));

  writeFileSync(join(channels, "engine.json"), JSON.stringify({ agents: { main: { workspace: "/w" }, side: { workspace: "/s", account: "acct" }, ghost: { account: "other" } } }));
  writeFileSync(join(channels, "jobs.json"), JSON.stringify([{ id: "j1", run: { kind: "agent", agent: "side" } }, { id: "j2", run: { kind: "shell" } }]));
  const turns = new Database(join(channels, "channels.sqlite"));
  turns.run("CREATE TABLE turns (id INTEGER PRIMARY KEY, chat TEXT, thread TEXT, channel TEXT, meta TEXT)");
  for (const [chat, thread, channel, title] of [["c1", null, "discord", "Old"], ["c1", null, "discord", "Room"], ["c1", "7", "discord", "Thread"], ["g@g.us", "", "whatsapp", "Group"]]) {
    turns.query("INSERT INTO turns (chat, thread, channel, meta) VALUES (?,?,?,?)").run(chat, thread, channel, JSON.stringify({ chat_title: title }));
  }
  turns.run("CREATE TABLE threads (chat TEXT, thread TEXT, title TEXT, link TEXT, card TEXT)");
  turns.run("INSERT INTO threads VALUES ('c1', '7', 'Ignored', 'l', NULL), ('c1', '8', '#Fresh', 'l', NULL)");
  turns.close();
  writeFileSync(join(channels, "engine.log"), [
    "2026-01-02 03:04:05 discord:c1: turn failed", "2026-01-02 03:04:06 acct:whatsapp:g@g.us: boom", "2026-01-02 03:04:07 discord:acct:c1:7 again",
    "2026-01-02 03:04:08 cli:main direct", "2026-01-02 03:04:09 cron:j1: job", "2026-01-02 03:04:10 nothing here", "2026-01-02 03:04:11 discord:acct:c1:8 opened", "no date at all", "   ",
  ].join("\n"));
  writeFileSync(join(channels, "process.log"), Array.from({ length: 260 }, (_, i) => `${i % 2 ? "acct" : "default"}: line ${i}${i % 9 ? "" : " ERROR"}`).join("\n"));

  writeFileSync(join(history, "history.jsonl"), [
    { t: 1000, s: { "claude|a|5h": 10, "claude|a|7d": 30, "codex|b|7d": 5 } }, { t: 900, s: { "claude|a|5h": 50 } },
    { t: 1300, s: { "claude|a|5h": 12, "claude|a|7d": 31, "bad": 1, "x|y|1d": 2 }, r: { "claude|a|7d": 99999 } },
    { t: 1600, s: { "claude|a|5h": 2 } }, { t: 1700, s: { "claude|a|5h": 3 }, r: { "claude|a|5h": 4000 } },
  ].map((l) => JSON.stringify(l)).concat("not json", "").join("\n"));

  db.close();
  driver = startDriver();
});

afterAll(() => {
  driver?.stop();
  switchboard?.stop(true);
  rmSync(root, { recursive: true, force: true });
});

const ask = (path: string, query = "") => driver.ask({ env, home, db: dbPath, method: "GET", path, query, body: "" });

/**
 * The clock of the run is not the clock of the recording: a moment is kept as `say` puts it, as long as it
 * is near enough to today to be one of this run's.
 */
function still(body: string, say: (ms: number) => string): string {
  const near = (ms: number) => Math.abs(NOW - ms) < 400 * 24 * HOUR;
  return body
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, (t) => (near(Date.parse(t)) ? say(Date.parse(t)) : t))
    // A bare number of the JSON becomes a string, one inside a text or a CSV cell stays in it.
    .replace(/(?<=[:,[])\d{13}(?=[,}\]])/g, (n) => (near(Number(n)) ? `"${say(Number(n))}"` : n))
    .replace(/(?<![\d.])\d{13}(?![\d.])/g, (n) => (near(Number(n)) ? say(Number(n)) : n));
}
/** A moment the test seeded as so long before now. */
const fromNow = (ms: number) => `{now${ms - NOW}}`;
/** A moment of the usage reading: its days from today and its wall clock, both the same on any day. */
const onTheWall = (ms: number) => {
  const d = new Date(ms), today = new Date(NOW);
  const days = (Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / (24 * HOUR);
  return `{day${days} ${d.toTimeString().slice(0, 8)}.${d.getMilliseconds()}}`;
};
/**
 * The usage reading without what only says what time it is: the instant of the answer, and the hours of today
 * gone by after the first one (every row of today is in the first, so the others are empty).
 */
function withoutInstant(body: string): string {
  const b = JSON.parse(body) as { at?: number; sinceMs: number; unit?: string; buckets?: number[]; series: Array<{ tokens: number[]; listUsd: number[] }> };
  if (!b || b.at === undefined || !b.buckets) return body;
  if (b.unit === "hour") {
    const hours = Math.min(24, Math.floor((b.at - b.sinceMs) / HOUR) + 1);
    const rest = b.series.flatMap((s) => [...s.tokens.slice(1), ...s.listUsd.slice(1)]);
    if (b.buckets.length !== hours || b.series.some((s) => s.tokens.length !== hours) || rest.some((v) => v !== 0)) throw new Error(`hours of today: ${body}`);
    b.buckets.length = 1;
    for (const s of b.series) s.tokens.length = s.listUsd.length = 1;
  }
  delete b.at;
  return JSON.stringify(b);
}
/** An answer as it is recorded and compared. */
const settled = (path: string, text: string) => {
  const say = path.startsWith("/api/hub-usage") ? onTheWall : fromNow;
  return still(path.endsWith(".csv") ? text : withoutInstant(text), say);
};

/** The tables the Rust server makes. */
function migrate(db: string): void {
  if (!existsSync(MIGRATOR)) throw new Error(`no migrator at ${MIGRATOR}: cargo build --release --manifest-path native/server-db/Cargo.toml`);
  const run = spawnSync(MIGRATOR, [], { input: `${JSON.stringify({ op: "migrate", db, dir: null })}\n`, encoding: "utf8" });
  if (run.status !== 0 || !run.stdout.includes("ok")) throw new Error(`migrate failed: ${run.stdout}${run.stderr}`);
}

const CASES: Array<[string, string?]> = [
  ["/api/topics-check"],
  ["/api/mail-rules"],
  ["/api/mail-rules/"],
  ["/api/mail-rules/actions"],
  ["/api/mail-rules/actions", "limit=2"],
  ["/api/mail-rules/actions", "limit=-3"],
  ["/api/mail-rules/actions", "limit=abc"],
  ["/api/system/engine-log"],
  ["/api/system/engine-log", "agent=side"],
  ["/api/system/engine-log", "level=error"],
  ["/api/system/engine-log", "level=nope&agent=main"],
  ["/api/quota-readings"],
  ["/api/hub-usage"],
  ["/api/hub-usage", "days=1"],
  ["/api/hub-usage", "days=30"],
  ["/api/hub-usage", "days=30&model=claude-opus-5-5"],
  ["/api/hub-usage", "days=7&repo=-"],
  ["/api/hub-usage", "days=7&account=%C3%A9&model="],
  ["/api/hub-usage.csv", "days=30"],
  ["/api/hub-usage.csv", "days=1&repo=Beta"],
];

describe("slice S7, Rust against the recorded answers of the Bun routers", () => {
  for (const [path, query = ""] of CASES) {
    test(`${path}${query && `?${query}`}`, async () => {
      const bun = was(`${path}?${query}`);
      const rust = (await ask(path, query))!;
      expect(rust.status).toBe(bun.status);
      expect(rust.contentType.split(";")[0]).toBe(bun.type);
      if (path.endsWith(".csv")) {
        expect(settled(path, rust.body)).toBe(bun.body);
        expect(rust.body.split("\n").length).toBeGreaterThan(1);
        return;
      }
      const got = settled(path, rust.body);
      expect(JSON.parse(got)).toEqual(JSON.parse(bun.body));
      // The order of the keys too.
      expect(got).toBe(bun.body);
    });
  }

  test("the other methods and paths stay in Bun", async () => {
    for (const [method, path] of [["POST", "/api/mail-rules"], ["PATCH", "/api/mail-rules/r1"], ["GET", "/api/mail-rules/r1"], ["POST", "/api/system/engine-log"], ["GET", "/api/heavy-slot/acquire"], ["GET", "/api/system/power"], ["GET", "/api/system/agents-health"], ["GET", "/api/hub-live"], ["POST", "/api/hub/attesa"], ["GET", "/api/scripts"], ["POST", "/api/scripts/run"]]) {
      expect(await driver.ask({ env, home, db: dbPath, method, path, query: "", body: "" })).toBeNull();
    }
  });
});

/** A seeded run of the queue: leases, waiters, dead pids, lapses, the memory and CPU rules. */
function script(seed: number) {
  let state = seed;
  const pick = (n: number) => (state = (state * 48271) % 2147483647) % n;
  const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
  let now = 1_000_000;
  return Array.from({ length: 300 }, () => {
    now += [10, 500, 5_000, 50_000, 100_000][pick(5)]!;
    const op = ["request", "request", "request", "renew", "release", "status"][pick(6)]!;
    return {
      op, now, id: ids[pick(ids.length)]!, label: `l${pick(3)}`, pid: pick(3) ? 100 + pick(4) : null,
      mem: [null, 0.5, 1.25, 4, 5.9, 9, 40][pick(7)], cpu: [null, 10, 85, 86.5, 99][pick(5)],
      load: [null, 0.5, 1.7, 2, 2.4][pick(5)],
      dead: pick(5) ? [] : [100 + pick(4)],
    };
  });
}

test("the queue of heavy commands answers as the Bun broker does", async () => {
  for (const seed of [1, 7, 4242]) {
    const steps = script(seed);
    const expected = was(`queue ${seed}`);
    const got = await driver.ask({ script: steps });
    expect(JSON.stringify(got)).toBe(JSON.stringify(expected));
  }
});
