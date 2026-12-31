/**
 * The ported routes of the Rust server, on seeded data, held to what Bun answered
 * on the same seed (`parity.cases.json`): status, headers and body, key order and
 * number forms included. The server runs without Bun (`TOPICS_RUST_SOLO=1`), so
 * an answer can only be Rust's.
 *
 *   cargo build --release --manifest-path server-rs/Cargo.toml
 *   bun test ./native/server-usage/parity.test.ts
 *
 * @covers RUSTSRV-01
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startTarget, type Target } from "../../tests/contract/target";
import { headersOf } from "../../tests/contract/normalize";
import { projectIdForPath } from "../../shared/board";
import { recordedCases } from "../recorded";

const BIN = join(import.meta.dir, "../../server-rs/target/release/topics-server-rs");
const cases = recordedCases(import.meta.path);
const DAY = 86_400_000;
const HOUR = 3_600_000;
// Every instant of the seed sits on a UTC midnight, today's or yesterday's: the
// day windows and "the last 24 hours" then hold the same rows at any hour.
const TODAY = Math.floor(Date.now() / DAY) * DAY;
const YESTERDAY = TODAY - DAY;
const at = (ms: number) => new Date(ms).toISOString();
/** A row with only what matters; other mandatory columns get a neutral value. */
function insert(db: Database, table: string, row: Record<string, string | number | null>): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: unknown }>;
  const full = { ...row };
  for (const c of columns) if (c.notnull && c.dflt_value === null && !(c.name in full)) full[c.name] = /INT|REAL/i.test(c.type) ? 0 : "";
  const names = Object.keys(full);
  db.query(`INSERT INTO ${table} (${names.join(",")}) VALUES (${names.map(() => "?").join(",")})`).run(...Object.values(full));
}

