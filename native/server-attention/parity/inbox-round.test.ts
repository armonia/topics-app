/**
 * What moves in the mail-in area, Rust against Bun on the same scripted world:
 * the receiving round, the rules, the adapter commands and `read_mail`. Both
 * sides run on a database built from Bun's migrations; answers, effects and
 * rows must be the same.
 *
 *   cargo build --release --manifest-path native/server-attention/Cargo.toml
 *   bun test ./native/server-attention/parity/inbox-round.test.ts
 *
 * Nothing reaches a server: the adapters are scripts written here.
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSpawnAdapter } from "../../../scripts/mail-adapters/lib/delivery-adapter";
import { commandDraft, commandListAdapter, commandReadAdapter, commandWatchSource, parseListResponse } from "../../../scripts/mail-adapters/lib/contract";
import { createInbox } from "../../../server/mail/inbox/inbox";
import { MAIL_SQL } from "../../../server/mail/inbox/inbox-test-support";
import { parseMailboxes } from "../../../scripts/mail-adapters/lib/mailboxes";
import { commandClassifier } from "../../../server/mail/rules/classify";
import { createMailRules } from "../../../server/mail/rules/engine";
import { createRule } from "../../../server/mail/rules/store";
import { createMailWaits } from "../../../server/mail/waits/service";
import { startDriver, type Answer } from "./driver";

const root = mkdtempSync(join(tmpdir(), "parity-round-"));
let driver: ReturnType<typeof startDriver>;
const script = join(root, "adapter.sh");
const savedToken = process.env.GATEWAY_TOKEN;
let currentRaw = "";
const WIRING = join(import.meta.dir, "../../../server/mail/inbox/wiring.ts");
let originalWiring: Record<string, unknown>;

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
  process.env.GATEWAY_TOKEN = "parity-token";
  driver = startDriver({ PATH: process.env.PATH, TZ: "UTC", GATEWAY_TOKEN: "parity-token" });
  // `handleMailRead` reads the mailboxes from the app settings: stood in here, put back at the end.
  originalWiring = { ...(await import(WIRING)) };
  mock.module(WIRING, () => ({ ...originalWiring, currentMailboxes: () => parseMailboxes(currentRaw) }));
});
afterAll(() => {
  mock.module(WIRING, () => originalWiring);
  if (savedToken === undefined) delete process.env.GATEWAY_TOKEN;
  else process.env.GATEWAY_TOKEN = savedToken;
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

const plain = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));
const errorOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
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

async function bunScenario(path: string, world: World) {
  const db = new Database(path);
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  const log: unknown[] = [];
  const queues: Record<string, any[]> = plain(world.queues);
  const next = (name: string) => queues[name]?.shift();
  let boxes = parseMailboxes(world.mailboxes);
  let at = world.now;
  let ids = 0;
  const now = () => new Date(at);
  const run = async (call: { argv: string[]; stdin: string; env: Record<string, string> }) => {
    log.push(["cmd", call.argv, call.stdin, call.env.TOPICS_MAILBOX]);
    const answer = next("cmd");
    if (!answer) throw new Error("no answer scripted");
    if (answer.error) throw new Error(answer.error);
    return { exitCode: answer.exitCode ?? 0, timedOut: answer.timedOut === true, stdout: answer.stdout ?? "", stderr: "" };
  };
  const waits = createMailWaits({
    db, now, mailboxes: () => boxes, newId: () => `w${++ids}`, onChanged: (id) => log.push(["changed", id]),
    owners: { isOpen: () => true, wakeCard: () => "done", wakeChat: async () => "done" },
  });
  const rules = createMailRules({
    db, now, mailboxes: () => boxes, classify: commandClassifier(run),
    svc: {
      create: ((input: unknown) => {
        log.push(["card", plain(input)]);
        const answer = next("card") ?? {};
        if (answer.error) throw new Error(answer.error);
        return { id: answer.id ?? "" };
      }) as never,
    },
    onCardCreated: (id, project) => log.push(["created", id, project]),
    alert: (request) => { log.push(["alert", plain(request)]); return next("alert") ?? "sent"; },
    draft: (box, request) => commandDraft(box, run)(request),
    wakeChat: () => {
      const answer = queues.wake?.length ? queues.wake.shift() : "done";
      if (answer === null) return null;
      return async (target) => {
        log.push(["wake", target.id, target.ownerId, target.wakeText]);
        if (answer.error) throw new Error(answer.error);
        return answer;
      };
    },
  });
  const inbox = createInbox({
    db, now, owner: "me", mailboxes: () => boxes,
    adapterFor: (box) => async (request) => {
      log.push(["list", box.name, plain(request)]);
      const answer = next(`list:${box.name}`);
      if (!answer) throw new Error("no answer scripted");
      if (answer.steal) db.prepare("UPDATE mail_inbox_state SET lease_owner = ? WHERE mailbox = ?").run(answer.steal, box.name);
      if (answer.error) throw new Error(answer.error);
      return parseListResponse(answer.stdout);
    },
    alert: (a) => log.push(["inboxAlert", plain(a)]),
    onStored: (box, fresh) => { waits.onStored(box, fresh); rules.onStored(box, fresh); },
    nextWaitExpiry: waits.nextExpiry,
    openWaits: waits.openCount,
  });
  const results: unknown[] = [];
  for (const s of world.steps) {
    if (s.at !== undefined) at = s.at;
    const box = () => {
      const found = boxes.find((b) => b.name === s.mailbox);
      if (!found) throw new Error("no mailbox");
      return found;
    };
    try {
      let value: unknown = null;
      if (s.op === "tick") value = await inbox.tick();
      else if (s.op === "read") value = await inbox.readMailbox(box(), s.force === true);
      else if (s.op === "ring") await inbox.ring(box());
      else if (s.op === "sweep") value = await rules.sweep();
      else if (s.op === "setMailboxes") boxes = parseMailboxes(s.raw);
      else if (s.op === "sql") db.exec(s.sql);
      else if (s.op === "rule") value = createRule(db, s.id, s.input, boxes, now()).id;
      else if (s.op === "wait") { const c = waits.create(s.input); value = { id: c.wait.id, matched: c.matched }; }
      results.push({ ok: plain(value) });
    } catch (error) {
      results.push({ err: errorOf(error) });
    }
  }
  db.close();
  return { results, log };
}

async function compare(world: World) {
  const [bunPath, rustPath] = [freshDb(), freshDb()];
  const bun = await bunScenario(bunPath, world);
  const answer = await driver.ask("inbox.scenario", { ...world, db: rustPath });
  if ("err" in answer) throw new Error(answer.err);
  const rust = answer.ok as { results: unknown[]; log: unknown[] };
  world.steps.forEach((s, i) => expect(rust.results[i], `step ${i} ${JSON.stringify(s).slice(0, 200)}`).toEqual(bun.results[i]));
  expect(rust.log).toEqual(bun.log);
  expect(dump(rustPath)).toEqual(dump(bunPath));
  return { bun, rows: dump(bunPath) };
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
    const { bun, rows } = await compare({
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
    const { rows } = await compare({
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
    await compare({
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
  const outcome = async (run: () => Promise<unknown>) => {
    try { return { ok: plain(await run()) }; } catch (error) { return { err: errorOf(error) }; }
  };
  const runner = () => createSpawnAdapter({ timeoutMs: 400, pipeGraceMs: 200 });
  const seen = (path: string) => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

  test("list, read, draft and watch, errors included", async () => {
    let i = 0;
    for (const env of answers) {
      for (const kind of ["list", "read", "draft", "watch"]) {
        // A watcher has no time limit: it ends with the signal or with its process.
        if (kind === "watch" && (env as any).MODE === "hang") continue;
        i++;
        const logs = [join(root, `bun-${i}.log`), join(root, `rust-${i}.log`)];
        const raw = (log: string) => boxesFor({ ...env, LOG: log, EXTRA: "è \"q\"", TOPICS_MAILBOX: "overridden" });
        const request = { cursor: i % 2 ? null : "k", sinceMs: T0, limit: 100 };
        const box = parseMailboxes(raw(logs[0]!))[0]!;
        const bun = await outcome(async () => {
          if (kind === "list") return commandListAdapter(box, runner())(request);
          if (kind === "read") return commandReadAdapter(box, runner())("id é");
          if (kind === "draft") return commandDraft(box, runner())({ key: "mail-rule-action:1", replyTo: "p1" });
          let bells = 0;
          await commandWatchSource(box)(() => { bells++; }, new AbortController().signal);
          return bells;
        });
        const rust: Answer = await driver.ask("inbox.adapter", { kind, mailboxes: raw(logs[1]!), name: "box", request, id: "id é", key: "mail-rule-action:1", replyTo: "p1", timeoutMs: 400 });
        expect(rust, `${kind} ${JSON.stringify(env)}`).toEqual(bun as Answer);
        expect(seen(logs[1]!)).toBe(seen(logs[0]!));
      }
    }
  }, 60_000);

  test("an adapter that is not there, and one that cannot draft", async () => {
    for (const [argv, canDraft] of [[["not-a-command-anywhere"], true], [[script], false]] as const) {
      const raw = JSON.stringify([{ name: "box", adapter: { argv, canDraft } }]);
      const box = parseMailboxes(raw)[0]!;
      const bun = await outcome(async () => commandDraft(box, runner())({ key: "k", replyTo: "r" }));
      expect(await driver.ask("inbox.adapter", { kind: "draft", mailboxes: raw, name: "box", key: "k", replyTo: "r" })).toEqual(bun as Answer);
    }
  });

  test("handleMailRead", async () => {
    const { handleMailRead } = await import("../../../server/mail/read/route");
    const path = freshDb();
    const db = new Database(path);
    db.exec(`INSERT INTO mail_messages (mailbox, provider_id, from_addr, subject, snippet, received_at, own) VALUES
      ('box', 'm1', 'a@example.test', 'Invoice 100%', 's1', '2026-11-28T09:00:00.000Z', 0),
      ('box', 'm2', 'me@example.test', 'Re_ invoice', 's2', '2026-11-28T09:05:00.000Z', 1)`);
    const json = (body: unknown, status = 200) => Response.json(body, { status });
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
      currentRaw = raw;
      for (const op of ["read", "search"] as const) {
        for (const body of bodies) {
          const response = await handleMailRead(db, op, body as never, json);
          const bun = { status: response.status, body: await response.json() };
          const rust = await driver.ask("inbox.mailRead", { db: path, mailboxes: raw, op, body });
          expect(rust, `${op} ${JSON.stringify(body)} ${JSON.stringify(env).slice(0, 60)}`).toEqual({ ok: bun });
        }
      }
    }
    db.close();
  }, 120_000);
});
