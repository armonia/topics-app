/**
 * READING A MAIL WITHOUT THE SHELL (rule P7): `read_mail` and `search_mail`.
 *
 * `read` goes through the adapter of a mailbox the person let agents use;
 * `search` only looks at the headers already stored in `mail_messages` and
 * starts no process. Both refuse an unknown or switched-off mailbox by name,
 * and both hand the text back inside a frame the text cannot close.
 */
import type { Database } from "bun:sqlite";
import type { ReadAdapter } from "../../../scripts/mail-adapters/lib/contract";
import type { Mailbox } from "../../../scripts/mail-adapters/lib/mailboxes";
import { frameMailText } from "./frame";

export class MailReadRefused extends Error {}

export const BODY_MAX_CHARS = 100_000;
export const SEARCH_DEFAULT_LIMIT = 20;
export const SEARCH_MAX_LIMIT = 50;

export interface SearchQuery { mailbox: string; from?: string; subjectContains?: string; since?: string; limit?: number }

export interface MailReaderOptions {
  db: Database;
  mailboxes: () => Mailbox[];
  readAdapterFor: (box: Mailbox) => ReadAdapter;
}

interface Row { provider_id: string; from_addr: string; subject: string; snippet: string; received_at: string; thread_id: string | null; own: number }

const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

export function createMailReader(options: MailReaderOptions) {
  /** The mailbox an agent may use, or a refusal that names it. */
  function usable(name: string): Mailbox {
    const wanted = name.trim();
    if (!wanted) throw new MailReadRefused("a mailbox name is required");
    const box = options.mailboxes().find((entry) => entry.name === wanted);
    if (!box) throw new MailReadRefused(`the mailbox "${wanted.slice(0, 80)}" is not declared`);
    if (!box.agentsMayWait) throw new MailReadRefused(`the mailbox "${box.name}" does not let agents use it`);
    return box;
  }

  async function read(mailbox: string, id: string): Promise<string> {
    const box = usable(mailbox);
    const wanted = id.trim();
    if (!wanted) throw new MailReadRefused("a message id is required");
    if (!box.adapter) throw new MailReadRefused(`the mailbox "${box.name}" has no adapter to read with`);
    const body = await options.readAdapterFor(box)(wanted);
    const stored = options.db.query("SELECT from_addr, subject, received_at FROM mail_messages WHERE mailbox = ? AND provider_id = ?").get(box.name, wanted) as { from_addr: string; subject: string; received_at: string } | null;
    const clipped = body.length > BODY_MAX_CHARS ? `${body.slice(0, BODY_MAX_CHARS)}\n[cut: the text went over ${BODY_MAX_CHARS} characters]` : body;
    const head = stored ? `From: ${stored.from_addr}\nSubject: ${stored.subject}\nReceived: ${stored.received_at}\n\n` : "";
    return frameMailText(`${head}${clipped}`);
  }

  function search(query: SearchQuery): string {
    const box = usable(query.mailbox);
    const where = ["mailbox = ?"];
    const params: (string | number)[] = [box.name];
    const from = query.from?.trim();
    if (from) { where.push("LOWER(from_addr) LIKE ? ESCAPE '\\'"); params.push(`%${escapeLike(from.toLowerCase())}%`); }
    const subject = query.subjectContains?.trim();
    if (subject) { where.push("LOWER(subject) LIKE ? ESCAPE '\\'"); params.push(`%${escapeLike(subject.toLowerCase())}%`); }
    if (query.since?.trim()) {
      const since = Date.parse(query.since);
      if (Number.isNaN(since)) throw new MailReadRefused("'since' is not a date");
      where.push("received_at >= ?");
      params.push(new Date(since).toISOString());
    }
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? SEARCH_DEFAULT_LIMIT) || SEARCH_DEFAULT_LIMIT, 1), SEARCH_MAX_LIMIT);
    const rows = options.db.query(`SELECT provider_id, from_addr, subject, snippet, received_at, thread_id, own FROM mail_messages WHERE ${where.join(" AND ")} ORDER BY received_at DESC, id DESC LIMIT ?`).all(...params, limit) as Row[];
    if (!rows.length) return `No received message of mailbox "${box.name}" matches. Only what the server has already received is searched.`;
    const lines = rows.map((row) => `id=${row.provider_id} | ${row.received_at} | from ${row.from_addr}${row.own ? " (own)" : ""} | thread ${row.thread_id ?? "-"} | ${row.subject}\n  ${row.snippet}`);
    return `${rows.length} message(s), newest first. Read one with read_mail (mailbox "${box.name}", id).\n${frameMailText(lines.join("\n"))}`;
  }

  return { read, search };
}
