/**
 * DID A CUT MAIL LEAVE? Read-only look in the sender's own sent folder.
 *
 * A mail whose send was cut (the server stopped, or the CLI hit its deadline)
 * sits `unknown` in the delivery register. This module answers, without sending
 * anything, whether it is in the sent folder of the account that sent it:
 *
 *   found(id)   it left: the caller records it as delivered and never resends;
 *   absent      Gmail only: it is not there, and Gmail files a message sent
 *               through the API in Sent atomically with the send, so after the
 *               CLI deadline "not there" means "not sent": the caller resends;
 *   ambiguous   a mail with this subject to these people left after the
 *               question, but either its text is not this one or another row of
 *               Topics recorded it. Never resent: a normalisation mismatch, or a
 *               person who asked again during the wait, would turn into a double;
 *   unproven    not found, and "not found" proves nothing (Exchange files the
 *               copy in Sent Items only AFTER the SMTP send, and that append can
 *               fail; or the search was too wide to be complete). Never resent;
 *   failed      the search or a read did not answer, or answered something this
 *               file cannot parse. NEVER read as absent: retried by the caller.
 *
 * WHY NOT A MESSAGE-ID. Keying the check on a Message-ID generated before the
 * send and searched with `rfc822msgid:` was the first idea. Checked on 28/11:
 * `gws gmail +send` has no option for headers (only to, subject, body, cc, bcc,
 * from, attach, html, and its dry run does not print the MIME); the only road
 * would be building the whole MIME here, attachments included, and sending it
 * through `users messages send --upload`, which rewrites the real send path to
 * clients; Google's sending guide does not say whether a client Message-ID is
 * kept; and the Exchange `mail_send` cannot take one either. So the check is a
 * COMPARISON of recipients, subject, time and text.
 */
import type { MailAccount } from "./outbound-config";
import type { MailPayload } from "./outbound-mail-ledger";

export type MailReconcileResult =
  | { kind: "found"; id: string }
  | { kind: "absent" }
  /**
   * `other-text`: the same-subject mails read have another text. `other-row`: a
   * same-subject mail to these people was recorded by ANOTHER row of Topics
   * asked after this question (a person asked again during the wait, a
   * recurring mail), so whose copy is in the folder cannot be told.
   */
  | { kind: "ambiguous"; ids: string[]; why: "other-text" | "other-row" }
  | { kind: "unproven"; reason: string }
  | { kind: "failed"; reason: string };

/** What one CLI run returned: the shape of `runCli`, kept narrow so a test can fake it. */
export interface SearchRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** The mail cannot leave before its question row existed; five minutes absorb clock skew between server and mailbox. */
export const SENT_LOOKBACK_MS = 5 * 60 * 1000;

/**
 * How much of a read is kept. The default cap of `runCli` (4000 characters) is
 * sized for an error line, and a Message resource of an ordinary mail is larger
 * than that: cut, it never parses and the mail could never be found.
 */
export const READ_OUTPUT_CHARS = 2_000_000;

/** The Gmail search size. A full page means the list may be cut, so absence is not proven. */
const GMAIL_SEARCH_MAX = 50;

