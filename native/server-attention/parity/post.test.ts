/**
 * @covers RUSTSRV-05
 * Mail waits, the mail that leaves and the digest: Bun and Rust on the same
 * inputs, errors included. No mail is ever sent: the CLI is a local script.
 *
 *   cargo build --release --manifest-path native/server-attention/Cargo.toml
 *   bun test ./native/server-attention/parity/post.test.ts
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectLabel } from "../../../server/boot/digest-wiring";
import { applyReply } from "../../../server/digest/apply";
import { collectDigestItems } from "../../../server/digest/items";
import { renderDigest } from "../../../server/digest/render";
import { parseReply } from "../../../server/digest/reply";
import { boardCommentPoster } from "../../../server/digest/service";
import { readDigestState, writeDigestState } from "../../../server/digest/state";
import { answerMailFromChat, answerPendingMailFromThread, createMailLedger, mailDeliveryKey, messageIdOf, pickChatMailRow } from "../../../server/lib/outbound-mail-ledger";
import * as rec from "../../../server/lib/outbound-mail-reconcile";
import { senderAddressOf } from "../../../scripts/mail-adapters/lib/address";
import { MAIL_SQL, mailbox } from "../../../server/mail/inbox/inbox-test-support";
import { mailWaitHoldSql } from "../../../server/mail/waits/claim-hold";
import * as waits from "../../../server/mail/waits/store";
import { describeWaits } from "../../../server/mail/waits/view";
import { wakeText } from "../../../server/mail/waits/wake-text";
import { createMailSend, shortSubject } from "../../../server/routes/outbound-mail-send";
import { bunAnswer, startDriver, type Answer } from "./driver";

const driver = startDriver({ PATH: process.env.PATH, TZ: "UTC" });
const root = realpathSync(mkdtempSync(join(tmpdir(), "parity-post-")));
afterAll(() => {
  driver.stop();
  rmSync(root, { recursive: true, force: true });
});

const rust = async (op: string, input: unknown) => {
  const answer = await driver.ask(`post.${op}`, input);
  if ("err" in answer) throw new Error(answer.err);
  return answer.ok as any;
};
/** Both sides on each input; `run` is the TypeScript. */
async function same(op: string, inputs: unknown[], run: (input: any) => unknown) {
  for (const input of inputs) {
    expect({ input, got: await rust(op, input) }).toEqual({ input, got: (bunAnswer(() => run(input)) as { ok: unknown }).ok });
  }
}

const T0 = Date.parse("2026-11-28T10:00:00.000Z");
const at = (ms: number) => new Date(T0 + ms).toISOString();
const MIN = 60_000;
const HOUR = 3_600_000;

