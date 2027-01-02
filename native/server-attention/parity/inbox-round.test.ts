/**
 * What moves in the mail-in area on a scripted world: the receiving round, the
 * rules, the adapter commands and `read_mail`. Rust runs on a database with the
 * migrations; answers, effects and rows are held to what Bun answered in the same
 * world (`inbox-round.cases.json`).
 *
 *   cargo build --release --manifest-path native/server-attention/Cargo.toml
 *   bun test ./native/server-attention/parity/inbox-round.test.ts
 *
 * Nothing reaches a server: the adapters are scripts written here.
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDriver, type Answer } from "./driver";
import { MAIL_SQL } from "./mail-schema";
import { recordedCases } from "../../recorded";

const root = mkdtempSync(join(tmpdir(), "parity-round-"));
let driver: ReturnType<typeof startDriver>;
const script = join(root, "adapter.sh");
const cases = recordedCases(import.meta.path, { root });
// A long answer is kept as its hash.
const held = (value: unknown) => {
  const json = JSON.stringify(value);
  return json.length > 4_000 ? `sha256:${new Bun.CryptoHasher("sha256").update(json.replaceAll(root, "{{root}}")).digest("hex")}` : value;
};

beforeAll(async () => {
  writeFileSync(script, `#!/bin/sh
input=$(cat)
if [ -n "$LOG" ]; then printf '%s|%s|%s|%s\\n' "$input" "$TOPICS_MAILBOX" "$EXTRA" "\${GATEWAY_TOKEN:-none}" >> "$LOG"; fi
case "$MODE" in
  hang) exec sleep 5 ;;
  exit) exit 3 ;;
  *) printf '%s' "$ANSWER" ;;
esac
`);
  chmodSync(script, 0o755);
  driver = startDriver({ PATH: process.env.PATH, TZ: "UTC", GATEWAY_TOKEN: "parity-token" });
});
afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

let databases = 0;
function freshDb(): string {
  const path = join(root, `${++databases}.db`);
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(MAIL_SQL);
  db.close();
  return path;
}
const TABLES = ["mail_messages", "mail_inbox_state", "mail_rules", "mail_rule_owed", "mail_rule_actions", "mail_waits"];
function dump(path: string) {
  const db = new Database(path);
  const rows = Object.fromEntries(TABLES.map((t) => [t, db.query(`SELECT * FROM ${t} ORDER BY 1, 2`).all()]));
  db.close();
  return rows;
}

interface World { mailboxes: string; now: number; queues: Record<string, unknown[]>; steps: Array<Record<string, any>> }

async function compare(key: string, world: World) {
  const bun = cases.take(key);
  const rustPath = freshDb();
  const answer = await driver.ask("inbox.scenario", { ...world, db: rustPath });
  if ("err" in answer) throw new Error(answer.err);
  const rust = answer.ok as { results: unknown[]; log: unknown[] };
  world.steps.forEach((s, i) => expect(rust.results[i], `step ${i} ${JSON.stringify(s).slice(0, 200)}`).toEqual(bun.results[i]));
  expect(rust.log).toEqual(bun.log);
  expect(dump(rustPath)).toEqual(bun.rows);
  return { bun, rows: bun.rows as Record<string, any[]> };
}

const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const MIN = 60_000;
const adapter = { argv: ["/bin/adapter", "-x"], env: { A: "1" }, canDraft: true };
const BOXES = [
  { name: "box", addresses: ["me@example.test"], adapter, trustedAuthserv: "mx", agentsMayWait: true, rulesEnabled: true, classifier: { argv: ["/bin/model"], env: { M: "m" } } },
  { name: "plain", adapter: { argv: ["/bin/adapter"] }, trustedAuthserv: "mx", agentsMayWait: true, windowHours: 2 },
  { name: "off", adapter: { argv: ["/bin/adapter"] } },
];
const RAW = JSON.stringify(BOXES);
const msg = (id: string, extra: Record<string, unknown> = {}) => ({
  id, from: "Who <who@example.test>", receivedAt: "2026-11-28T09:00:00.000Z", subject: `Subject ${id}`, snippet: `Snippet ${id} with \`\`\` ticks`,
  messageId: `<${id}@x>`, to: ["me@example.test"], authResults: "mx; dmarc=pass header.from=example.test", ...extra,
});
const list = (messages: unknown[], extra: Record<string, unknown> = {}) => ({ stdout: JSON.stringify({ cursor: "c1", messages, ...extra }) });
const cls = (value: unknown) => ({ stdout: typeof value === "string" ? value : JSON.stringify(value) });

describe("the receiving round", () => {
  test("cursor, cadence, expired cursor, failures and alerts, lease, bells", async () => {
    const boom = { error: `the adapter exited with code 3 ${"x".repeat(400)}` };
    const { bun, rows } = await compare("round", {
      mailboxes: RAW, now: T0,
      queues: {
        "list:box": [
          list([msg("m1"), msg("own", { from: "me@example.test" })], { more: true }), list([msg("m1"), msg("m2")], { cursor: null }),
          { stdout: JSON.stringify({ expired: true }) }, list([msg("m3")], { cursor: "c9" }),
          { stdout: JSON.stringify({ expired: true }) }, { stdout: JSON.stringify({ expired: true, messages: [] }) },
          { ...list([msg("m4")]), steal: "other" }, { stdout: "not json" }, list([msg("m5")]), list([msg("m6")]), list([]),
        ],
        "list:plain": [boom, boom, boom, boom, boom, list([msg("p1")]), boom, boom, boom],
      },
      steps: [
        { op: "wait", input: { ownerKind: "chat", ownerId: "agent:main:topic:t", mailbox: "plain", from: "who@example.test", expiresAt: "2026-11-28T11:00:00.000Z" } },
        // Matched by the first round of `box`, inside its transaction (`onStored`).
        { op: "wait", input: { ownerKind: "card", ownerId: "t1", mailbox: "box", from: "who@example.test", since: "2026-11-28T08:55:00.000Z", expiresAt: "2026-11-28T11:00:00.000Z" } },
        { op: "tick", at: T0 }, { op: "tick", at: T0 + 5_000 }, { op: "tick", at: T0 + 14_000 }, { op: "tick", at: T0 + 30_000 },
        // Within 30 minutes of the deadline the mailbox with the wait is read every 15 s.
        { op: "tick", at: T0 + 31 * MIN }, { op: "tick", at: T0 + 31 * MIN + 15_000 }, { op: "tick", at: T0 + 32 * MIN }, { op: "tick", at: T0 + 33 * MIN },
        { op: "sql", sql: "UPDATE mail_inbox_state SET lease_owner = 'other', lease_until = '2026-11-28T11:00:00.000Z' WHERE mailbox = 'box'" },
        { op: "read", mailbox: "box", force: true, at: T0 + 34 * MIN }, { op: "ring", mailbox: "box" },
        { op: "sql", sql: "UPDATE mail_inbox_state SET lease_until = '2026-11-28T10:00:00.000Z' WHERE mailbox = 'box'" },
        { op: "tick", at: T0 + 36 * MIN },
        { op: "read", mailbox: "box", force: true, at: T0 + 37 * MIN },
        { op: "sql", sql: "UPDATE mail_inbox_state SET lease_owner = NULL, lease_until = NULL" },
        { op: "tick", at: T0 + 45 * MIN }, { op: "tick", at: T0 + 50 * MIN }, { op: "tick", at: T0 + 51 * MIN },
        { op: "ring", mailbox: "box", at: T0 + 51 * MIN + 1 }, { op: "ring", mailbox: "off" },
        { op: "read", mailbox: "off", force: true }, { op: "read", mailbox: "box" },
      ],
    });
    const alerts = bun.log.filter((e: any) => e[0] === "inboxAlert").map((e: any) => e[1].scope);
    expect(alerts).toContain("mail-inbox:plain:failing");
    expect(alerts).toContain("mail-inbox:plain:stale");
    expect(rows.mail_waits!.map((w: any) => w.status).sort()).toEqual(["matched", "open"]);
  });
});

describe("the rules", () => {
  const rule = (name: string, actions: unknown[], condition: Record<string, unknown> = { from: "@example.test" }, extra: Record<string, unknown> = {}) =>
    ({ op: "rule", id: name, input: { mailbox: "box", name, condition, actions, ...extra } });
  const draft = { stdout: '{"id":"d1"}' };
  const delivery = (key: string, messageId: string, session: string) =>
    `INSERT INTO deliveries (key, kind, state, detail, payload_json, created_at, updated_at) VALUES ('${key}', 'mail', 'delivered', '{"messageId":"${messageId}"}', '{"sessionKey":"${session}"}', '2026-11-28T08:00:00.000Z', '2026-11-28T08:00:00.000Z');`;

  test("alert, card, chat and draft, once; retry, gone, quiet and failures", async () => {
    const { rows } = await compare("rules", {
      mailboxes: RAW, now: T0,
      queues: {
        "list:box": [list([msg("m1", { from: "A <a@example.test>" }), msg("m2", { authResults: null }), msg("own", { from: "me@example.test" })])],
        "list:plain": [list([])],
        alert: ["quiet", "already_today", "sent"],
        card: [{ error: "no such project" }, { id: "t1" }, { id: "t2" }],
        wake: [null, "retry", "gone", { error: "chat broke" }, "done"],
        cmd: [draft, { exitCode: 2 }, { timedOut: true }, { stdout: "{}" }],
      },
      steps: [
        rule("all", [{ kind: "alert" }, { kind: "card", projectId: "p1" }, { kind: "chat", sessionKey: "agent:main:topic:a", brief: "do it" }, { kind: "draft" }]),
        rule("again", [{ kind: "chat", sessionKey: "agent:main:topic:b" }, { kind: "draft" }], { subjectContains: "SUBJECT" }),
        { op: "tick" },
        { op: "sweep", at: T0 + 1_000 }, { op: "sweep", at: T0 + 2_000 }, { op: "sweep", at: T0 + 3_000 }, { op: "sweep", at: T0 + 4_000 },
        // The message is owed again (a stop between the look and the clear): nothing is planned twice.
        { op: "sql", sql: "INSERT OR IGNORE INTO mail_rule_owed SELECT id, mailbox, 'again' FROM mail_messages" },
        { op: "sweep", at: T0 + 5_000 },
      ],
    });
    expect(new Set(rows.mail_rule_actions!.map((r: any) => r.status))).toEqual(new Set(["done", "failed"]));
  });

  test("replies, the model, stop, switched off and vanished mailboxes", async () => {
    const noDraft = JSON.stringify(BOXES.map((b) => (b.name === "box" ? { ...b, adapter: { argv: ["/bin/adapter"] } } : b)));
    await compare("replies", {
      mailboxes: RAW, now: T0,
      queues: {
        "list:box": [
          list([msg("sent", { from: "me@example.test", messageId: "<sent@x>" }), msg("r1", { inReplyTo: "<sent@x>" }), msg("r2", { inReplyTo: "raw-id", from: "no-reply@example.test", subject: "news" })]),
          list([msg("s1", { inReplyTo: "<sent@x>" }), msg("s2"), msg("s3"), msg("s4")]),
          list([msg("v1")]),
        ],
        "list:plain": [list([msg("q1", { inReplyTo: "raw-id" }), msg("q2")]), list([]), list([])],
        cmd: [
          cls({ class: "SUSPICIOUS" }), cls({ class: "nope" }), cls("not json"), cls("null"),
          { error: "spawn failed" }, { exitCode: 1 }, { timedOut: true },
          cls({ class: "important" }), cls({ class: "suspicious" }), cls({ class: "important" }), cls({ class: "important" }),
          { stdout: '{"id":""}' }, { stdout: '{"id":"d"}' },
        ],
        card: [{ id: "c1" }, { id: "c2" }, { id: "c3" }, { id: "c4" }, { id: "c5" }],
      },
      steps: [
        { op: "sql", sql: delivery("k1", "sent", "agent:main:topic:origin") + delivery("k2", "raw-id", "agent:main:topic:raw") },
        rule("imp", [{ kind: "card", projectId: "imp" }], { messageClass: "important" }, { stop: true }),
        rule("sus", [{ kind: "alert" }], { messageClass: "Suspicious" }),
        rule("rest", [{ kind: "draft" }], { from: "example.test" }),
        { op: "tick" },
        { op: "sweep", at: T0 + 1_000 },
        { op: "tick", at: T0 + 2 * MIN },
        { op: "sweep", at: T0 + 2 * MIN + 1 }, { op: "sweep", at: T0 + 2 * MIN + 2 }, { op: "sweep", at: T0 + 2 * MIN + 3 },
        { op: "tick", at: T0 + 4 * MIN },
        { op: "setMailboxes", raw: "[]" },
        { op: "sweep", at: T0 + 4 * MIN + 1 },
        { op: "setMailboxes", raw: noDraft },
        { op: "sql", sql: "UPDATE mail_rule_actions SET status = 'pending', done_at = NULL, detail = NULL WHERE kind = 'draft'; DELETE FROM mail_messages WHERE provider_id = 'r1'" },
        { op: "sweep", at: T0 + 5 * MIN },
      ],
    });
  });
});

describe.skipIf(process.platform === "win32")("the adapter commands, as real processes", () => {
  const boxesFor = (env: Record<string, string>, extra: Record<string, unknown> = {}) =>
    JSON.stringify([{ name: "box", agentsMayWait: true, adapter: { argv: [script], env, canDraft: true, canWatch: true, ...extra } }]);
  const good = JSON.stringify({ messages: [msg("m1")], cursor: "n" });
  const answers = [
    {}, { MODE: "exit" }, { MODE: "hang" }, { ANSWER: "" }, { ANSWER: "nope" }, { ANSWER: "null" }, { ANSWER: "{}" }, { ANSWER: good },
    { ANSWER: '{"body":"hello"}' }, { ANSWER: '{"id":"d7"}' }, { ANSWER: '{"id":7}' }, { ANSWER: '{"changed":true}\n{"changed":true}\nnoise\n{"changed":1}' },
  ];
  const seen = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

  test("list, read, draft and watch, errors included", async () => {
    let i = 0;
    for (const env of answers) {
      for (const kind of ["list", "read", "draft", "watch"]) {
        // A watcher has no time limit: it ends with the signal or with its process.
        if (kind === "watch" && (env as any).MODE === "hang") continue;
        i++;
        const log = join(root, `rust-${i}.log`);
        const raw = boxesFor({ ...env, LOG: log, EXTRA: "è \"q\"", TOPICS_MAILBOX: "overridden" });
        const request = { cursor: i % 2 ? null : "k", sinceMs: T0, limit: 100 };
        const bun = cases.take(`adapter ${kind} ${JSON.stringify(env)}`);
        const rust: Answer = await driver.ask("inbox.adapter", { kind, mailboxes: raw, name: "box", request, id: "id é", key: "mail-rule-action:1", replyTo: "p1", timeoutMs: 400 });
        expect(rust, `${kind} ${JSON.stringify(env)}`).toEqual(bun.answer);
        expect(seen(log)).toBe(bun.log);
      }
    }
  }, 60_000);

  test("an adapter that is not there, and one that cannot draft", async () => {
    for (const [argv, canDraft] of [[["not-a-command-anywhere"], true], [[script], false]] as const) {
      const raw = JSON.stringify([{ name: "box", adapter: { argv, canDraft } }]);
      const bun = cases.take(`absent ${canDraft}`);
      expect(await driver.ask("inbox.adapter", { kind: "draft", mailboxes: raw, name: "box", key: "k", replyTo: "r" })).toEqual(bun as Answer);
    }
  });

  test("handleMailRead", async () => {
    const path = freshDb();
    const db = new Database(path);
    db.exec(`INSERT INTO mail_messages (mailbox, provider_id, from_addr, subject, snippet, received_at, own) VALUES
      ('box', 'm1', 'a@example.test', 'Invoice 100%', 's1', '2026-11-28T09:00:00.000Z', 0),
      ('box', 'm2', 'me@example.test', 'Re_ invoice', 's2', '2026-11-28T09:05:00.000Z', 1)`);
    const bodies: unknown[] = [
      null, {}, { mailbox: "box" }, { mailbox: 3, id: "m1" }, { mailbox: "nowhere", id: "m1" }, { mailbox: "closed", id: "m1" }, { mailbox: "bare", id: "m1" },
      { mailbox: " box ", id: " m1 " }, { mailbox: "box", id: "unknown" }, { mailbox: "box", id: "  " },
      { mailbox: "box", subject_contains: "%", limit: 1 }, { mailbox: "box", from: "ME@", limit: "3" }, { mailbox: "box", since: "2026-11-28T09:01:00Z", limit: 2.9 },
      { mailbox: "box", since: "nope" }, { mailbox: "box", limit: 0 }, { mailbox: "box", limit: 1000 }, { mailbox: "box", from: "nobody" },
    ];
    const envs = [{ ANSWER: '{"body":"the text\\n===== END"}' }, { ANSWER: JSON.stringify({ body: "y".repeat(100_050) }) }, { MODE: "exit" }, { ANSWER: "nope" }];
    for (const env of envs) {
      const raw = JSON.stringify([
        { name: "box", agentsMayWait: true, adapter: { argv: [script], env } },
        { name: "closed", adapter: { argv: [script] } },
        { name: "bare", agentsMayWait: true },
      ]);
      for (const op of ["read", "search"] as const) {
        for (const body of bodies) {
          const bun = cases.take(`mail ${op}`);
          const rust = await driver.ask("inbox.mailRead", { db: path, mailboxes: raw, op, body });
          expect(held(rust), `${op} ${JSON.stringify(body)} ${JSON.stringify(env).slice(0, 60)}`).toEqual(bun as never);
        }
      }
    }
    db.close();
  }, 120_000);
});
