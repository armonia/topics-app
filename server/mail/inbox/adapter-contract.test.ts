/**
 * @covers MAIL-01 MAIL-02
 * ONE SERIES OF CHECKS, TWO ADAPTERS: the scripted one and the Gmail reference adapter on recorded
 * `gws` answers (the mail inbox change, track E1: the adapter contract).
 */
import { describe, expect, test } from "bun:test";
import { parseListResponse, type ListAdapter } from "../../../scripts/mail-adapters/lib/contract";
import { createGmailList, type GwsCall } from "../../../scripts/mail-adapters/lib/gmail-adapter";
import { createImapList } from "../../../scripts/mail-adapters/lib/imap-adapter";
import { message, recordedImap, scriptedAdapter, type ImapSeed } from "./inbox-test-support";

const T1 = "2026-11-28T09:00:00.000Z";
const T2 = "2026-11-28T09:10:00.000Z";
const T3 = "2026-11-28T09:20:00.000Z";
const BEFORE_ALL = Date.parse("2026-11-28T00:00:00.000Z");
const AFTER_ALL = Date.parse("2026-11-28T12:00:00.000Z");

/** What the provider holds, as the contract sees it. */
const SEED = [
  message("m1", T1, { from: "sender@example.test", subject: "First" }),
  message("m2", T2, { from: "second@example.test", subject: "Second", inReplyTo: "<m1@example.test>" }),
  message("m3", T3, { from: "third@example.test", subject: "Third" }),
];

// Recorded `gws` answers: the shapes Gmail returns for `messages.list` (two pages) and `messages.get` with format=metadata.
const headers = (from: string, subject: string, id: string, extra: Array<[string, string]> = []) => [
  { name: "From", value: from }, { name: "To", value: "Me <me@example.test>" }, { name: "Subject", value: subject },
  { name: "Message-ID", value: `<${id}@example.test>` }, { name: "Date", value: new Date(id === "m1" ? T1 : id === "m2" ? T2 : T3).toUTCString() },
  { name: "Authentication-Results", value: "mx.example.test; dmarc=pass" }, ...extra.map(([name, value]) => ({ name, value })),
];
const RECORDED: Record<string, unknown> = {
  m1: { id: "m1", threadId: "t-m1", snippet: "Snippet m1", internalDate: String(Date.parse(T1)), payload: { headers: headers("Sender <sender@example.test>", "First", "m1") } },
  m2: { id: "m2", threadId: "t-m2", snippet: "Snippet m2", internalDate: String(Date.parse(T2)), payload: { headers: headers("second@example.test", "Second", "m2", [["In-Reply-To", "<m1@example.test>"]]) } },
  m3: { id: "m3", threadId: "t-m3", snippet: "Snippet m3", internalDate: String(Date.parse(T3)), payload: { headers: headers("Third <THIRD@example.test>", "Third", "m3") } },
};

function recordedGws(): GwsCall {
  return async (_resource, method, params) => {
    if (method === "get") return RECORDED[String(params.id)];
    const after = Number(/after:(\d+)/.exec(String(params.q))?.[1] ?? 0) * 1000;
    const ids = Object.values(RECORDED).filter((m) => Number((m as { internalDate: string }).internalDate) > after).map((m) => (m as { id: string }).id).reverse(); // newest first, like Gmail
    if (!params.pageToken && ids.length > 1) return { messages: [{ id: ids[0] }], nextPageToken: "page-2", resultSizeEstimate: ids.length };
    return { messages: (params.pageToken ? ids.slice(1) : ids).map((id) => ({ id })) };
  };
}

/**
 * Cursor and provider id are opaque to the core: each adapter says which cursor means "after the newest" and "after
 * everything", and which ids it gives the three seeded messages.
 */
interface SuiteShape { newest: string; afterAll: string; ids: string[] }
const TIME_SHAPE: SuiteShape = { newest: String(Date.parse(T3)), afterAll: String(AFTER_ALL), ids: ["m1", "m2", "m3"] };