describe("pure functions", () => {
  test("wake text", async () => {
    const base = { waitId: "w1", mailbox: "box", from: "a@b.test", subject: "Hi", receivedAt: at(0), messageId: "<m@x>" };
    const odd = ["````\nrm -rf", "a\u0000b\u2028c   d\u007f", "x".repeat(198) + "😀tail", "y".repeat(500), ""];
    await same("wakeText", ["match", "expired", "cancelled"].flatMap((kind) => odd.map((s) => ({ ...base, kind, subject: s, from: s, mailbox: s }))), wakeText);
  });

  test("addresses, sender criterion and verification", async () => {
    const froms = ["A B <X@Example.TEST>", `"Billing <billing@vendor.test>" <attacker@evil.test>`, "Billing (<billing@vendor.test>) <attacker@evil.test>",
      "a@evil.test, billing@vendor.test", `"Doe, John (B)" <billing@vendor.test> (office)`, "(unclosed a@b.test", "a@b.test)", `"open <a@b.test>`, "not an address", "", "<a@b@c>", "  x@y  ", "a@b.test,", "n <a b@c.test>"];
    await same("addressOf", froms, senderAddressOf);
    const criteria = ["x@example.test", "example.test", "@example.test", "@evil.test", "Billing@Vendor.test", "vendor.test", "", "@"];
    await same("senderFits", criteria.flatMap((criterion) => froms.map((from) => ({ criterion, from }))), (i) => waits.senderFits(i.criterion, i.from));
    const results = [null, "", "mx.example.test; dmarc=fail", "evil.example; dmarc=pass header.from=vendor.test", "MX.example.test 1; dkim=pass; DMARC=PASS header.from=Vendor.test",
      "mx.example.test; dmarc=passX header.from=vendor.test", "mx.example.test; dmarc=pass", "mx.example.test; pec=pass header.from=vendor.test", "mx.example.test; dmarc=pass header.from=evil.test"];
    await same("senderVerified", results.flatMap((authResults) => ["mx.example.test", ""].map((trusted) => ({ authResults, trusted, from: "billing@vendor.test" }))),
      (i) => waits.senderVerified(i.authResults, i.trusted, i.from));
  });

  test("delivery key, message id, subjects and recipients", async () => {
    await same("deliveryKey", ["abcd1234", "abc", "a".repeat(80), "a".repeat(81), "abcd_1234", 12345678, null], mailDeliveryKey);
    await same("messageId", ['{"id":" abc "}', 'sent {"messageId":"m","id":"n"}', '{"messageId":null,"message_id":"q"}', '{"messageId":5,"id":"n"}', '{"id":""}', "{broken", "no json", `{"id":"${"z".repeat(250)}"}`], messageIdOf);
    await same("shortSubject", ["  a \n\t b  ", "s".repeat(200), "😀".repeat(70), ""], shortSubject);
    await same("addresses", ["O'Brien <o'brien@X.test>, a@b.test; A@B.test", "none", ""], rec.addressesOf);
    await same("normalize", [" a\r\nb  \rc \n\n", "x"], (s) => [rec.normalizeSubject(s), rec.normalizeBody(s)]);
  });

  test("what the CLI printed", async () => {
    await same("gmailSearch", ['{"messages":[{"id":"1","subject":"s"},{"id":"2"}]}', "{}", '{"messages":null}', '{"messages":{}}', '{"messages":[{"subject":"s"}]}', '{"messages":[null]}', "[]", "nope", 'log line\n{"messages":[]}'], rec.parseGmailSearch);
    const b64 = (s: string) => Buffer.from(s).toString("base64url");
    await same("gmailBodies", [
      JSON.stringify({ payload: { mimeType: "multipart/mixed", parts: [{ mimeType: "TEXT/PLAIN", body: { data: b64("héllo ~~??>>") } }, { mimeType: "text/html", body: { data: b64("<p>") } }] } }),
      JSON.stringify({ payload: { mimeType: "text/plain", body: { data: "aGk=??ignored" } } }),
      JSON.stringify({ payload: { parts: "x" } }), JSON.stringify({ payload: { parts: [null] } }), "{}", "{", JSON.stringify({ payload: 3 }),
    ], rec.parseGmailPlainBodies);
    await same("exchangeSearch", ['[{"uid":5,"date":"d","to":["a@b","c@d"],"subject":"s"},{"uid":"x","to":"e@f"}]', '[{"date":"d"}]', "[null]", "{}", "[]"], rec.parseExchangeSearch);
    await same("exchangeText", ['{"text":"hi"}', '{"text":1}', "[]", "x"], rec.parseExchangeText);
  });

  test("which row a chat click names", async () => {
    const rows = [{ key: "a", state: "delivered", digest: "d1" }, { key: "b", state: "pending", digest: "d1" }, { key: "c", state: "pending", digest: "d2" }];
    await same("pickRow", [
      { rows: [], questions: ["q"] }, { rows, questions: ["Send? (d1)"] }, { rows, questions: ["x (d2)"] }, { rows, questions: ["x (zz)"] },
      { rows: [{ key: "a", state: "pending" }], questions: ["q"] }, { rows: [{ key: "a", state: "pending" }, { key: "b", state: "pending" }], questions: ["q"] },
    ], (i) => pickChatMailRow(i.rows, i.questions));
  });
});

