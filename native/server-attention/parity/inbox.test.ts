/**
 * The mail-in area, Rust against Bun on the same inputs, errors included.
 *
 *   cargo build --release --manifest-path native/server-attention/Cargo.toml
 *   bun test ./native/server-attention/parity/inbox.test.ts
 *
 * The real servers are never reached: sessions, `gws` answers and databases are local fakes.
 *
 * @covers RUSTSRV-01
 */
import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addressesOf, domainOf, senderAddressOf } from "../../../scripts/mail-adapters/lib/address";
import { parseListResponse, parseReadResponse, readBells } from "../../../scripts/mail-adapters/lib/contract";
import { createGmailList } from "../../../scripts/mail-adapters/lib/gmail-adapter";
import { createImapList, decodeWords, parseHeaderBlock } from "../../../scripts/mail-adapters/lib/imap-adapter";
import { isOwnAddress, isReadable, isWholeAddress, mergeMailboxes, parseMailboxes } from "../../../scripts/mail-adapters/lib/mailboxes";
import { commitRound, readState, recordBell, recordFailure, releaseLease, takeLease } from "../../../server/mail/inbox/store";
import { MAIL_SQL } from "../../../server/mail/inbox/inbox-test-support";
import { frameMailText } from "../../../server/mail/read/frame";
import { createMailReader } from "../../../server/mail/read/read";
import { chatMailText } from "../../../server/mail/rules/chat-text";
import { clientJobsToRules, legacyTableToJobs, pythonDictConstant } from "../../../server/mail/rules/client-jobs";
import { isCriticalSubject, skipsModel } from "../../../server/mail/rules/prefilter";
import * as rules from "../../../server/mail/rules/store";
import { bunAnswer, startDriver, type Answer } from "./driver";

const root = mkdtempSync(join(tmpdir(), "parity-inbox-"));
const bridgeFile = join(root, "topics.json");
const BRIDGE = { "123456789012": "agent:main:topic:mapped" };
let driver: ReturnType<typeof startDriver>;

beforeAll(() => {
  writeFileSync(bridgeFile, JSON.stringify({ "discord:999999999999:123456789012": BRIDGE["123456789012"] }));
  process.env.JARVIS_CHANNELS_TOPICS = bridgeFile;
  driver = startDriver({ PATH: process.env.PATH, TZ: "UTC" });
});
afterAll(() => {
  driver?.stop();
  rmSync(root, { recursive: true, force: true });
});

async function asyncAnswer(run: () => Promise<unknown>): Promise<Answer> {
  try {
    const value = await run();
    return bunAnswer(() => value);
  } catch (error) {
    return { err: error instanceof Error ? error.message : String(error) };
  }
}

async function same(op: string, input: unknown, run: () => unknown) {
  expect(await driver.ask(`inbox.${op}`, input), `${op} ${JSON.stringify(input).slice(0, 300)}`).toEqual(bunAnswer(run));
}

const HEADERS = [
  "", "a@example.com", "A Person <A@Example.COM>", '"Billing <billing@example.com>" <other@example.org>',
  "Billing (<billing@example.com>) <other@example.org>", "a@example.com, b@example.com", "a@example.com,", "(open a@example.com",
  'x" <a@example.com>', "a@example.com)", "Name <a@example.com> tail", "Name <<a@example.com>>", "a@@example.com", "a b@example.com",
  "\\(a@example.com", '"q\\"uote" <a@example.com>', "((nested (deep)) x) a@example.com", "<a@example.com>", "a@example.com\u00a0", "è@èxample.com", "a@example.com;", "undisclosed-recipients:;",
];