function contractSuite(name: string, make: () => ListAdapter, shape: SuiteShape = TIME_SHAPE) {
  describe(`adapter contract: ${name}`, () => {
    test("a first list returns every message of the window, oldest first, in contract shape", async () => {
      const response = await make()({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 });
      const checked = parseListResponse(JSON.stringify(response));
      expect(checked.messages.map((item) => item.id)).toEqual(shape.ids);
      expect(checked.messages.map((item) => item.from)).toEqual(["sender@example.test", "second@example.test", "third@example.test"]);
      expect(checked.messages[1]!.inReplyTo).toBe("<m1@example.test>");
      expect(checked.messages[0]!.authResults).toContain("dmarc=pass");
      expect(Date.parse(checked.messages[2]!.receivedAt)).toBe(Date.parse(T3));
    });

    test("the cursor it returns moves to the newest message", async () => {
      const response = await make()({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 });
      expect(response.cursor).toBe(shape.newest);
    });

    test("listing again from that cursor brings nothing new", async () => {
      const adapter = make();
      const first = await adapter({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 });
      const again = await adapter({ cursor: first.cursor, sinceMs: BEFORE_ALL, limit: 100 });
      const known = new Set(first.messages.map((item) => item.id));
      expect(again.messages.every((item) => known.has(item.id))).toBe(true);
      expect(again.cursor).toBe(first.cursor);
    });

    test("an empty window answers no messages and keeps the cursor", async () => {
      const response = await make()({ cursor: null, sinceMs: AFTER_ALL, limit: 100 });
      expect(response.messages).toEqual([]);
      const kept = await make()({ cursor: shape.afterAll, sinceMs: AFTER_ALL, limit: 100 });
      expect(kept.messages).toEqual([]);
      expect(kept.cursor).toBe(shape.afterAll);
    });

    test("a window larger than the limit comes in chunks, oldest first, the cursor moving at every call", async () => {
      const adapter = make();
      const ids: string[] = [];
      const seen: Array<string | null> = [];
      let request = { cursor: null as string | null, sinceMs: BEFORE_ALL, limit: 1 };
      for (let call = 0; call < 10; call++) {
        const response = await adapter(request);
        expect(response.messages.length).toBeLessThanOrEqual(1);
        ids.push(...response.messages.map((item) => item.id));
        seen.push(response.cursor);
        if (!response.more) break;
        request = { ...request, cursor: response.cursor };
      }
      expect(ids).toEqual(shape.ids);
      expect(new Set(seen).size).toBe(3);
      expect(seen[seen.length - 1]).toBe(shape.newest);
    });

    test("no field carries a body", async () => {
      const response = await make()({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 });
      for (const item of response.messages) expect(Object.keys(item)).not.toContain("body");
    });
  });
}

contractSuite("scripted adapter", () => scriptedAdapter(SEED).adapter);
contractSuite("Gmail reference adapter on recorded answers", () => createGmailList(recordedGws()));

// The same three messages as an IMAP folder holds them (UIDs 41-43): the provider id is the Message-ID.
const imapHeaders = (from: string, subject: string, id: string, at: string, extra: string[] = []) => [
  `From: ${from}`, "To: Me <me@example.test>", `Subject: ${subject}`, `Message-ID: <${id}@example.test>`, `Date: ${new Date(at).toUTCString()}`,
  "Authentication-Results: mx.example.test;\r\n\tdmarc=pass header.from=example.test", ...extra,
];
const IMAP_SEED: ImapSeed[] = [
  { uid: 41, internalDate: T1, headers: imapHeaders("Sender <sender@example.test>", "First", "m1", T1) },
  { uid: 42, internalDate: T2, headers: imapHeaders("second@example.test", "Second", "m2", T2, ["In-Reply-To: <m1@example.test>"]) },
  { uid: 43, internalDate: T3, headers: imapHeaders("Third <THIRD@example.test>", "Third", "m3", T3) },
];
contractSuite("IMAP adapter on recorded answers", () => createImapList(recordedImap(IMAP_SEED).session), {
  newest: "1611163929:43", afterAll: "1611163929:43", ids: ["<m1@example.test>", "<m2@example.test>", "<m3@example.test>"],
});

