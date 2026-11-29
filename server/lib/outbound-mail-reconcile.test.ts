/**
 * THE SENT-FOLDER CHECK OF A CUT MAIL, on fake CLI answers: what counts as
 * found, absent, ambiguous, unproven and failed. The road that acts on the
 * verdict (send again, record, tell the card) is in `outbound-mail-ledger.test.ts`.
 * @covers LOSSLESS-08
 */
import { describe, expect, test } from "bun:test";
import type { MailAccount } from "./outbound-config";
import type { MailPayload } from "./outbound-mail-ledger";
import { addressesOf, gmailSentQuery, normalizeBody, parseGmailPlainBodies, reconcileMail, type OtherSentMail, type SearchRun } from "./outbound-mail-reconcile";

const GMAIL: MailAccount = { name: "first", address: "first@example.test", transport: "default", cli: "gws" };
const EXCHANGE: MailAccount = { name: "second", address: "second@example.test", transport: "exchange", cli: "edm" };
const CREATED = Date.parse("2026-11-28T10:00:00.000Z");
const PAYLOAD: MailPayload = {
  sessionKey: "topic:abcd1234", account: "first", to: "Someone <someone@example.test>, other@example.test",
  subject: "Quote  for\tNovember", body: "Hello,\nthe quote is attached.\n", frozen: { dir: "", files: [] },
};

const ok = (stdout: unknown): SearchRun => ({ exitCode: 0, stdout: typeof stdout === "string" ? stdout : JSON.stringify(stdout), stderr: "", timedOut: false });
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
/** A Gmail Message resource as `format: full` returns it, with the text nested and an attachment beside it. */
const message = (id: string, text: string) => ({
  id,
  payload: {
    mimeType: "multipart/mixed",
    parts: [
      { mimeType: "multipart/alternative", parts: [{ mimeType: "text/plain", body: { data: b64(text) } }, { mimeType: "text/html", body: { data: b64(`<p>${text}</p>`) } }] },
      { mimeType: "application/pdf", filename: "quote.pdf", body: { attachmentId: "att-1" } },
    ],
  },
});

/** A fake CLI keyed on the verb of the argv; records every call. */
function fakeRun(answers: { search?: SearchRun; get?: Record<string, SearchRun> }) {
  const calls: string[][] = [];
  const run = async (argv: string[]): Promise<SearchRun> => {
    calls.push(argv);
    if (argv.includes("+triage") || argv[0] === "mail_search") return answers.search ?? ok({ messages: [] });
    if (argv.includes("get") || argv[0] === "mail_read") {
      const parsed = JSON.parse(argv[argv.length - 1]) as { id?: string; uid?: number };
      return answers.get?.[String(parsed.id ?? parsed.uid)] ?? { exitCode: 1, stdout: "", stderr: "not found", timedOut: false };
    }
    throw new Error(`unexpected argv ${argv.join(" ")}`);
  };
  return { calls, run };
}

const input = (account: MailAccount, run: (argv: string[]) => Promise<SearchRun>, others: OtherSentMail[] = []) =>
  ({ account, payload: PAYLOAD, createdAtMs: CREATED, others, run });

/** Another delivered row of Topics, asked `askedMinutes` after this question (negative: before). */
const other = (askedMinutes: number, over: Partial<OtherSentMail> = {}): OtherSentMail => ({
  account: "first", to: PAYLOAD.to, subject: PAYLOAD.subject,
  createdAtMs: CREATED + askedMinutes * 60_000, deliveredAtMs: CREATED + 60_000, ...over,
});