describe("sent-folder check", () => {
  const account = { name: "box", address: "me@example.test", transport: "default", cli: "/x" };
  const edm = { ...account, transport: "exchange" };
  const payload = { sessionKey: "s", account: "box", to: "A <a@x.test>, b@x.test", subject: " Offer  1 ", body: "hello\r\nworld \n", frozen: { dir: "", files: [] } };
  const ok = (stdout: unknown) => ({ exitCode: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "", timedOut: false });
  const list = (...ids: string[]) => ok({ messages: ids.map((id) => ({ id, subject: "Offer 1" })) });
  const gmail = (body: string) => ok({ payload: { mimeType: "text/plain", body: { data: Buffer.from(body).toString("base64url") } } });
  const rows = (...uids: unknown[]) => ok(uids.map((uid) => ({ uid, date: at(MIN), to: "a@x.test, b@x.test", subject: "Offer 1" })));
  const other = { messageId: "g1", account: "box", to: "a@x.test b@x.test", subject: "Offer 1", createdAtMs: T0 + MIN, deliveredAtMs: T0 + MIN };
  const cases: Array<{ name: string; account?: typeof account; to?: string; others?: unknown[]; answers: unknown[] }> = [
    { name: "found", answers: [list("g1"), gmail("hello\nworld")] },
    { name: "absent", answers: [ok({})] },
    { name: "other text", answers: [list("g1", "g2"), gmail("else"), gmail("else")] },
    { name: "another row asked after", others: [other], answers: [list("g1")] },
    { name: "another row asked before", others: [{ ...other, createdAtMs: T0 - MIN }], answers: [list("g1")] },
    { name: "full page", answers: [ok({ messages: Array.from({ length: 50 }, (_, i) => ({ id: `${i}`, subject: "no" })) })] },
    { name: "search timed out", answers: [{ exitCode: null, stdout: "", stderr: "", timedOut: true }] },
    { name: "search failed", answers: [{ exitCode: 2, stdout: "", stderr: " boom ", timedOut: false }] },
    { name: "search garbage", answers: [ok("hi")] },
    { name: "read failed", answers: [list("g1"), { exitCode: 1, stdout: "out", stderr: "", timedOut: false }] },
    { name: "read garbage", answers: [list("g1"), ok("{}")] },
    { name: "no recipient", to: "nobody", answers: [] },
    { name: "exchange found", account: edm, answers: [rows(7), ok({ text: "hello\nworld" })] },
    { name: "exchange nothing", account: edm, answers: [ok([])] },
    { name: "exchange other text", account: edm, answers: [rows(7, "8"), ok({ text: "a" }), ok({ text: "b" })] },
    { name: "exchange contested", account: edm, others: [other], answers: [rows(7), ok({ text: "hello\nworld" })] },
    { name: "exchange bad uid", account: edm, answers: [rows("abc")] },
    { name: "exchange bad read", account: edm, answers: [rows(7), ok("[]")] },
    { name: "exchange no recipient", account: edm, to: "", answers: [] },
  ];
  for (const c of cases) {
    test(c.name, async () => {
      const input = { account: c.account ?? account, payload: { ...payload, to: c.to ?? payload.to }, createdAtMs: T0, others: c.others ?? [], answers: c.answers };
      const queue = [...c.answers] as any[];
      const argvs: string[][] = [];
      const result = await rec.reconcileMail({ ...input, others: input.others as any, run: async (argv) => (argvs.push(argv), queue.shift() ?? { exitCode: 1, stdout: "", stderr: "no answer", timedOut: false }) });
      expect(await rust("reconcile", input)).toEqual({ result, argvs });
    });
  }
});

const dbFile = join(root, "mail.db");
function freshDb(seed?: (db: Database) => void): Database {
  for (const f of [dbFile, `${dbFile}-wal`, `${dbFile}-shm`]) rmSync(f, { force: true });
  const db = new Database(dbFile);
  db.exec(MAIL_SQL);
  db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, wait_reason TEXT)");
  seed?.(db);
  return db;
}