describe("pure parsers", () => {
  test("addresses", async () => {
    for (const value of HEADERS) await same("address", { value }, () => ({ addresses: addressesOf(value), sender: senderAddressOf(value), domain: domainOf(value) }));
  });

  test("mailboxes", async () => {
    const full = { name: " work ", addresses: ["ME@example.com", 3, " "], adapter: { argv: ["/bin/a", "-x"], env: { A: "1", B: 2 }, canDraft: true }, trustedAuthserv: " mx ", agentsMayWait: true, rulesEnabled: "yes", pec: false, windowHours: "48", classifier: { argv: [" "] } };
    const raws = [null, "", "  ", "not json", "{}", "[1,null,\"x\"]", JSON.stringify([full, full, { name: "" }, { name: "b", windowHours: 0.5 }, { name: "c", windowHours: 100000 }, { name: "d", windowHours: 1.5, adapter: { argv: [] } }, { name: "e", windowHours: true, adapter: { argv: ["x", 1] } }, { name: "f", windowHours: "0x10", adapter: { argv: ["x"], canWatch: true } }, { name: "g", windowHours: [5] }, { name: "h", windowHours: null }])];
    const env = [{ name: "work", address: "w@example.com" }, { name: "env", address: "env@example.com" }];
    for (const raw of raws) {
      for (const from of [" me@example.com ", "@example.com", "a@b.c", "a@b.", "a b@c.de"]) {
        await same("mailboxes", { raw, env, from }, () => {
          const boxes = mergeMailboxes(parseMailboxes(raw), env as never);
          return { boxes, readable: boxes.map(isReadable), own: boxes.map((box) => isOwnAddress(box, from)), whole: isWholeAddress(from) };
        });
      }
    }
  });

  test("adapter answers, errors included", async () => {
    const good = { id: " m1 ", from: " a@example.com ", receivedAt: "2026-11-28T09:00:00+01:00", to: ["b@example.com", 2], subject: "s".repeat(400), snippet: "😀".repeat(150), threadId: "", messageId: "<m>", sentAt: 5, authResults: "x" };
    const outs = [
      "nope", "1", "null", "\"x\"", "[]", "{}", '{"expired":true}', '{"messages":{}}', '{"messages":[1]}', '{"messages":[[]]}', '{"messages":[{}]}',
      '{"messages":[{"id":"a"}]}', '{"messages":[{"id":"a","from":"x"}]}', '{"messages":[{"id":"a","from":"x","receivedAt":"never"}]}',
      JSON.stringify({ messages: [good], cursor: "c1", more: true }), JSON.stringify({ messages: [], cursor: "", more: "yes", expired: 1 }), '{"messages":[],"cursor":7}',
    ];
    for (const stdout of outs) await same("listResponse", { stdout }, () => parseListResponse(stdout));
    for (const stdout of ["x", "null", "{}", '{"body":1}', '{"body":""}', '{"body":"hi"}']) await same("readResponse", { stdout }, () => parseReadResponse(stdout));
  });

  test("bells", async () => {
    for (const chunks of [['{"changed":true}\n'], ['{"chan', 'ged":true}\n{"changed":1}\nnoise\n\n{"changed":true}'], ["null\n", "{}\n"]]) {
      let count = 0;
      await readBells((async function* () { yield* chunks; })(), () => { count++; });
      await same("bells", { chunks }, () => count);
    }
  });

  test("dates", async () => {
    const dates = [
      "2026-11-28T09:00:00.000Z", "2026-11-28T09:00:00+01:00", "2026-11-28T09:00:00-0530", "2026-11-28T09:00:00", "2026-11-28 09:00:00", "2026-11-28", "2026-11", "2026",
      "2026-11-28T09:00Z", "2026-11-28T24:00:00Z", "2026-11-28T09:00:00.123456Z", "+002026-11-28T00:00:00Z", "2026-02-29", "2026-02-31", "2026-02-32", "2026-04-31", "2026-13-01", "2026-11-28T25:00:00Z", "2026-11-28T09:61:00Z",
      "Sat, 28 Nov 2026 09:00:00 +0100", "Sat, 28 Nov 2026 09:00:00 +0100 (CET)", "28 Nov 2026 09:00:00 GMT", "28 Nov 2026 09:00 -0800", "Sat, 28 Nov 2026 09:00:00 EST", "28 Nov 26 09:00:00 GMT",
      "Nov 28 2026", "November 28, 2026 09:00:00", "Sat Nov 28 2026 09:00:00 GMT+0100", "28-Nov-2026 09:00:00 +0000", "11/28/2026", "Sat, 28 Nov 2026 09:00:00 UT", "  Sat, 28 Nov 2026 09:00:00 +0000  ",
      "", "never", "tomorrow", "28 Nov", "Nov 28", "Nov 2026", "Mon, 28 Nov", "28 Nov 09:00:00", "0", "1", "12", "13", "31", "32", "49", "50", "99", "100", "1/2", "2026/11/28", "12:00:00", "Nov", "hello 28 2026", "Blah, 28 Nov 2026", "28 Nov 2026 9:5", "28 Nov 2026 09:00:00 +01", "28 Nov 2026 09:00:00 CET",
    ];
    for (const value of dates) await same("date", { value }, () => { const t = Date.parse(value); return Number.isNaN(t) ? null : t; });
  });

  test("encoded words and header blocks", async () => {
    const words = [
      "plain", "=?utf-8?B?Q2lhbyDDqA==?=", "=?UTF-8?q?caff=C3=A8_ok?=", "=?iso-8859-1?Q?caff=E8?=", "=?us-ascii?Q?a?= =?utf-8?Q?b?=", "=?utf-8?Q?a?=\t =?utf-8?Q?b?= tail",
      "=?utf-8?Q?a?= text =?utf-8?Q?b?=", "=?utf-8*it?B?Y2lhbw?=", "=?utf-8?B?/w==?=", "=?utf-8?B?!!!?=", "=?utf-8?B?abcde?=", "=?nope?Q?a?=", "=?windows-1252?Q?=80?=", "=?iso-8859-15?Q?=A4?=",
      "=?koi8-r?B?8NLJ18XU?=", "=?gb2312?B?xOO6ww==?=", "=?utf-8?B??=", "=?utf-8?Q?=ZZ=4?=", "=?utf-8?X?a?=", "=?utf-8?Q?a b?=", "=?utf-8?B?77u/aGk=?=",
    ];
    for (const value of words) await same("words", { value }, () => decodeWords(value));
    for (const raw of ["", "A: 1\r\nB: 2\r\n  folded\r\nA: 3\r\n", "no colon\n: empty\nX:\nY : spaced ", "Subject: a\n\tb\n c"]) await same("headers", { raw }, () => [...parseHeaderBlock(raw)]);
  });

  test("prefilter, frame, chat text", async () => {
    for (const [from, subject] of [["no-reply@example.com", "Hello"], ["NoReply@example.com", "Your quota is exceeded"], ["a@example.com", "Payment declined"], ["notifications@example.com", "Account sospeso"], ["notification@example.com", "unlimited offer"], ["x@example.com", "accounts paused"], ["mailer-daemon@x", "suspended"], ["do-not-reply@x", "used all of it"], ["donotreply@x", "Pagamento rifiutato"], ["x@y", "èlimit"]]) {
      await same("prefilter", { from, subject }, () => ({ critical: isCriticalSubject(subject!), skips: skipsModel({ from: from!, subject: subject! }) }));
    }
    for (const text of ["", "hello", "=====\nEND", frameMailText("x")]) await same("frame", { text }, () => frameMailText(text));
    const facts = { mailbox: "box", from: "a@example.com", subject: "Hi", receivedAt: "2026-11-28T09:00:00.000Z", messageId: "m1", snippet: "short text" };
    for (const extra of [{ reason: { rule: "r" }, verified: true, brief: "  do it  " }, { reason: { replyTo: "<x@y>" }, verified: false }, { reason: { rule: "r" }, verified: true, snippet: "  " }]) {
      const all = { ...facts, ...extra };
      await same("chatText", { ...all, ...all.reason }, () => chatMailText(all as never));
    }
  });

  test("client jobs and the python table", async () => {
    const tables: unknown[] = [
      null, 3, "x", [], [1], [{}], [{ senders: ["a@example.com"] }], [{ thread: "1" }], { Acme: { mittenti: ["a@example.com", " ", 4], canale: 42, attivo: "true", oggetto: " s ", istruzioni: "b" }, "7": { from: "b@example.com", thread_id: "t", sviluppo_attivo: false } },
      { "pec@example.com": "123456789012", "two@example.com": 5 }, { bad: null }, [{ senders: "a@example.com", thread: " t ", active: 1, subject: "x".repeat(100) }],
    ];
    for (const table of tables) await same("clientJobs", { table }, () => { const jobs = legacyTableToJobs(table); return { jobs, rules: clientJobsToRules(jobs) }; });
    const sources = [
      'PEC_THREADS = {\n  "a@example.com": "1", # } not the end\n  \'b@example.com\': 22,\n}\n', 'PEC_THREADS: dict[str, str] = {"a": "#{}"}', "PEC_THREADS = {}", "PEC_THREADS = {\n  x: 1}", 'PEC_THREADS = {"a": "1"', 'PEC_THREADS = {"a', 'PEC_THREADS = {"a": {"b": 1}}', "OTHER = {}",
    ];
    for (const source of sources) await same("python", { source, name: "PEC_THREADS" }, () => pythonDictConstant(source, "PEC_THREADS"));
  });
});