describe("Gmail: recipients, subject, time and text", () => {
  test("the query names every recipient, the sent folder and the time of the question minus five minutes", () => {
    expect(gmailSentQuery(PAYLOAD, CREATED)).toBe(`in:sent to:someone@example.test to:other@example.test after:${(CREATED - 300_000) / 1000}`);
  });

  test("an apostrophe in the local part is part of the address", () => {
    expect(addressesOf("O'Brien <o'brien@example.test>, al@example.test")).toEqual(["o'brien@example.test", "al@example.test"]);
    expect(gmailSentQuery({ to: "o'brien@example.test" }, CREATED)).toStartWith("in:sent to:o'brien@example.test after:");
  });

  test("same subject and same text: found, with the Gmail id", async () => {
    const fake = fakeRun({
      search: ok({ messages: [{ id: "g-1", from: "first@example.test", subject: "Quote for November", date: "x" }] }),
      get: { "g-1": ok(message("g-1", "Hello,\r\nthe quote is attached.  \r\n")) },
    });
    expect(await reconcileMail(input(GMAIL, fake.run))).toEqual({ kind: "found", id: "g-1" });
    expect(fake.calls.every((argv) => !argv.includes("+send"))).toBe(true);
  });

  test("nothing in Sent: absent", async () => {
    expect(await reconcileMail(input(GMAIL, fakeRun({ search: ok({ resultSizeEstimate: 0 }) }).run))).toEqual({ kind: "absent" });
  });

  test("same subject, other text: ambiguous", async () => {
    const fake = fakeRun({
      search: ok({ messages: [{ id: "g-2", subject: "Quote for November" }] }),
      get: { "g-2": ok(message("g-2", "Hello, a different quote.")) },
    });
    expect(await reconcileMail(input(GMAIL, fake.run))).toEqual({ kind: "ambiguous", ids: ["g-2"], why: "other-text" });
  });

  test("a same-subject mail recorded on a row asked BEFORE this one is that row's: not a candidate", async () => {
    const fake = fakeRun({ search: ok({ messages: [{ id: "g-3", subject: "Quote for November" }] }) });
    expect(await reconcileMail(input(GMAIL, fake.run, [other(-60, { messageId: "g-3" })]))).toEqual({ kind: "absent" });
    expect(fake.calls).toHaveLength(1);
  });

  test("a same-subject mail recorded on a row asked AFTER this one (asked again during the wait): ambiguous, never absent", async () => {
    const fake = fakeRun({ search: ok({ messages: [{ id: "g-b", subject: "Quote for November" }] }) });
    expect(await reconcileMail(input(GMAIL, fake.run, [other(2, { messageId: "g-b" })]))).toEqual({ kind: "ambiguous", ids: ["g-b"], why: "other-row" });
    // Its text is that row's to know: nothing is read.
    expect(fake.calls).toHaveLength(1);
  });

  test("a read that fails: failed, never absent", async () => {
    const fake = fakeRun({ search: ok({ messages: [{ id: "g-4", subject: "Quote for November" }] }) });
    expect((await reconcileMail(input(GMAIL, fake.run))).kind).toBe("failed");
  });

  test("malformed search output: failed, never absent", async () => {
    for (const stdout of ["Using keyring backend: keyring", '{"messages": "none"}', '{"messages":[{"subject":"no id"}]}', "{broken"]) {
      expect((await reconcileMail(input(GMAIL, fakeRun({ search: ok(stdout) }).run))).kind).toBe("failed");
    }
  });

  test("a search that exits non-zero or times out: failed", async () => {
    expect((await reconcileMail(input(GMAIL, fakeRun({ search: { exitCode: 2, stdout: "", stderr: "auth", timedOut: false } }).run))).kind).toBe("failed");
    expect((await reconcileMail(input(GMAIL, fakeRun({ search: { exitCode: null, stdout: "", stderr: "", timedOut: true } }).run))).kind).toBe("failed");
  });

  test("a full page of other mails: unproven, the list may be cut", async () => {
    const messages = Array.from({ length: 50 }, (_, i) => ({ id: `o-${i}`, subject: `Other ${i}` }));
    expect((await reconcileMail(input(GMAIL, fakeRun({ search: ok({ messages }) }).run))).kind).toBe("unproven");
  });

  test("a get that is not a Message resource: failed", async () => {
    const fake = fakeRun({ search: ok({ messages: [{ id: "g-5", subject: "Quote for November" }] }), get: { "g-5": ok({ id: "g-5" }) } });
    expect((await reconcileMail(input(GMAIL, fake.run))).kind).toBe("failed");
  });

  test("the body parser walks nested parts and decodes base64url; the normaliser drops CR and trailing blanks", () => {
    expect(parseGmailPlainBodies(JSON.stringify(message("x", "a\r\nb  ")))).toEqual(["a\r\nb  "]);
    expect(normalizeBody("a\r\nb  \r\n\r\n")).toBe("a\nb");
  });
});

