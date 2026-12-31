/**
 * @covers MAIL-01 MAIL-02
 * What only the IMAP adapter can do wrong: the UID cursor, a rebuilt folder, the PEC envelope, encoded headers.
 * Recorded answers (no network); the round and the matcher are the real ones, on a real SQLite file.
 */
import { describe, expect, test } from "bun:test";
import { createInbox } from "./inbox";
import { createImapList, decodeWords, type ImapListOptions } from "../../../scripts/mail-adapters/lib/imap-adapter";
import { clock, mailbox, recordedImap, withFileDatabases, type ImapSeed } from "./inbox-test-support";
import { senderVerified } from "../waits/store";

const T1 = "2026-12-01T09:00:00.000Z";
const T2 = "2026-12-01T09:10:00.000Z";
const BEFORE = Date.parse("2026-11-30T00:00:00.000Z");
const PEC: ImapListOptions = { pecAuthserv: "pec-provider.test" };

const plain = (uid: number, at: string, from = "Sender <sender@example.test>"): ImapSeed => ({
  uid, internalDate: at, headers: [`From: ${from}`, `Subject: Mail ${uid}`, `Message-ID: <u${uid}@example.test>`, `Date: ${new Date(at).toUTCString()}`],
});

// The three shapes measured on a real PEC folder on 11/12 (12 envelopes in 14 days): certified message, receipt,
// anomaly. Addresses are fictional; the header names and values are the provider's.
const certified: ImapSeed = {
  uid: 448, internalDate: T1, headers: [
    `From: "Per conto di: studio@pec-studio.test" <posta-certificata@pec-sender.test>`,
    "Reply-To: studio@pec-studio.test", "To: me@pec-provider.test",
    "Subject: =?UTF-8?Q?POSTA_CERTIFICATA:_Fattura_n=C2=B0_12?=",
    "Message-ID: <opec21.20261201@pec-sender.test>", "X-Riferimento-Message-ID: <orig@pec-studio.test>",
    "X-Trasporto: posta-certificata",
    // Written by the sender, inside the PEC network: must never be what vouches for it.
    "Authentication-Results: pec-provider.test; dmarc=pass header.from=evil.test",
  ],
};
const receipt: ImapSeed = {
  uid: 449, internalDate: T2, headers: [
    "From: posta-certificata@pec-provider.test", "Subject: CONSEGNA: Offerta", "Message-ID: <opec-ric@pec-provider.test>",
    "X-Ricevuta: avvenuta-consegna",
  ],
};
const anomaly: ImapSeed = {
  uid: 450, internalDate: T2, headers: [
    `From: "Per conto di: person@client.test" <posta-certificata@pec-provider.test>`,
    "Subject: ANOMALIA MESSAGGIO: Ciao", "Message-ID: <opec-anom@pec-provider.test>", "X-Trasporto: errore",
  ],
};