function seed(target: Target): void {
  const work = join(target.home, "projects/parity");
  mkdirSync(work, { recursive: true });
  const db = new Database(join(target.dataDir, "topics.db"));
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA foreign_keys = OFF");
  db.transaction(() => {
    insert(db, "people", { id: "p-ada", display_name: "Ada", created_at: 1, updated_at: 1 });
    insert(db, "people", { id: "p-ext", display_name: "Ext", created_at: 1, updated_at: 1 });
    insert(db, "person_identities", { channel: "c", external_id: "x", person_id: "p-ext", created_at: 1 });
    insert(db, "topics", { id: "t1", name: "Native chat", session_key: "topic:aaaa", provider: "topics", project_path: work, created_at: at(YESTERDAY), updated_at: at(TODAY) });
    insert(db, "topics", { id: "t2", name: "No project", session_key: "topic:bbbb", provider: "topics", created_at: at(YESTERDAY), updated_at: at(TODAY) });
    let n = 0;
    const message = (row: Record<string, string | number | null>) => insert(db, "messages", { id: `m${++n}`, sort_order: n, ...row });
    const tag = '<messaggio da="x">  please\n do   it </messaggio>';
    message({ session_key: "topic:aaaa", role: "user", content: tag, author_person_id: "p-ada", timestamp: at(YESTERDAY + 1000) });
    message({ session_key: "topic:aaaa", role: "assistant", content: "a", timestamp: at(YESTERDAY + 2000), cost_cents: 12.5, usage_prompt_tokens: 1000, usage_completion_tokens: 200, cache_read_tokens: 600, cache_creation_tokens: 100 });
    message({ session_key: "topic:aaaa", role: "user", content: `${"long 😀 ".repeat(60)}`, author_person_id: "p-ext", timestamp: at(TODAY + 2000) });
    message({ session_key: "topic:aaaa", role: "assistant", content: "b", timestamp: at(TODAY + 3000), cost_cents: 7, cost_estimated: 1, usage_prompt_tokens: 333, usage_completion_tokens: 33, cache_read_tokens: 3 });
    message({ session_key: "topic:bbbb", role: "assistant", content: "c", timestamp: at(TODAY + 4000), cost_cents: 99, usage_prompt_tokens: 500, usage_completion_tokens: 50 });
    insert(db, "subagents", { id: "s1", parent_session_key: "topic:aaaa", session_key: null, claude_session_id: "33333333-3333-4333-8333-333333333333", cwd: work, runtime: "claude-code", created_at: at(TODAY + 2500) });
    const record = (row: Record<string, string | number | null>) => insert(db, "usage_records", row);
    record({ id: "u1", timestamp: TODAY + 5000, session_key: "external", author_person_id: "p-ext", model: "m", purpose: "side", label: " a label ", input_tokens: 10, output_tokens: 20, total_tokens: 30, cost_usd: 0.125, measured: 1, project_path: work });
    record({ id: "u2", timestamp: TODAY + 6000, session_key: "topic:cccc", model: "m", purpose: "subagent", input_tokens: 100, output_tokens: 5, total_tokens: 105, cache_read_tokens: 40, measured: 1, project_path: join(work, "child") });
    record({ id: "u3", timestamp: TODAY + 6000, session_key: "topic:bbbb", model: "m", purpose: "title", measured: 0 });
    insert(db, "tasks", { id: "k1", project_id: "parity-zzz", text: "done", status: "done", created_at: at(YESTERDAY), completed_at: at(TODAY + 7000), updated_at: at(TODAY + 7000), agent_tokens: 1234, agent_cache_read_tokens: 5678, dispatch_attempts: 1 });
    insert(db, "tasks", { id: "k2", project_id: "parity-zzz", text: "failed", status: "review", archived: 0, created_at: at(YESTERDAY), updated_at: at(TODAY + 8000), dispatch_attempts: 2, dispatch_state: "failed", dispatch_error: "boom" });
    insert(db, "tasks", { id: "k3", project_id: "other", text: "wip", status: "in_progress", created_at: at(YESTERDAY), updated_at: at(TODAY + 8000) });
    insert(db, "approvals", { id: "a1", task_id: "k2", approval_type: "review", status: "pending", created_at: at(YESTERDAY) });
    insert(db, "approvals", { id: "a2", task_id: "k1", approval_type: "completion", status: "approved", created_at: at(YESTERDAY), reviewed_at: at(YESTERDAY + 3 * HOUR) });
    insert(db, "activity_log", { id: "l1", timestamp: at(TODAY + 1000), category: "chat", level: "error", title: "città", session_key: "topic:aaaa", metadata: '{"a":1}' });
    insert(db, "activity_log", { id: "l2", timestamp: at(TODAY + 2000), category: "system", level: "info", title: "second" });
    insert(db, "projects", { id: "parity-zzz", name: "parity", slug: "parity", path: work, created_at: 1, updated_at: 1 });
    insert(db, "card_actions", { at: TODAY + 9000, task_id: "k1", project_id: "parity-zzz", kind: "write" });
  })();
  db.close();

  const usage = { input_tokens: 40, output_tokens: 8, cache_creation_input_tokens: 4, cache_read_input_tokens: 2 };
  const line = JSON.stringify({ type: "assistant", timestamp: at(TODAY + 4500), message: { id: "msg-1", model: "claude-sonnet-4-5", usage } });
  const transcript = join(target.home, ".claude/projects", work.replace(/[^A-Za-z0-9]/g, "-"), "33333333-3333-4333-8333-333333333333.jsonl");
  mkdirSync(dirname(transcript), { recursive: true });
  writeFileSync(transcript, `${line}\n${line}\n`);

  const history = join(target.home, ".topics/usage-history/history.jsonl");
  mkdirSync(dirname(history), { recursive: true });
  writeFileSync(history, [40, 30, 28, 33, 36, 35, 41].map((v, i) => JSON.stringify({ t: (i < 4 ? YESTERDAY - HOUR + i * 1200 * 1000 : TODAY + (i - 4) * 1000) / 1000, s: { "claude|a|7d": v, "codex|a|7d": 1 } })).join("\n"));
}

let rust: Target;
let bun: Target;