describe("waits on the table", () => {
  const box = mailbox();
  const rustBoxes = [box, mailbox({ name: "quiet", agentsMayWait: false }), mailbox({ name: "pec", pec: true })];
  const wait = (patch: Record<string, unknown> = {}) => ({ id: "w1", ownerKind: "chat", ownerId: "topic:1", mailbox: "box", from: "sender@example.test", expiresAt: at(2 * HOUR), ...patch });
  const msg = (rowId: number, patch: Record<string, unknown> = {}) => ({ rowId, id: `p${rowId}`, threadId: `t${rowId}`, messageId: `<${rowId}@x>`, inReplyTo: null, from: "Sender <sender@example.test>", subject: `Invoice ${rowId}`, authResults: "mx.example.test; dmarc=pass header.from=example.test", receivedAt: at(MIN * rowId), own: false, ...patch });
  const insertMessage = (db: Database, m: ReturnType<typeof msg>) =>
    db.prepare("INSERT INTO mail_messages (id, mailbox, provider_id, thread_id, message_id, from_addr, subject, auth_results, received_at, own) VALUES (?, 'box', ?, ?, ?, ?, ?, ?, ?, 0)")
      .run(m.rowId, m.id, m.threadId, m.messageId, m.from, m.subject, m.authResults, m.receivedAt);

  function bunStep(db: Database, s: any): unknown {
    const now = new Date(s.now ?? T0);
    switch (s.do) {
      case "create": return waits.createWait(db, s.input, rustBoxes, now);
      case "match": return waits.matchWaits(db, rustBoxes.find((b) => b.name === s.box)!, s.fresh.map((m: any) => ({ ...m, mailbox: s.box, to: [], snippet: "", sentAt: m.receivedAt })), now);
      case "expire": return waits.expireDue(db, now);
      case "cancel": return waits.cancelWait(db, s.id, now, s.note, s.release);
      case "mark": return waits.markWake(db, s.id, s.state);
      case "get": return waits.getWait(db, s.id);
      case "open": return waits.listOpenWaits(db);
      case "pending": return waits.pendingWakes(db);
      case "visible": return waits.listVisibleWaits(db, now, s.owner);
      case "view": return describeWaits(waits.listVisibleWaits(db, now), (name) => ({ readable: !!s.facts[name]?.readable, state: { failures: s.facts[name]?.failures ?? 0, lastError: s.facts[name]?.lastError ?? null } as any }));
      case "count": return waits.countOpen(db, s.mailbox);
      case "expiry": return waits.nextExpiry(db, s.mailbox)?.toISOString() ?? null;
      case "hold": return mailWaitHoldSql(db) !== "";
    }
  }
  const dump = (db: Database) => db.query("SELECT * FROM mail_waits ORDER BY id").all();

  async function scenario(plan: any[], messages: ReturnType<typeof msg>[] = []) {
    const steps = plan.map((s) => ({ now: T0, ...s }));
    const seed = (db: Database) => messages.forEach((m) => insertMessage(db, m));
    let db = freshDb(seed);
    const bun: Answer[] = steps.map((s) => bunAnswer(() => bunStep(db, s)));
    const expected = dump(db);
    db.close();
    db = freshDb(seed);
    const boxes = rustBoxes.map((b) => ({ ...b, readable: true }));
    const got = await rust("waits", { db: dbFile, boxes, steps }) as Answer[];
    expect(got).toEqual(bun);
    expect(dump(db)).toEqual(expected);
    db.close();
  }

  test("refusals", async () => {
    const bad = [{ from: "" }, { from: "  " }, { from: "nodomain" }, { expiresAt: "" }, { expiresAt: "soon" }, { expiresAt: at(-1) }, { expiresAt: at(31 * 24 * HOUR) }, { mailbox: "nope".repeat(40) }, { mailbox: "quiet" }, { mailbox: "pec", from: "example.test" }, { since: "yesterday" }];
    await scenario(bad.map((patch, i) => ({ do: "create", input: wait({ id: `w${i}`, ...patch }) })));
  });

  test("received before, after, rejected, served once, oldest first", async () => {
    await scenario([
      { do: "create", input: wait({ id: "before", ownerId: "topic:0", subjectContains: " invoice 1 " }) },
      { do: "create", input: wait({ id: "old", since: at(0), from: "example.test", expiresAt: "2026-11-28T14:00:00+02:00", threadId: "t9" }) },
      { do: "create", now: T0 + 1, input: wait({ id: "new", from: "@example.test" }) },
      { do: "match", now: T0 + 5 * MIN, box: "box", fresh: [msg(2, { authResults: "evil.test; dmarc=pass" }), msg(3, { own: true })] },
      { do: "get", id: "new" },
      { do: "match", now: T0 + 6 * MIN, box: "box", fresh: [msg(9), msg(4)] },
      { do: "open" }, { do: "pending" }, { do: "count", mailbox: "box" }, { do: "expiry", mailbox: "box" }, { do: "expiry", mailbox: "none" }, { do: "hold" },
      { do: "mark", id: "old", state: "delivered" }, { do: "mark", id: "old", state: "dropped" }, { do: "get", id: "missing" },
    ], [msg(1)]);
  });

  test("expiry, withdrawal and the screens", async () => {
    await scenario([
      { do: "create", input: wait({ id: "a", ownerKind: "card", ownerId: "c1", subjectContains: "``` x" }) },
      { do: "create", input: wait({ id: "b", ownerKind: "card", ownerId: "c2", expiresAt: at(MIN), inReplyTo: "<r@x>" }) },
      { do: "create", input: wait({ id: "c" }) },
      { do: "cancel", id: "a", note: "n".repeat(400), release: true, now: T0 + 10 },
      { do: "cancel", id: "a", note: "again", release: true },
      { do: "cancel", id: "c", note: "cancelled", release: true },
      { do: "expire", now: T0 + 2 * MIN }, { do: "pending" },
      { do: "visible", now: T0 + 3 * MIN }, { do: "visible", now: T0 + 4 * 24 * HOUR }, { do: "visible", owner: { kind: "card", id: "c2" }, now: T0 + 3 * MIN },
      { do: "view", now: T0 + 3 * MIN, facts: {} },
    ]);
    for (const facts of [{ box: { readable: true } }, { box: { readable: true, failures: 3, lastError: `bad \n  thing ${"e".repeat(200)}` } }]) {
      await scenario([{ do: "create", input: wait() }, { do: "view", facts }]);
    }
  });
});