describe("IMAP adapter: the UID cursor", () => {
  test("a read from the cursor brings nothing again, even though `UID n:*` answers the last UID", async () => {
    const list = createImapList(recordedImap([plain(7, T1), plain(9, T2)]).session);
    const first = await list({ cursor: null, sinceMs: BEFORE, limit: 100 });
    expect(first.cursor).toBe("1611163929:9");
    const again = await list({ cursor: first.cursor, sinceMs: BEFORE, limit: 100 });
    expect(again.messages).toEqual([]);
    expect(again.cursor).toBe(first.cursor);
  });

  test("mail landing after the cursor is the only thing the next read brings, without fetching the rest", async () => {
    const folder = recordedImap([plain(7, T1)]);
    const list = createImapList(folder.session);
    const first = await list({ cursor: null, sinceMs: BEFORE, limit: 100 });
    folder.state.folder.push(plain(8, T2));
    folder.state.fetches.length = 0;
    const next = await list({ cursor: first.cursor, sinceMs: BEFORE, limit: 100 });
    expect(next.messages.map((item) => item.id)).toEqual(["<u8@example.test>"]);
    expect(folder.state.fetches).toEqual([[8]]);
  });

  test("an empty folder on the first read starts the cursor at UIDNEXT, never a cursor-less loop", async () => {
    const response = await createImapList(recordedImap([]).session)({ cursor: null, sinceMs: BEFORE, limit: 100 });
    expect(response).toEqual({ messages: [], cursor: "1611163929:0", more: false, expired: false });
  });

  test("a changed UIDVALIDITY or a cursor of another shape is expired, not read from now", async () => {
    const folder = recordedImap([plain(7, T1)]);
    const list = createImapList(folder.session);
    folder.state.uidValidity = "1700000000";
    expect((await list({ cursor: "1611163929:7", sinceMs: BEFORE, limit: 100 })).expired).toBe(true);
    expect((await list({ cursor: String(Date.parse(T1)), sinceMs: BEFORE, limit: 100 })).expired).toBe(true);
  });

  const files = withFileDatabases();
  test("a rebuilt folder through the real round: the window is read again and no message lands twice", async () => {
    const db = files().open();
    const time = clock("2026-12-01T10:00:00.000Z");
    const folder = recordedImap([plain(7, T1), plain(8, T2)]);
    const fresh: string[] = [];
    const inbox = createInbox({
      db, now: time.now, owner: "server-a", mailboxes: () => [mailbox({ name: "pec" })], alert: () => {},
      adapterFor: () => createImapList(folder.session), onStored: (_box, rows) => fresh.push(...rows.map((row) => row.id)),
    });
    expect(await inbox.tick()).toEqual({ pec: "read" });
    // The server renumbers the folder: same messages, new UIDs, new UIDVALIDITY.
    folder.state.uidValidity = "1700000000";
    folder.state.folder = [{ ...plain(7, T1), uid: 1 }, { ...plain(8, T2), uid: 2 }];
    time.advance(60_000);
    expect(await inbox.tick()).toEqual({ pec: "read" });
    expect(fresh).toEqual(["<u7@example.test>", "<u8@example.test>"]);
    expect((db.query("SELECT cursor FROM mail_inbox_state WHERE mailbox = 'pec'").get() as { cursor: string }).cursor).toBe("1700000000:2");
    expect((db.query("SELECT COUNT(*) AS n FROM mail_messages").get() as { n: number }).n).toBe(2);
  });
});

describe("IMAP adapter: the PEC envelope", () => {
  const read = async (seed: ImapSeed[], options: ImapListOptions = PEC) =>
    (await createImapList(recordedImap(seed).session, options)({ cursor: null, sinceMs: BEFORE, limit: 100 })).messages;

  test("a certified message names the real sender, vouched by the mailbox's provider", async () => {
    const [item] = await read([certified]);
    expect(item!.from).toBe("studio@pec-studio.test");
    expect(item!.subject).toBe("POSTA CERTIFICATA: Fattura n° 12");
    expect(item!.authResults).toBe("pec-provider.test; pec=pass header.from=pec-studio.test");
    expect(senderVerified(item!.authResults, "pec-provider.test", item!.from).ok).toBe(true);
  });

  test("receipts keep the provider as sender, anomalies are never vouched", async () => {
    const [gotReceipt, gotAnomaly] = await read([receipt, anomaly]);
    expect(gotReceipt!.from).toBe("posta-certificata@pec-provider.test");
    expect(gotReceipt!.authResults).toBeNull();
    expect(gotAnomaly!.from).toBe("person@client.test");
    expect(gotAnomaly!.authResults).toBeNull();
    expect(senderVerified(gotAnomaly!.authResults, "pec-provider.test", gotAnomaly!.from).ok).toBe(false);
  });

  test("outside a PEC mailbox the display name is only a name: the sender is the real address", async () => {
    const [item] = await read([certified], {});
    expect(item!.from).toBe("posta-certificata@pec-sender.test");
    expect(item!.authResults).toBe("pec-provider.test; dmarc=pass header.from=evil.test");
    expect(senderVerified(item!.authResults, "pec-provider.test", "studio@pec-studio.test").ok).toBe(false);
  });

  test("a message with no Message-ID gets a UID id", async () => {
    const [item] = await read([{ uid: 3, internalDate: T1, headers: ["From: a@example.test", "Subject: x"] }], {});
    expect(item!.id).toBe("uid:1611163929:3");
  });
});

describe("encoded headers", () => {
  test("RFC 2047 words in UTF-8 and Latin-1, B and Q, joined across folds", () => {
    expect(decodeWords("=?UTF-8?B?Q2lhbyDDqA==?=")).toBe("Ciao è");
    expect(decodeWords("=?iso-8859-1?Q?Fattura_n=B0_12?=")).toBe("Fattura n° 12");
    expect(decodeWords("=?UTF-8?Q?Prima?= =?UTF-8?Q?_parte?=")).toBe("Prima parte");
    expect(decodeWords("Plain =?x-unknown?Q?a?= text")).toBe("Plain =?x-unknown?Q?a?= text");
  });
});