/** `'` is valid in a local part (o'brien@...), never in a domain. */
const ADDRESS = /[^\s<>,;:"()]+@[^\s<>,;:"'()]+/g;

/** Every address written in a recipients field, lower case, once each. */
export function addressesOf(field: string): string[] {
  return [...new Set((field.match(ADDRESS) ?? []).map((a) => a.toLowerCase()))];
}

export const normalizeSubject = (subject: string): string => subject.replace(/\s+/g, " ").trim();

/** CRLF to LF, trailing whitespace off every line and off the end. */
export const normalizeBody = (body: string): string =>
  body.replace(/\r\n?/g, "\n").split("\n").map((line) => line.trimEnd()).join("\n").trimEnd();

/** The JSON value a CLI printed, starting at its first `open` character, or undefined. */
function jsonFrom(stdout: string, open: "{" | "["): unknown {
  const text = stdout.trim();
  const start = text.indexOf(open);
  if (start < 0) return undefined;
  try {
    return JSON.parse(text.slice(start));
  } catch {
    return undefined;
  }
}

function runFailure(run: SearchRun, what: string): string | null {
  if (run.timedOut) return `${what} did not answer in time`;
  if (run.exitCode !== 0) return `${what} exited ${run.exitCode}: ${(run.stderr || run.stdout).trim().slice(0, 200)}`;
  return null;
}

/** `after:` takes epoch seconds. */
export function gmailSentQuery(payload: Pick<MailPayload, "to">, createdAtMs: number): string | null {
  const to = addressesOf(payload.to);
  if (!to.length) return null;
  return ["in:sent", ...to.map((a) => `to:${a}`), `after:${Math.floor((createdAtMs - SENT_LOOKBACK_MS) / 1000)}`].join(" ");
}

export function gmailSearchArgv(account: MailAccount, query: string): string[] {
  return [account.name, "gmail", "+triage", "--query", query, "--max", String(GMAIL_SEARCH_MAX), "--format", "json"];
}

export function gmailGetArgv(account: MailAccount, id: string): string[] {
  return [account.name, "gmail", "users", "messages", "get", "--params", JSON.stringify({ userId: "me", id, format: "full" })];
}

/** The `+triage` list, or null when it is not the documented shape. `messages` may be absent when nothing matched. */
export function parseGmailSearch(stdout: string): Array<{ id: string; subject: string }> | null {
  const parsed = jsonFrom(stdout, "{");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const messages = (parsed as { messages?: unknown }).messages;
  if (messages === undefined || messages === null) return [];
  if (!Array.isArray(messages)) return null;
  const out: Array<{ id: string; subject: string }> = [];
  for (const m of messages) {
    if (!m || typeof m !== "object") return null;
    const { id, subject } = m as { id?: unknown; subject?: unknown };
    if (typeof id !== "string" || !id) return null;
    out.push({ id, subject: typeof subject === "string" ? subject : "" });
  }
  return out;
}

interface MessagePart { mimeType?: unknown; body?: { data?: unknown }; parts?: unknown }

/**
 * Every `text/plain` body of a Gmail Message resource (`format: full`), decoded
 * from base64url, walking `payload.parts[]` recursively. Null when the output is
 * not a Message resource.
 */
export function parseGmailPlainBodies(stdout: string): string[] | null {
  const parsed = jsonFrom(stdout, "{");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const root = (parsed as { payload?: unknown }).payload;
  if (!root || typeof root !== "object") return null;
  const bodies: string[] = [];
  const walk = (part: MessagePart, depth: number): boolean => {
    if (depth > 20) return false;
    if (typeof part.mimeType === "string" && part.mimeType.toLowerCase() === "text/plain" && typeof part.body?.data === "string") {
      bodies.push(Buffer.from(part.body.data, "base64url").toString("utf8"));
    }
    if (part.parts === undefined) return true;
    if (!Array.isArray(part.parts)) return false;
    return part.parts.every((child) => !!child && typeof child === "object" && walk(child as MessagePart, depth + 1));
  };
  return walk(root as MessagePart, 0) ? bodies : null;
}

/** The folder `mail_send` appends its copy to, and the one searched and read. */
const EXCHANGE_SENT = "Sent Items";

/** IMAP `SINCE` is a day in the server's own zone: a day earlier is still filtered by the exact time below. */
export function exchangeSearchArgv(payload: Pick<MailPayload, "subject">, createdAtMs: number): string[] {
  const since = new Date(createdAtMs - SENT_LOOKBACK_MS - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return ["mail_search", JSON.stringify({ folder: EXCHANGE_SENT, subject: payload.subject, since, limit: 100 })];
}

export function exchangeReadArgv(uid: number): string[] {
  return ["mail_read", JSON.stringify({ folder: EXCHANGE_SENT, uid })];
}

/** The `mail_search` rows, or null when it is not the documented array. */
export function parseExchangeSearch(stdout: string): Array<{ uid: string; date: string; to: string; subject: string }> | null {
  const parsed = jsonFrom(stdout, "[");
  if (!Array.isArray(parsed)) return null;
  const out: Array<{ uid: string; date: string; to: string; subject: string }> = [];
  for (const row of parsed) {
    if (!row || typeof row !== "object") return null;
    const r = row as { uid?: unknown; date?: unknown; to?: unknown; subject?: unknown };
    if (typeof r.uid !== "string" && typeof r.uid !== "number") return null;
    out.push({
      uid: String(r.uid),
      date: typeof r.date === "string" ? r.date : "",
      to: Array.isArray(r.to) ? r.to.map(String).join(", ") : typeof r.to === "string" ? r.to : "",
      subject: typeof r.subject === "string" ? r.subject : "",
    });
  }
  return out;
}

/** The plain text a `mail_read` printed, or null when it is not that object. */
export function parseExchangeText(stdout: string): string | null {
  const parsed = jsonFrom(stdout, "{");
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const text = (parsed as { text?: unknown }).text;
  return typeof text === "string" ? text : null;
}

/** Another mail row of Topics already recorded `delivered`. */
export interface OtherSentMail {
  /** What its send printed: a Gmail id, an SMTP Message-ID (Exchange), or the id a found copy had. */
  messageId?: string;
  account?: string;
  to?: string;
  subject?: string;
  /** When its question row was written. */
  createdAtMs: number;
  /** When it was recorded delivered. */
  deliveredAtMs: number;
}

export interface ReconcileInput {
  account: MailAccount;
  payload: MailPayload;
  /** When the question row was written. */
  createdAtMs: number;
  /** The OTHER mail rows delivered since `createdAtMs` minus the lookback. */
  others: readonly OtherSentMail[];
  /** Runs the account's CLI with one argv; read-only commands only. */
  run: (argv: string[]) => Promise<SearchRun>;
}

export async function reconcileMail(input: ReconcileInput): Promise<MailReconcileResult> {
  return input.account.transport === "exchange" ? reconcileExchange(input) : reconcileGmail(input);
}

async function reconcileGmail({ account, payload, createdAtMs, others, run }: ReconcileInput): Promise<MailReconcileResult> {
  const query = gmailSentQuery(payload, createdAtMs);
  if (!query) return { kind: "failed", reason: "no recipient address to search for" };
  const searched = await run(gmailSearchArgv(account, query));
  const searchFailure = runFailure(searched, "the sent-folder search");
  if (searchFailure) return { kind: "failed", reason: searchFailure };
  const listed = parseGmailSearch(searched.stdout);
  if (!listed) return { kind: "failed", reason: "the sent-folder search printed something that is not its list" };
  const subject = normalizeSubject(payload.subject);
  // Whose question came first decides whose copy it is. A mail recorded on a
  // row asked BEFORE this one is that row's. One recorded on a row asked at or
  // after this one may be a person asking again during the wait, possibly with
  // this very text: it is never read as this row's absence.
  const askedAt = new Map(others.flatMap((o) => (o.messageId ? [[o.messageId, o.createdAtMs] as const] : [])));
  const candidates = listed.filter((m) => normalizeSubject(m.subject) === subject && !((askedAt.get(m.id) ?? Infinity) < createdAtMs));
  if (!candidates.length) {
    if (listed.length >= GMAIL_SEARCH_MAX) return { kind: "unproven", reason: `the search hit its ${GMAIL_SEARCH_MAX} results, so the list may be cut` };
    return { kind: "absent" };
  }
  const wanted = normalizeBody(payload.body);
  for (const candidate of candidates.filter((m) => !askedAt.has(m.id))) {
    const read = await run(gmailGetArgv(account, candidate.id));
    const readFailure = runFailure(read, "reading a sent message");
    if (readFailure) return { kind: "failed", reason: readFailure };
    const bodies = parseGmailPlainBodies(read.stdout);
    if (!bodies) return { kind: "failed", reason: "a sent message came back in a shape that is not a Gmail message" };
    if (bodies.some((b) => normalizeBody(b) === wanted)) return { kind: "found", id: candidate.id };
  }
  return { kind: "ambiguous", ids: candidates.map((c) => c.id), why: candidates.some((m) => askedAt.has(m.id)) ? "other-row" : "other-text" };
}

async function reconcileExchange({ account, payload, createdAtMs, others, run }: ReconcileInput): Promise<MailReconcileResult> {
  const to = addressesOf(payload.to);
  if (!to.length) return { kind: "failed", reason: "no recipient address to search for" };
  const searched = await run(exchangeSearchArgv(payload, createdAtMs));
  const searchFailure = runFailure(searched, "the Sent Items search");
  if (searchFailure) return { kind: "failed", reason: searchFailure };
  const rows = parseExchangeSearch(searched.stdout);
  if (!rows) return { kind: "failed", reason: "the Sent Items search printed something that is not its list" };
  const subject = normalizeSubject(payload.subject);
  const from = createdAtMs - SENT_LOOKBACK_MS;
  // Addresses as a set: "al@x" is not "cal@x".
  const toThesePeople = (field: string) => {
    const recipients = new Set(addressesOf(field));
    return to.every((a) => recipients.has(a));
  };
  const candidates = rows.filter((r) => {
    const at = Date.parse(r.date);
    return normalizeSubject(r.subject) === subject && Number.isFinite(at) && at >= from && toThesePeople(r.to);
  });
  if (!candidates.length) {
    return { kind: "unproven", reason: "Exchange files the copy in Sent Items only after sending, so a mail missing there may have left" };
  }
  const wanted = normalizeBody(payload.body);
  let match: string | null = null;
  for (const candidate of candidates) {
    const messageNumber = Number(candidate.uid);
    if (!Number.isSafeInteger(messageNumber)) return { kind: "failed", reason: `the Sent Items search listed the uid "${candidate.uid}", which is not a number` };
    const read = await run(exchangeReadArgv(messageNumber));
    const readFailure = runFailure(read, "reading a sent message");
    if (readFailure) return { kind: "failed", reason: readFailure };
    const text = parseExchangeText(read.stdout);
    if (text === null) return { kind: "failed", reason: "a sent message came back in a shape that is not a mail_read answer" };
    if (normalizeBody(text) === wanted) { match = candidate.uid; break; }
  }
  // An Exchange copy carries no id a delivered row recorded (`mail_send` prints
  // the SMTP Message-ID, the folder lists IMAP uids), so a copy cannot be told
  // apart from the one another row of Topics sent to these people in the window.
  const contested = others.some((o) => o.account === account.name && o.deliveredAtMs >= from
    && o.subject !== undefined && normalizeSubject(o.subject) === subject && toThesePeople(o.to ?? ""));
  if (match && !contested) return { kind: "found", id: match };
  return { kind: "ambiguous", ids: candidates.map((c) => c.uid), why: contested ? "other-row" : "other-text" };
}