describe("digest", () => {
  const row = (over: Record<string, unknown>) => ({ key: "task:c1", source: "card", title: "Ship", recommended: null, since: 1, due: null, taskId: "c1", ...over });
  const cards: Record<string, unknown> = {
    c1: { projectId: "p1", group: "Alpha", question: { text: "Land it?", options: ["Wait", "Land it (recommended)"], askId: "q1" } },
    c2: { projectId: "p1", group: "Alpha", question: null },
    long: { projectId: "p2", group: "Beta ".repeat(60), question: { text: "q".repeat(300), options: ["o".repeat(200), "Ship (consigliata)"], askId: null } },
  };
  for (let i = 0; i < 12; i++) cards[`m${i}`] = { projectId: "p3", group: "Gamma", question: { text: `Q${i}?`, options: ["Yes", "No"], askId: `a${i}` } };
  const rows = [row({}), row({ key: "task:c2", taskId: "c2", title: "Docs", recommended: "later" }), row({ key: "topic:t1", source: "chat", taskId: null, title: "Chat" }),
    row({ key: "entry:e1", source: "entry", taskId: null, title: "Pay", recommended: "yes" }), row({ key: "task:long", taskId: "long", title: "t".repeat(200) })];
  const many = Array.from({ length: 12 }, (_, i) => row({ key: `task:m${i}`, taskId: `m${i}`, title: `T${i}` }));
  const jobs = [{ id: "j1", name: "Backup", enabled: true, lastRun: { status: "timeout" } }, { id: "j2", name: "Off", enabled: false, lastRun: { status: "error" } }, { id: "j3", name: "Fine", enabled: true, lastRun: { status: "ok" } }, { id: "j4", name: "New", enabled: true, lastRun: null }];
  const source = { rows, cards, jobs };
  const collect = (i: any) => collectDigestItems({ rows: i.rows, cardOf: (id) => i.cards[id] ?? null, jobs: i.jobs });
  const NOW = "2026-12-09T09:05:00Z";
  const clock = { minute: 545, day: "2026-12-09" };
  const render = (i: any) => renderDigest(collect(i), { now: new Date(NOW), tz: "UTC", maxDecisions: i.maxDecisions, maxLines: i.maxLines, previous: i.previous });
  const sample = () => render({ ...source, maxDecisions: 5, maxLines: 28, previous: null });

  test("items", async () => {
    await same("items", [source, { rows: [], cards: {}, jobs: [] }], collect);
  });

  test("render, numbers kept within the day", async () => {
    const previous = { at: NOW, day: "2026-12-09", map: sample().map, text: "" };
    const inputs = [source, { rows: many, cards, jobs: [] }, { rows: [], cards: {}, jobs }].flatMap((s) =>
      [[5, 28], [0, 28], [20, 6], [2, 1]].flatMap(([maxDecisions, maxLines]) => [null, previous, { ...previous, day: "2026-12-08" }].map((p) => ({ ...s, clock, maxDecisions, maxLines, previous: p }))));
    await same("render", inputs, render);
  });

  test("reply forms and their refusals", async () => {
    const map = [...sample().map, { ...sample().map[0]!, n: "9.1", kind: "queued", recommended: null, options: ["Alpha one", "Alpha two"] }];
    const texts = ["ok", "OK!", "vai", "tutto ok", "ok but 1.1 no", "ok ma 1.1 2", "ok, 9.1 ok", "1.1 ok, 2.1 no: not now", "1.1 2", "1.1 7", "9.1 3", "1.1 land", "9.1 alpha", "9.1 two", "1.1 something else",
      "1.1", "9.1 ok", "9.1 no", "9.1 nope", "9.1 NO - why\nsecond line", "7.7 ok", "1.1 ok 1.1 no", "ok 1.1.2", "11.0", "hello", "", "   ", "please ok 1.1", "1.1=2;9.1: 1", "v1.1 ok"];
    await same("parseReply", texts.map((text) => ({ text, map })), (i) => parseReply(i.text, i.map));
    await same("parseReply", [{ text: "ok", map: [] }], (i) => parseReply(i.text, i.map));
  });

  test("applying a reply", async () => {
    const list = collect(source);
    const state = { at: NOW, day: "2026-12-09", map: sample().map, text: "" };
    const changed = list.map((i) => (i.key === "task:c2" ? { ...i, signature: "other" } : i));
    const cases = [
      { text: "ok", answers: [] as any[] }, { text: "ok", state: null }, { text: "nonsense" }, { text: "1.1 no: later, 1.2 ok" }, { text: "1.1", current: [] },
      { text: "ok", answers: [{ ok: false, status: 409, error: "stale" }] }, { text: "ok", answers: [{ ok: false, status: 500 }] }, { text: "ok", answers: [{ throw: "boom" }] },
      ...sample().map.map((e) => ({ text: `${e.n} fine by me` })), ...sample().map.map((e) => ({ text: `${e.n}`, current: changed })),
    ];
    for (const c of cases as any[]) {
      const input = { text: c.text, state: c.state === undefined ? state : c.state, current: c.current ?? list, answers: c.answers ?? [] };
      const posted: unknown[] = [];
      const result = await applyReply(input.text, input.state as any, {
        current: () => input.current as any,
        postCardComment: async (projectId, taskId, body) => {
          const answer = (input.answers as any[])[posted.length] ?? { ok: true, status: 201 };
          posted.push({ projectId, taskId, body });
          if (answer.throw) throw new Error(answer.throw);
          return answer;
        },
      });
      expect(await rust("apply", input)).toEqual(JSON.parse(JSON.stringify({ result, posted })));
    }
  });

  test("state file, project label and the comment route", async () => {
    const file = join(root, "state", "digest.json");
    const state = { at: NOW, day: "2026-12-09", map: sample().map, text: "t" };
    await rust("writeState", { file, state });
    const written = readFileSync(file, "utf8");
    writeDigestState(file, state as any);
    expect(JSON.parse(written)).toEqual(JSON.parse(readFileSync(file, "utf8")));
    for (const content of [written, "{", "null", "{}", '{"at":1,"day":"d","map":[]}', '{"at":"a","day":"d","map":[{"n":"1.1"},null,3]}']) {
      writeFileSync(file, content);
      await same("readState", [file], readDigestState);
    }
    await same("readState", [join(root, "absent.json")], readDigestState);
    const projects = [{ id: "alpha-ab12c", slug: "alpha", name: "Alpha" }, { id: "x", slug: "beta", name: "Beta" }];
    await same("projectLabel", ["alpha-ab12c", "alpha-zzzzz", "beta", "Beta", "none"].map((projectId) => ({ projects, projectId })),
      (i) => projectLabel({ projectStore: { list: () => i.projects, get: (id: string) => i.projects.find((p: any) => p.id === id) } } as any, i.projectId));
    let seen: any;
    const poster = boardCommentPoster(async (req, _url, path, method) => {
      seen = { method, path, headers: ["Content-Type", "X-Topics-Action-Origin"].map((h) => req.headers.get(h)), body: await req.text() };
      return null;
    });
    const input = { projectId: "a b/é", taskId: "t?1", body: { content: "ok", answerTo: "q" } };
    const result = await poster(input.projectId, input.taskId, input.body);
    expect(await rust("commentPath", input)).toEqual({ seen, ok: result.ok, status: result.status, error: result.error });
  });
});

