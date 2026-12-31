/** The HTTP side of `read_mail` and `search_mail`: builds the reader on the app's own settings and maps a refusal to a 400 that names the mailbox. */
import type { Database } from "bun:sqlite";
import { AdapterError, commandReadAdapter } from "../../../scripts/mail-adapters/lib/contract";
import { currentMailboxes } from "../inbox/wiring";
import { createMailReader, MailReadRefused } from "./read";

type Json = (body: unknown, status?: number) => Response;

export async function handleMailRead(db: Database, op: "read" | "search", body: Record<string, unknown> | null, json: Json): Promise<Response> {
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const reader = createMailReader({ db, mailboxes: currentMailboxes, readAdapterFor: (box) => commandReadAdapter(box) });
  try {
    if (op === "read") return json({ text: await reader.read(text(body?.mailbox), text(body?.id)) });
    return json({
      text: reader.search({
        mailbox: text(body?.mailbox), from: text(body?.from), subjectContains: text(body?.subject_contains), since: text(body?.since),
        limit: typeof body?.limit === "number" ? body.limit : undefined,
      }),
    });
  } catch (e) {
    if (e instanceof MailReadRefused) return json({ error: e.message, code: "mail_refused" }, 400);
    if (e instanceof AdapterError) return json({ error: `the mailbox adapter failed: ${e.message}`, code: "adapter_failed" }, 502);
    throw e;
  }
}