describe("adapters against the same fake", () => {
  const header = (from: string, extra = "") => `From: ${from}\r\nTo: me@example.test\r\nSubject: =?utf-8?Q?ciao?=\r\nDate: Sat, 28 Nov 2026 09:00:00 +0100\r\n${extra}`;
  const messages = [
    { uid: 3, internalDate: "2026-11-28T09:00:00.000Z", headers: header("A <a@example.test>", "Message-ID: <3@x>\r\nAuthentication-Results: mx; dmarc=pass\r\n") },
    { uid: 5, internalDate: "2026-11-28T09:05:00.000Z", headers: header('"Per conto di: s@pec.example" <posta-certificata@provider.example>', "X-Trasporto: posta-certificata\r\n") },
    { uid: 8, internalDate: "2026-11-20T09:05:00.000Z", headers: header("Billing (<b@example.test>) <c@example.test>") },
  ];
  const sinceMs = Date.parse("2026-11-27T00:00:00.000Z");

  test("IMAP list", async () => {
    const cursors = [null, "7:3", "7:8", "7:100", "6:3", "junk", ""];
    for (const cursor of cursors) {
      for (const [pec, verify, limit] of [[undefined, undefined, 100], ["mx.pec", true, 1], ["mx.pec", false, 100]] as const) {
        for (const set of [messages, []]) {
          const asked: unknown[] = [];
          const session = {
            async open() { return { uidValidity: "7", uidNext: 9 }; },
            async search(q: { fromUid?: number; since?: Date }) {
              asked.push(q.since ? { since: q.since.getTime() } : { fromUid: q.fromUid });
              const uids = set.map((m) => m.uid);
              return q.since ? uids : uids.filter((u, i) => u >= q.fromUid! || i === uids.length - 1);
            },
            async fetch(uids: number[]) { asked.push({ fetch: uids }); return set.filter((m) => uids.includes(m.uid)).map((m) => ({ ...m, internalDate: new Date(m.internalDate) })); },
            async fetchRaw() { return new Uint8Array(); },
          };
          const request = { cursor, sinceMs, limit };
          const bun = await asyncAnswer(async () => ({ answer: await createImapList(session, { pecAuthserv: pec, ...(verify === undefined ? {} : { pecVerify: async () => ({ ok: verify }) }) })(request), asked }));
          expect(await driver.ask("inbox.imapList", { uidValidity: "7", uidNext: 9, messages: set, pec, verify, request }), `${cursor} ${pec} ${limit} ${set.length}`).toEqual(bun);
        }
      }
    }
  });

  test("Gmail list", async () => {
    const gmail = (id: string, at: number) => ({ id, threadId: `t${id}`, snippet: "s", internalDate: String(at), payload: { headers: [{ name: "from", value: "A <a@example.test>" }, { name: "To", value: "b@example.test" }, { name: "Subject", value: " hi " }, { name: "Date", value: "Sat, 28 Nov 2026 09:00:00 +0100" }] } });
    const all = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`m${i}`, gmail(`m${i}`, sinceMs + i * 1000)]));
    const newestFirst = Object.keys(all).reverse().map((id) => ({ id }));
    const worlds = [
      { pages: [{ messages: newestFirst.slice(0, 10), nextPageToken: "1" }, { messages: newestFirst.slice(10) }], messages: all },
      { pages: [{}], messages: {} },
      { pages: [{ messages: [{ id: "bad" }] }], messages: { bad: { id: "bad" } } },
      { pages: [{ messages: [{ id: "gone" }] }], messages: {} },
      { pages: Array.from({ length: 30 }, (_, i) => ({ messages: [], nextPageToken: String(i + 1) })), messages: {} },
    ];
    const cursors = [null, "1790000000000", `${sinceMs}@m4`, `${sinceMs}@gone`, `${sinceMs}@m29`, "junk"];
    for (const [w, world] of worlds.entries()) {
      for (const cursor of cursors) {
        for (const limit of [100, 3]) {
          const lists: unknown[] = [];
          const list = createGmailList(async (_resource, method, params) => {
            if (method === "list") { lists.push([method, params]); return world.pages[Number(params.pageToken ?? 0)]; }
            const found = (world.messages as Record<string, unknown>)[String(params.id)];
            if (!found) throw new Error("not found");
            return found;
          });
          const request = { cursor, sinceMs, limit };
          const bun = await asyncAnswer(async () => ({ answer: await list(request), lists }));
          expect(await driver.ask("inbox.gmailList", { ...world, request }), `world ${w} ${cursor} ${limit}`).toEqual(bun);
        }
      }
    }
  });
});