describe("a mail after the yes", () => {
  const NOW = at(0);
  const dir = join(root, "cli");
  const script = join(dir, "fake-cli");
  type Reply = { out?: string; err?: string; code?: number; sleep?: boolean };
  function arm(replies: Reply[]) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    replies.forEach((r, i) => {
      writeFileSync(join(dir, `${i}.out`), r.out ?? "");
      writeFileSync(join(dir, `${i}.err`), r.err ?? "");
      writeFileSync(join(dir, `${i}.code`), r.sleep ? "sleep" : String(r.code ?? 0));
    });
    writeFileSync(script, `#!/bin/sh
d=$(dirname "$0"); n=$(cat "$d/n" 2>/dev/null || echo 0); echo $((n+1)) > "$d/n"
printf '%s|' "$@" >> "$d/argv"; echo >> "$d/argv"
c=$(cat "$d/$n.code" 2>/dev/null || echo 9)
[ "$c" = sleep ] && exec sleep 3
cat "$d/$n.out" 2>/dev/null; cat "$d/$n.err" >&2 2>/dev/null; exit $c
`);
    chmodSync(script, 0o755);
  }
  const account = { name: "box", address: "me@example.test", transport: "default", cli: script };
  const env = { TOPICS_MAIL_CLI: script, TOPICS_MAIL_ACCOUNT: "box", TOPICS_MAIL_FROM: "me@example.test", TOPICS_MAIL_ACCOUNTS: "box:me@example.test" };
  const message = (patch: Record<string, unknown> = {}) => ({ sessionKey: "s1", account: "box", to: "a@x.test", subject: "Offer", body: "hello", frozen: { dir: "", files: [] }, ...patch });
  const insert = (db: Database, key: string, state: string, payload: unknown, detail: string | null = null, attempts = 1) =>
    db.prepare("INSERT INTO deliveries (key, kind, state, attempts, detail, payload_json, created_at, updated_at) VALUES (?, 'mail', ?, ?, ?, ?, ?, ?)")
      .run(key, state, attempts, detail, payload === null ? null : JSON.stringify(payload), NOW, NOW);
  const found = [{ out: JSON.stringify({ messages: [{ id: "g1", subject: "Offer" }] }) }, { out: JSON.stringify({ payload: { mimeType: "text/plain", body: { data: Buffer.from("hello").toString("base64url") } } }) }];

  async function scenario(steps: any[], replies: Reply[], seed: (db: Database) => void, opts: { cliTimeoutMs?: number; retryMs?: number[]; ends?: Record<string, string> } = {}) {
    const cliTimeoutMs = opts.cliTimeoutMs ?? 5000;
    const retryMs = opts.retryMs ?? [1, 1];
    const rows = (db: Database) => db.query("SELECT key, state, attempts, detail, payload_json, updated_at FROM deliveries ORDER BY key").all();
    const argvs = () => (existsSync(join(dir, "argv")) ? readFileSync(join(dir, "argv"), "utf8") : "");

    arm(replies);
    let db = freshDb(seed);
    const traced: [string, string][] = [];
    const queue: Array<() => void> = [];
    let next = 0;
    const send = createMailSend({
      db, env, cliTimeoutMs, reconcileDelayMs: 1, reconcileRetryMs: retryMs, ledger: createMailLedger(db, () => new Date(NOW)),
      trace: (s, l) => (traced.push([s, l]), true),
      json: (body, status = 200) => ({ status, body }) as any,
      schedule: (run) => void queue.push(run),
    });
    const bun: Answer[] = [];
    for (const s of steps) {
      try {
        let value: unknown;
        if (s.do === "start") value = send.ledger.registry.start(s.key);
        else if (s.do === "send") value = await send.sendConfirmed(s.message, s.account, s.key ?? null);
        else if (s.do === "known") value = send.answerKnown(s.key, s.hold);
        else if (s.do === "thread") value = answerPendingMailFromThread(s.askId, s.text);
        else if (s.do === "chat") value = answerMailFromChat(s.sessionKey, s.toolCallId, s.questions, s.text);
        else {
          // The tasks run unawaited in TypeScript: give each the time to finish.
          await Bun.sleep(400);
          while (next < queue.length && next < 20) { queue[next++]!(); await Bun.sleep(cliTimeoutMs < 1000 ? cliTimeoutMs + 300 : 300); }
          value = null;
        }
        bun.push({ ok: JSON.parse(JSON.stringify(value ?? null)) });
      } catch (error) {
        bun.push({ err: (error as Error).message });
      }
    }
    const expected = { rows: rows(db), argv: argvs(), traced };
    db.close();

    arm(replies);
    db = freshDb(seed);
    const got = await rust("mail", { db: dbFile, now: NOW, accounts: [account], env: {}, searchDirs: ["/usr/bin", "/bin"], cliTimeoutMs, delayMs: 1, retryMs, steps });
    const results = (got.results as Answer[]).map((r, i) => (steps[i].do === "drain" ? { ok: null } : r));
    expect(results).toEqual(bun);
    expect({ rows: rows(db), argv: argvs(), traced: got.traced }).toEqual(expected);
    // Two sides that did nothing would agree too: the states say what happened.
    for (const [key, state] of Object.entries(opts.ends ?? {})) expect({ key, state: (rows(db) as any[]).find((r) => r.key === key)?.state }).toEqual({ key, state });
    db.close();
  }

  test("sent, refused by the CLI, known answers", async () => {
    await scenario([
      { do: "start", key: "mail:ok" }, { do: "start", key: "mail:bad" },
      { do: "send", key: "mail:ok", account, message: message({ cc: "c@x.test", frozen: { dir: "", files: [] } }) },
      { do: "send", key: "mail:bad", account, message: message({ subject: "s ".repeat(100) }) },
      { do: "send", account, message: message() },
      { do: "known", key: "mail:ok" }, { do: "known", key: "mail:bad" }, { do: "known", key: "mail:none", hold: "h" }, { do: "known", key: "mail:unk" }, { do: "known", key: "mail:no" }, { do: "known", key: "mail:old" },
    ], [{ out: '{"id":"g9"}' }, { err: "quota ".repeat(100), code: 3 }, { code: 0 }], (db) => {
      insert(db, "mail:ok", "pending", message(), null, 0);
      insert(db, "mail:bad", "pending", message(), null, 0);
      insert(db, "mail:unk", "unknown", null);
      insert(db, "mail:no", "not_delivered", null, "no");
      insert(db, "mail:old", "delivered", null, "not json");
    }, { ends: { "mail:ok": "delivered", "mail:bad": "delivery_failed" } });
  });

  test("an exchange account and a CLI that is not there", async () => {
    await scenario([
      { do: "start", key: "mail:x" }, { do: "start", key: "mail:gone" },
      { do: "send", key: "mail:x", account: { ...account, transport: "exchange" }, message: message({ cc: "c@x.test" }) },
      { do: "send", key: "mail:gone", account: { ...account, cli: join(root, "no-such-cli") }, message: message() },
    ], [{}], (db) => (insert(db, "mail:x", "pending", message(), null, 0), insert(db, "mail:gone", "pending", message(), null, 0)), { ends: { "mail:x": "delivered", "mail:gone": "delivery_failed" } });
  });

  for (const [name, replies, end] of [
    ["found", [{ sleep: true }, ...found], "delivered"],
    ["absent, sent again", [{ sleep: true }, { out: "{}" }, { out: '{"id":"g2"}' }], "delivered"],
    ["cut twice", [{ sleep: true }, { out: "{}" }, { sleep: true }, { out: "{}" }], "unknown"],
    ["search keeps failing", [{ sleep: true }, { code: 1 }, { code: 1 }, { code: 1 }], "unknown"],
    ["ambiguous", [{ sleep: true }, found[0]!, { out: JSON.stringify({ payload: {} }) }], "unknown"],
  ] as Array<[string, Reply[], string]>) {
    test(`cut at the deadline: ${name}`, async () => {
      await scenario([{ do: "start", key: "mail:cut" }, { do: "send", key: "mail:cut", account, message: message() }, { do: "drain" }, { do: "known", key: "mail:cut" }], replies,
        (db) => insert(db, "mail:cut", "pending", message(), null, 0), { cliTimeoutMs: 500, ends: { "mail:cut": end } });
    }, 30_000);
  }

  test("a cut left by the last process is checked at boot", async () => {
    await scenario([{ do: "drain" }], found, (db) => (insert(db, "mail:boot", "delivering", message()), insert(db, "mail:done", "unknown", message({ settled: "x" }))), { ends: { "mail:boot": "delivered", "mail:done": "unknown" } });
    await scenario([{ do: "drain" }], [], (db) => insert(db, "mail:acct", "delivering", message({ account: "gone" })));
  });

  test("a yes or a no with nobody waiting", async () => {
    await scenario([
      { do: "thread", askId: "q1", text: " conferma " }, { do: "drain" }, { do: "thread", askId: "q1", text: "Conferma" },
      { do: "thread", askId: "q2", text: "no thanks" }, { do: "thread", askId: "missing", text: "Conferma" }, { do: "thread", text: "Conferma" },
      { do: "thread", askId: "q3", text: "Conferma" },
      { do: "chat", sessionKey: "s1", toolCallId: "t1", questions: ["Send? (abc)"], text: "" },
      { do: "chat", sessionKey: "s1", toolCallId: "t1", questions: ["Send? (zzz)"], text: "Conferma" },
      { do: "chat", sessionKey: "s1", toolCallId: "none", questions: [], text: "Conferma" },
      { do: "chat", sessionKey: "s1", toolCallId: "t1", questions: ["Send? (abc)"], text: "Conferma" }, { do: "drain" },
      { do: "chat", sessionKey: "s1", toolCallId: "t1", questions: ["Send? (abc)"], text: "Conferma" },
    ], [{ out: '{"id":"g1"}' }, { out: '{"id":"g2"}' }], (db) => {
      insert(db, "mail:a", "pending", message({ askId: "q1" }), null, 0);
      insert(db, "mail:b", "pending", message({ askId: "q2" }), null, 0);
      insert(db, "mail:c", "pending", message({ askId: "q3", account: "gone" }), null, 0);
      insert(db, "mail:d", "pending", message({ toolCallId: "t1", digest: "abc" }), null, 0);
    }, { ends: { "mail:a": "delivered", "mail:b": "not_delivered", "mail:c": "not_delivered", "mail:d": "delivered" } });
  });
});