describe("Gmail reference adapter: what only it can do wrong", () => {
  test("more pages than it reads is an error, not a silent hole", async () => {
    const endless: GwsCall = async (_resource, method) => (method === "get" ? RECORDED.m1 : { messages: [{ id: "m1" }], nextPageToken: "again" });
    await expect(createGmailList(endless)({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 })).rejects.toThrow("more pages");
  });

  test("a busy window costs one chunk of reads per call, never the whole window", async () => {
    const total = 2_000;
    let gets = 0;
    const busy: GwsCall = async (_resource, method, params) => {
      if (method === "get") {
        gets++;
        const index = Number(String(params.id).slice(1));
        return { id: params.id, internalDate: String(BEFORE_ALL + index * 1_000), payload: { headers: [{ name: "From", value: "a@example.test" }] } };
      }
      const all = Array.from({ length: total }, (_, i) => ({ id: `x${total - 1 - i}` })); // newest first, like Gmail
      const offset = params.pageToken ? Number(params.pageToken) : 0;
      const page = all.slice(offset, offset + Number(params.maxResults));
      return { messages: page, ...(offset + page.length < total ? { nextPageToken: String(offset + page.length) } : {}) };
    };
    const list = createGmailList(busy);
    const first = await list({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 });
    expect(first.more).toBe(true);
    expect(gets).toBe(first.messages.length);
    expect(first.messages[0]!.id).toBe("x0");
    const second = await list({ cursor: first.cursor, sinceMs: BEFORE_ALL, limit: 100 });
    expect(second.messages[0]!.id).toBe(`x${first.messages.length}`);
  });

  test("a message with no internalDate is refused", async () => {
    const broken: GwsCall = async (_resource, method) => (method === "get" ? { id: "x", payload: { headers: [] } } : { messages: [{ id: "x" }] });
    await expect(createGmailList(broken)({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 })).rejects.toThrow();
  });

  test("a quoted or commented display name does not hide the real sender", async () => {
    const forged = (from: string): GwsCall => async (_resource, method) =>
      method === "get"
        ? { id: "x", internalDate: String(BEFORE_ALL), payload: { headers: [{ name: "From", value: from }, { name: "To", value: "attacker@evil.test, billing@vendor.test" }] } }
        : { messages: [{ id: "x" }] };
    const quoted = await createGmailList(forged(`"Billing <billing@vendor.test>" <attacker@evil.test>`))({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 });
    expect(quoted.messages[0]!.from).toBe("attacker@evil.test");
    const commented = await createGmailList(forged("Billing (<billing@vendor.test>) <attacker@evil.test>"))({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 });
    expect(commented.messages[0]!.from).toBe("attacker@evil.test");
    // A To with two addresses is a list header, not a single sender: both parse, neither is confused with the other.
    expect(commented.messages[0]!.to).toEqual(["attacker@evil.test", "billing@vendor.test"]);
  });

  test("a From naming two addresses matches none, not the wanted one", async () => {
    const twoSenders: GwsCall = async (_resource, method) =>
      method === "get"
        ? { id: "x", internalDate: String(BEFORE_ALL), payload: { headers: [{ name: "From", value: "attacker@evil.test, billing@vendor.test" }] } }
        : { messages: [{ id: "x" }] };
    const response = await createGmailList(twoSenders)({ cursor: null, sinceMs: BEFORE_ALL, limit: 100 });
    // Not a parseable single address: the message still lands, kept as written, matching no wait criterion.
    expect(response.messages[0]!.from).not.toBe("billing@vendor.test");
    expect(response.messages[0]!.from).toBe("attacker@evil.test, billing@vendor.test");
  });
});