describe("Exchange: found proves it left, missing proves nothing", () => {
  const row = (over: Record<string, unknown> = {}) => ({
    uid: 41, seq: 3, date: "2026-11-28T10:01:00.000Z", from: "second@example.test",
    to: "Someone <SOMEONE@example.test>, other@example.test", cc: "", subject: "Quote for November", seen: true, flagged: false, ...over,
  });
  const read = (text: string) => ok({ uid: 41, subject: "Quote for November", to: "", text, attachments: [] });
  const exchangeOther = (over: Partial<OtherSentMail> = {}) => other(-60, { account: "second", messageId: "<a1@mail.example.test>", ...over });

  test("subject, every recipient, a date after the question and the same text: found(uid)", async () => {
    const fake = fakeRun({ search: ok([row()]), get: { "41": read("Hello,\r\nthe quote is attached.\r\n") } });
    expect(await reconcileMail(input(EXCHANGE, fake.run))).toEqual({ kind: "found", id: "41" });
    expect(fake.calls[0][0]).toBe("mail_search");
    expect(JSON.parse(fake.calls[0][1])).toMatchObject({ folder: "Sent Items", subject: PAYLOAD.subject, limit: 100 });
    expect(fake.calls[1]).toEqual(["mail_read", JSON.stringify({ folder: "Sent Items", uid: 41 })]);
  });

  test("the same subject to the same people with another text: ambiguous, not found", async () => {
    const fake = fakeRun({ search: ok([row()]), get: { "41": read("A corrected quote.") } });
    expect(await reconcileMail(input(EXCHANGE, fake.run))).toEqual({ kind: "ambiguous", ids: ["41"], why: "other-text" });
  });

  test("a copy another delivered row of Topics may own (its id is an SMTP Message-ID, not a uid): ambiguous, not found", async () => {
    const fake = fakeRun({ search: ok([row()]), get: { "41": read(PAYLOAD.body) } });
    expect(await reconcileMail(input(EXCHANGE, fake.run, [exchangeOther()]))).toEqual({ kind: "ambiguous", ids: ["41"], why: "other-row" });
    // A row of another account, another subject or delivered before the window is no contest.
    for (const o of [exchangeOther({ account: "first" }), exchangeOther({ subject: "Other" }), exchangeOther({ deliveredAtMs: CREATED - 3_600_000 })]) {
      expect((await reconcileMail(input(EXCHANGE, fakeRun({ search: ok([row()]), get: { "41": read(PAYLOAD.body) } }).run, [o]))).kind).toBe("found");
    }
  });

  test("missing, older than the question, one recipient short, or a lookalike address: unproven, never absent", async () => {
    const lookalike = row({ to: "Someone <someone@example.test>, brother@example.test" });
    for (const rows of [[], [row({ date: "2026-11-27T10:00:00.000Z" })], [row({ to: "someone@example.test" })], [lookalike]]) {
      expect((await reconcileMail(input(EXCHANGE, fakeRun({ search: ok(rows), get: { "41": read(PAYLOAD.body) } }).run))).kind).toBe("unproven");
    }
  });

  test("a read that fails or is not a mail_read answer: failed", async () => {
    expect((await reconcileMail(input(EXCHANGE, fakeRun({ search: ok([row()]) }).run))).kind).toBe("failed");
    expect((await reconcileMail(input(EXCHANGE, fakeRun({ search: ok([row()]), get: { "41": ok({ uid: 41 }) } }).run))).kind).toBe("failed");
  });

  test("malformed output: failed", async () => {
    expect((await reconcileMail(input(EXCHANGE, fakeRun({ search: ok('{"error":"x"}') }).run))).kind).toBe("failed");
    expect((await reconcileMail(input(EXCHANGE, fakeRun({ search: ok("[1]") }).run))).kind).toBe("failed");
  });
});