beforeAll(async () => {
  const before = process.env.TOPICS_CONTRACT_SERVER_CMD;
  process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(["env", "TOPICS_RUST_SOLO=1", "TOPICS_RUST_GATE=1", "TOPICS_RUST_SLICES=usage", BIN]);
  rust = await startTarget();
  if (cases.recording) {
    process.env.TOPICS_CONTRACT_SERVER_CMD = JSON.stringify(["env", "TOPICS_RUST_GATE=1", "TOPICS_RUST_SLICES=", BIN]);
    bun = await startTarget();
    seed(bun);
  }
  if (before === undefined) delete process.env.TOPICS_CONTRACT_SERVER_CMD;
  else process.env.TOPICS_CONTRACT_SERVER_CMD = before;
  seed(rust);
}, 180_000);

afterAll(async () => {
  await rust?.stop();
  await bun?.stop();
}, 60_000);

const PATHS = [
  "/api/activity/log", "/api/activity/log?level=error", "/api/activity/log?category=system&limit=1", "/api/activity/log?limit=abc",
  "/api/activity/log?sessionKey=topic%3Aaaaa&since=2000-01-01", "/api/activity/log?level=loud&limit=-3",
  "/api/dashboard/kpis",
  "/api/dashboard/timeseries", "/api/dashboard/timeseries?metric=tokens", "/api/dashboard/timeseries?metric=cost&range=1d",
  "/api/dashboard/timeseries?metric=errors&range=30d", "/api/dashboard/timeseries?metric=nope",
  "/api/usage/card-actions", "/api/usage/card-actions?since=1", "/api/usage/card-actions?since={later}",
  "/api/usage/projects", "/api/usage/projects?range=7d", "/api/usage/projects?range=1d", "/api/usage/projects?range=whatever",
  "/api/usage/people", "/api/usage/people?days=1", "/api/usage/people?days=abc", "/api/usage/people/p-ada", "/api/usage/people/p-ext",
  "/api/usage/people/none", "/api/usage/people/nobody", "/api/usage/people/%zz",
  "/api/system/agents",
];

/** What names one run of one server: its folders and its clock. */
function comparable(target: Target, text: string): string {
  // A project id hashes its folder, and every server has a home of its own: each is checked against its own.
  const work = join(target.home, "projects/parity");
  const day = (iso: string) => `day${(Date.parse(iso) - TODAY) / DAY}`;
  return text.split(projectIdForPath(work)).join("<id of work>").split(projectIdForPath(join(work, "child"))).join("<id of child>")
    .split(dirname(target.home)).join("<root>")
    .replace(/"(cachedAt|since|until)":("[^"]*"|\d+)/g, '"$1":"<time>"')
    .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (iso) => `<today${Date.parse(iso) - TODAY}ms>`)
    .replace(/\d{4}-\d\d-\d\d/g, day)
    .replace(/\b1[6-9]\d{11}\b/g, (ms) => `<today${Number(ms) - TODAY}ms>`);
}

async function read(target: Target, path: string, headers: Record<string, string> = {}) {
  const url = target.base + path.replace("{later}", String(TODAY + 60_000));
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
  return { status: res.status, headers: headersOf(res), body: comparable(target, await res.text()) };
}

test("every ported route answers as Bun did, with no Bun at all", async () => {
  // The card register's first read backfills, which was Bun's: it is asked once before.
  await read(rust, "/api/usage/card-actions");
  if (cases.recording) await read(bun, "/api/usage/card-actions");
  const headers = { origin: "tauri://localhost" };
  for (const path of PATHS) {
    const got = await read(rust, path, headers).catch((error) => { throw new Error(`${path}: ${error}`); });
    const answer = cases.recording ? await read(bun, path, headers) : undefined;
    expect({ path, ...got }).toEqual({ path, ...cases.take(path, () => answer!) });
  }
}, 120_000);

test("the seeded figures are not empty", async () => {
  const people = JSON.parse((await read(rust, "/api/usage/people")).body);
  expect(people.people.map((p: { name: string }) => p.name)).toContain("Ada");
  expect(people.people.length).toBeGreaterThan(2);
  expect(people.attributedPoints).toBeGreaterThan(0);
  const projects = JSON.parse((await read(rust, "/api/usage/projects")).body);
  expect(projects.projects.length).toBeGreaterThan(1);
});
