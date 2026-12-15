/**
 * THE IMAP ADAPTER (rule P1), for any mailbox that speaks IMAP: a PEC, a hosted mailbox, Gmail over IMAP.
 *
 * Read only, always: the mailbox is opened with EXAMINE and headers are fetched with BODY.PEEK, so nothing is marked
 * as seen, moved or deleted (another client keeps its unread mail).
 *
 * The cursor is `<UIDVALIDITY>:<last UID handed out>`. UIDs only grow inside one UIDVALIDITY, so "after the cursor"
 * is exact, with no overlap and no clock. A changed UIDVALIDITY (the server rebuilt the folder) is answered with
 * `expired: true`: the core reads the window again from `sinceMs`, never "from now".
 *
 * The provider id is the Message-ID when there is one, `uid:<UIDVALIDITY>:<UID>` otherwise. After a UIDVALIDITY change
 * the same messages come back with new UIDs: keyed on the Message-ID they land on the unique key of the table instead
 * of a second row (and a second wake-up).
 *
 * A PEC (Italian certified mail) wraps the real message in an envelope sent by the provider: the outer From is
 * `"Per conto di: sender@example.test" <posta-certificata@example.net>`. With `pecAuthserv` set, the sender is read from
 * that display name, and a message the provider marks `X-Trasporto: posta-certificata` carries a
 * `<pecAuthserv>; pec=pass header.from=<domain>` line: a certified envelope is built by the sender's PEC provider,
 * which authenticated the sender, and mail from outside the PEC network reaches the mailbox only inside an anomaly
 * envelope with another transport value. Receipts and anomalies keep the provider as sender, so they never match a
 * wait on a person. PEC domains are shared by many senders: on a PEC mailbox a criterion must name a whole address.
 *
 * The IMAP session is injected, so the contract suite runs on recorded answers; `scripts/mail-adapters/imap.ts`
 * gives the real one on imapflow.
 */
import type { ContractMessage, ListAdapter, ListRequest, ListResponse } from "./contract";
import { AdapterError } from "./contract";
import { addressesOf, senderAddressOf } from "../address";

/** The header fields asked for: never the body. */
export const IMAP_HEADER_FIELDS = ["From", "To", "Subject", "Message-ID", "In-Reply-To", "Date", "Authentication-Results", "X-Trasporto", "X-Ricevuta"];

export interface ImapRawMessage {
  uid: number;
  /** INTERNALDATE: when the server received the message. */
  internalDate: Date;
  /** The raw header block of `IMAP_HEADER_FIELDS`, as the server sent it. */
  headers: string;
}

export interface ImapSession {
  /** Opens the folder read only (EXAMINE). */
  open(): Promise<{ uidValidity: string; uidNext: number }>;
  /** UIDs from `fromUid` up (`UID n:*`), or of the messages received on or after the day of `since`. */
  search(query: { fromUid: number } | { since: Date }): Promise<number[]>;
  /** The headers of these UIDs (BODY.PEEK). */
  fetch(uids: number[]): Promise<ImapRawMessage[]>;
  /** The whole message of one UID (BODY.PEEK[]), asked only to check a PEC envelope; never stored. */
  fetchRaw?(uid: number): Promise<Uint8Array>;
}

export interface ImapListOptions {
  /** Set for a PEC mailbox: the authserv-id written on a certified message (the mailbox's `trustedAuthserv`). */
  pecAuthserv?: string;
  /**
   * The strong check of a certified envelope (`scripts/mail-adapters/pec-verify.ts`): given the whole envelope and the sender
   * the display name claims. A certified message that does not pass loses its `pec=pass` line, so nothing vouches for it.
   */
  pecVerify?: (envelope: Uint8Array, claimedSender: string) => Promise<{ ok: boolean }>;
}

/** Unfolds a raw header block into name -> first value, names lowercased. */
export function parseHeaderBlock(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  const unfolded = raw.replace(/\r\n/g, "\n").replace(/\n[ \t]+/g, " ");
  for (const line of unfolded.split("\n")) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (!out.has(name)) out.set(name, line.slice(colon + 1).trim());
  }
  return out;
}

function decodeQ(text: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "_") bytes.push(0x20);
    else if (ch === "=" && /^[0-9a-f]{2}$/i.test(text.slice(i + 1, i + 3))) { bytes.push(parseInt(text.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(ch.charCodeAt(0) & 0xff);
  }
  return new Uint8Array(bytes);
}

/** RFC 2047 encoded words (`=?utf-8?B?...?=`, `=?iso-8859-1?Q?...?=`) to text; a word it cannot decode stays as written. */
export function decodeWords(value: string): string {
  const word = /=\?([^?\s]+)\?([bq])\?([^?\s]*)\?=/gi;
  // Whitespace between two adjacent encoded words is not part of the text (RFC 2047, 6.2).
  return value.replace(/(=\?[^?\s]+\?[bq]\?[^?\s]*\?=)\s+(?==\?)/gi, "$1").replace(word, (all, charset: string, kind: string, data: string) => {
    try {
      const bytes = kind.toLowerCase() === "b" ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0)) : decodeQ(data);
      return new TextDecoder(charset.replace(/\*.*$/, "").toLowerCase(), { fatal: true }).decode(bytes);
    } catch {
      return all;
    }
  });
}