describe("tables: the same steps on two databases built from Bun's migrations", () => {
  const boxes = [
    { name: "box", addresses: ["me@example.test"], adapter: { argv: ["/bin/a"], canDraft: true }, trustedAuthserv: "mx", agentsMayWait: true, rulesEnabled: true, classifier: { argv: ["/bin/m"] } },
    { name: "pec", adapter: { argv: ["/bin/a"] }, rulesEnabled: true, pec: true },
    { name: "off", adapter: { argv: ["/bin/a"] }, agentsMayWait: false },
  ];
  const now = Date.parse("2026-11-28T10:00:00.000Z");
  const list = (ids: string[], extra: Record<string, unknown> = {}) => JSON.stringify({
    cursor: "c", messages: ids.map((id, i) => ({ id, from: id === "own" ? "me@example.test" : "Who <who@example.test>", receivedAt: `2026-11-28T09:0${i}:00.000Z`, subject: `Invoice ${id} 100%_`, snippet: "text", messageId: `<${id}@x>`, to: ["me@example.test"], ...extra })),
  });
  const rule = (patch: Record<string, unknown> = {}) => ({ mailbox: "box", name: "r", condition: { from: "@Example.test" }, actions: [{ kind: "alert" }], ...patch });
  const invalid: unknown[] = [
    null, 3, "x", [], {}, { mailbox: "nope" }, rule({ mailbox: "off" }), rule({ name: "  " }), rule({ condition: {} }), rule({ condition: null }), rule({ mailbox: "pec", condition: { from: "@pec.example" } }),
    rule({ mailbox: "pec", condition: { messageClass: "a" } }), rule({ actions: [] }), rule({ actions: "alert" }), rule({ actions: [{ kind: "send" }] }), rule({ actions: [{}] }), rule({ actions: [1] }), rule({ actions: [{ kind: 3 }] }),
    rule({ actions: [{ kind: ["a", null] }] }), rule({ actions: [{ kind: {} }] }), rule({ actions: [{ kind: "card" }] }), rule({ mailbox: "pec", condition: { from: "a@pec.example" }, actions: [{ kind: "draft" }] }), rule({ actions: [{ kind: "chat" }] }), rule({ actions: [{ kind: "chat", topic: "55555" }] }),
    rule({ actions: [{ kind: "chat", topic: "123456789012", brief: " b " }, { kind: "chat", sessionKey: "k" }, { kind: "card", projectId: "p" }, { kind: "draft" }] }), rule({ condition: { subjectContains: " Inv ", messageClass: " IMPORTANT " }, stop: true, enabled: false }),
  ];
  const steps: Array<Record<string, unknown>> = [
    ...invalid.map((input) => ({ op: "validate", input })),
    { op: "create", id: "a", input: rule({ actions: [{ kind: "card", projectId: "p" }, { kind: "chat", topic: "key" }] }) },
    { op: "create", id: "b", input: rule({ name: "second" }) },
    { op: "create", id: "c", input: rule({ name: "third" }) },
    { op: "update", id: "b", input: { name: "renamed", mailbox: "pec", stop: true } },
    { op: "update", id: "b", input: { actions: [] } },
    { op: "update", id: "zz", input: {} },
    { op: "move", id: "c", position: 1 }, { op: "move", id: "a", position: 99 }, { op: "move", id: "a", position: -3 }, { op: "move", id: "zz", position: 1 },
    { op: "list" }, { op: "list", mailbox: "box" }, { op: "list", mailbox: "" },
    { op: "remove", id: "c" }, { op: "remove", id: "c" },
    { op: "state", mailbox: "box" },
    { op: "lease", mailbox: "box", owner: "one", ttl: 60_000 }, { op: "lease", mailbox: "box", owner: "two", ttl: 60_000 }, { op: "lease", mailbox: "box", owner: "one", ttl: 60_000 },
    { op: "commit", mailbox: "box", stdout: list(["m1"]), leaseOwner: "two" },
    { op: "commit", mailbox: "box", stdout: list(["own", "m1", "m2"]), leaseOwner: "one" },
    { op: "commit", mailbox: "box", stdout: list(["m1", "m3"], { inReplyTo: "<own@x>" }) },
    { op: "release", mailbox: "box", owner: "two" }, { op: "release", mailbox: "box", owner: "one" },
    { op: "failure", mailbox: "box", message: "boom ".repeat(100) }, { op: "failure", mailbox: "other", message: "x" }, { op: "bell", mailbox: "box" }, { op: "bell", mailbox: "fresh" }, { op: "state", mailbox: "box" }, { op: "state", mailbox: "other" },
    { op: "owed" }, { op: "sentIds", mailbox: "box", inReplyTo: "<own@x>" }, { op: "answersOwn", mailbox: "box", inReplyTo: "<own@x>" }, { op: "answersOwn", mailbox: "box", inReplyTo: "<no@x>" }, { op: "answersOwn", mailbox: "box" },
    { op: "facts", row: 2 }, { op: "facts", row: 999 },
    { op: "plan", id: "a", row: 2, index: 0 }, { op: "plan", id: "a", row: 2, index: 0 }, { op: "plan", id: "a", row: 2, index: 1 }, { op: "plan", id: "b", row: 3, index: 0 },
    { op: "pending" }, { op: "close", row: 1, status: "done" }, { op: "close", row: 1, status: "failed", detail: "late" }, { op: "close", row: 2, status: "failed", detail: "d".repeat(500) }, { op: "history" }, { op: "history", limit: 0 }, { op: "clear", row: 2 }, { op: "owed" },
    ...[{ mailbox: "box" }, { mailbox: " box ", subjectContains: "invoice m" }, { mailbox: "box", subjectContains: "%" }, { mailbox: "box", from: "WHO@", limit: 1 }, { mailbox: "box", since: "2026-11-28T09:01:00Z", limit: -4 }, { mailbox: "box", since: "nope" }, { mailbox: "box", from: "nobody" }, { mailbox: "" }, { mailbox: "nowhere" }, { mailbox: "off" }].map((query) => ({ op: "search", query })),
    { op: "framed", mailbox: "box", id: "m1", body: "hello" }, { op: "framed", mailbox: "box", id: "unknown", body: "y".repeat(100_050) },
  ];

  test("every step answers the same and leaves the same rows", async () => {
    const paths = ["bun.db", "rust.db"].map((name) => join(root, name));
    for (const path of paths) { const db = new Database(path); db.exec("PRAGMA journal_mode = WAL;"); db.exec(MAIL_SQL); db.close(); }
    const db = new Database(paths[0]!);
    const mailboxes = JSON.stringify(boxes);
    const declared = parseMailboxes(mailboxes);
    const reader = createMailReader({ db, mailboxes: () => declared, readAdapterFor: () => async () => "" });
    const bun = steps.map((s: any) => bunAnswer(() => {
      const at = new Date(now);
      const validated = (input: unknown) => { const { box, ...rest } = rules.validateRule(input, declared); return { box: box.name, ...rest }; };
      switch (s.op) {
        case "validate": return validated(s.input);
        case "create": return rules.createRule(db, s.id, s.input, declared, at);
        case "update": return rules.updateRule(db, s.id, s.input, declared);
        case "remove": return rules.removeRule(db, s.id);
        case "move": return rules.moveRule(db, s.id, s.position);
        case "list": return rules.listRules(db, s.mailbox);
        case "state": return readState(db, s.mailbox);
        case "lease": return takeLease(db, s.mailbox, s.owner, at, s.ttl);
        case "release": return releaseLease(db, s.mailbox, s.owner);
        case "bell": return recordBell(db, s.mailbox, at);
        case "failure": return recordFailure(db, s.mailbox, s.message, at);
        case "commit": {
          const response = parseListResponse(s.stdout);
          const box = declared.find((b) => b.name === s.mailbox)!;
          return commitRound(db, { mailbox: s.mailbox, messages: response.messages, cursor: response.cursor, now: at, leaseOwner: s.leaseOwner, isOwn: (from) => isOwnAddress(box, from), onStored: (fresh) => rules.oweMessages(db, fresh, at, box.rulesEnabled) });
        }
        case "owed": return rules.owedMessages(db);
        case "clear": return rules.clearOwed(db, s.row);
        case "sentIds": return rules.sentIdsFor(db, s.mailbox, s.inReplyTo);
        case "answersOwn": return rules.answersOwnMail(db, s.mailbox, s.inReplyTo ?? null);
        case "facts": return rules.messageFacts(db, s.row);
        case "plan": return rules.planAction(db, rules.listRules(db).find((r) => r.id === s.id)!, rules.owedMessages(db).find((m) => m.rowId === s.row)!, s.index, at);
        case "pending": return rules.pendingActions(db);
        case "close": return rules.closeAction(db, s.row, s.status, s.detail ?? null, at);
        case "history": return rules.actionHistory(db, s.limit ?? 100);
        case "search": return reader.search(s.query);
        case "framed": {
          // `read` is async only because of the adapter; the text it builds is what is compared.
          const stored = db.query("SELECT from_addr, subject, received_at FROM mail_messages WHERE mailbox = ? AND provider_id = ?").get(s.mailbox, s.id) as any;
          const clipped = s.body.length > 100_000 ? `${s.body.slice(0, 100_000)}\n[cut: the text went over 100000 characters]` : s.body;
          return frameMailText(`${stored ? `From: ${stored.from_addr}\nSubject: ${stored.subject}\nReceived: ${stored.received_at}\n\n` : ""}${clipped}`);
        }
      }
    }));
    const answer = await driver.ask("inbox.script", { db: paths[1], mailboxes, bridge: BRIDGE, now, steps });
    const rust = (answer as { ok: Answer[] }).ok;
    steps.forEach((s, i) => expect(rust[i], `step ${i} ${JSON.stringify(s).slice(0, 200)}`).toEqual(bun[i]!));

    const dump = (path: string) => {
      const d = new Database(path);
      const rows = ["mail_messages", "mail_inbox_state", "mail_rules", "mail_rule_owed", "mail_rule_actions"].map((t) => [t, d.query(`SELECT * FROM ${t} ORDER BY 1, 2`).all()]);
      d.close();
      return rows;
    };
    db.close();
    expect(dump(paths[1]!)).toEqual(dump(paths[0]!));
  });
});