const PEC_SENDER = /per conto di:?\s*([^\s"<>]+@[^\s"<>]+)/i;

function toContract(raw: ImapRawMessage, uidValidity: string, options: ImapListOptions): ContractMessage {
  const headers = parseHeaderBlock(raw.headers);
  const get = (name: string) => headers.get(name.toLowerCase()) ?? "";
  if (!Number.isFinite(raw.internalDate?.getTime())) throw new AdapterError(`IMAP message ${raw.uid} has no INTERNALDATE`);
  const fromHeader = decodeWords(get("From"));
  const certified = !!options.pecAuthserv && get("X-Trasporto").toLowerCase() === "posta-certificata";
  const pecSender = options.pecAuthserv ? PEC_SENDER.exec(fromHeader)?.[1]?.toLowerCase().replace(/[>"]+$/, "") ?? "" : "";
  const from = pecSender || senderAddressOf(fromHeader) || fromHeader.trim();
  const messageId = get("Message-ID") || null;
  const date = get("Date");
  const domain = from.includes("@") ? from.split("@").pop()! : "";
  return {
    id: messageId ?? `uid:${uidValidity}:${raw.uid}`,
    threadId: null,
    messageId,
    inReplyTo: get("In-Reply-To") || null,
    from,
    to: addressesOf(decodeWords(get("To"))),
    subject: decodeWords(get("Subject")),
    snippet: "",
    // In a PEC mailbox no other line counts: a top-level Authentication-Results there is not written by the provider.
    authResults: options.pecAuthserv
      ? (certified && pecSender && domain ? `${options.pecAuthserv}; pec=pass header.from=${domain}` : null)
      : get("Authentication-Results") || null,
    sentAt: date && !Number.isNaN(Date.parse(date)) ? new Date(date).toISOString() : null,
    receivedAt: raw.internalDate.toISOString(),
  };
}

function cursorOf(value: string | null): { uidValidity: string; uid: number } | null {
  const match = /^(\d+):(\d+)$/.exec(value ?? "");
  return match ? { uidValidity: match[1]!, uid: Number(match[2]) } : null;
}

export function createImapList(session: ImapSession, options: ImapListOptions = {}): ListAdapter {
  return async (request: ListRequest): Promise<ListResponse> => {
    const { uidValidity, uidNext } = await session.open();
    const cursor = cursorOf(request.cursor);
    if (request.cursor && (!cursor || cursor.uidValidity !== uidValidity)) return { messages: [], cursor: null, more: false, expired: true };
    // `UID n:*` answers the highest UID even when it is below n: the filter keeps only what is really after the cursor.
    const found = cursor
      ? (await session.search({ fromUid: cursor.uid + 1 })).filter((uid) => uid > cursor.uid)
      : await session.search({ since: new Date(request.sinceMs - 86_400_000) });
    const uids = [...new Set(found)].sort((a, b) => a - b);
    const size = Math.max(1, request.limit);
    const chunk = uids.slice(0, size);
    const more = uids.length > chunk.length;
    const fetched = chunk.length ? await session.fetch(chunk) : [];
    if (fetched.length !== chunk.length) throw new AdapterError(`asked ${chunk.length} IMAP messages, got ${fetched.length}`);
    const converted: ContractMessage[] = [];
    for (const raw of fetched.sort((a, b) => a.uid - b.uid)) {
      const message = toContract(raw, uidValidity, options);
      if (message.authResults && options.pecVerify) {
        if (!session.fetchRaw) throw new AdapterError("the IMAP session cannot fetch a whole envelope to verify it");
        const verdict = await options.pecVerify(await session.fetchRaw(raw.uid), message.from).catch(() => ({ ok: false }));
        if (!verdict.ok) message.authResults = null;
      }
      converted.push(message);
    }
    const messages = converted
      // SINCE is a day: the first read keeps only the window asked for.
      .filter((message) => cursor || Date.parse(message.receivedAt) > request.sinceMs);
    const last = chunk[chunk.length - 1];
    // Nothing in the window with no cursor: everything below UIDNEXT was looked at, so the next read starts there.
    const next = last !== undefined ? `${uidValidity}:${last}` : request.cursor ?? `${uidValidity}:${Math.max(0, uidNext - 1)}`;
    return { messages, cursor: next, more, expired: false };
  };
}
