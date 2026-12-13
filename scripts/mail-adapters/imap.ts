#!/usr/bin/env bun
// Mailbox adapter for any IMAP folder (a PEC, a hosted mailbox), on imapflow. Run by the inbox round as the command of
// a mailbox: JSON request on stdin, JSON answer on stdout (see server/mail/inbox/contract.ts). `list` answers once;
// `watch` stays up and writes one `{"changed":true}` line per EXISTS, over IMAP IDLE. Read only: the folder is opened with EXAMINE and headers are fetched with BODY.PEEK.
//
// Configuration, from the mailbox's `adapter.env`:
//   TOPICS_IMAP_HOST, TOPICS_IMAP_PORT (993), TOPICS_IMAP_USER, TOPICS_IMAP_FOLDER (INBOX)
//   TOPICS_IMAP_PASSWORD_FILE: a 0600 file with the password (preferred: the setting never holds the secret);
//     TOPICS_IMAP_PASSWORD is read when no file is named.
//   TOPICS_IMAP_PEC_AUTHSERV: set for a PEC mailbox, the same text as the mailbox's `trustedAuthserv`.
//   TOPICS_IMAP_PEC_CA_FILE: PEM file with the certificates of the certified-mail providers (the national agency's
//     list). When set, a certified envelope is vouched for only if its S/MIME signature verifies against that file and
//     `daticert.xml` names the same sender; otherwise only the provider's header counts.
import { readFileSync } from "node:fs";
import { ImapFlow } from "imapflow";
import { verifyPecEnvelope } from "./pec-verify";
import { runImapWatch, type ImapWatchConnection } from "../../server/mail/inbox/imap-watch";
import { createImapList, IMAP_HEADER_FIELDS, type ImapSession } from "../../server/mail/inbox/imap-adapter";

const env = (name: string) => process.env[name]?.trim() ?? "";
function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

const request = JSON.parse(await new Response(Bun.stdin.stream()).text()) as { op?: string; cursor?: string | null; sinceMs?: number; limit?: number };
if (request.op !== "list" && request.op !== "watch") fail(`unsupported op: ${request.op}`);
const host = env("TOPICS_IMAP_HOST");
const user = env("TOPICS_IMAP_USER");
const passwordFile = env("TOPICS_IMAP_PASSWORD_FILE");
const pass = passwordFile ? readFileSync(passwordFile, "utf8").trim() : env("TOPICS_IMAP_PASSWORD");
if (!host || !user || !pass) fail("TOPICS_IMAP_HOST, TOPICS_IMAP_USER and a password (TOPICS_IMAP_PASSWORD_FILE) are needed");

if (request.op === "watch") {
  const abort = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => abort.abort());
  // Measured on the real PEC provider: IDLE is renewed every 25 minutes, under the 29 the RFC allows.
  const connect = async (): Promise<ImapWatchConnection> => {
    const watcher = new ImapFlow({
      host, port: Number(env("TOPICS_IMAP_PORT") || 993), secure: true, auth: { user, pass },
      logger: false, maxIdleTime: 25 * 60_000, connectionTimeout: 15_000, greetingTimeout: 10_000,
    });
    watcher.on("error", () => { /* the close below ends the session and the loop reconnects */ });
    const ended = new Promise<void>((resolve) => watcher.once("close", () => resolve()));
    await watcher.connect();
    let ring: () => void = () => undefined;
    watcher.on("exists", () => ring());
    return {
      supportsIdle: watcher.capabilities.has("IDLE"),
      async open() { await watcher.mailboxOpen(env("TOPICS_IMAP_FOLDER") || "INBOX", { readOnly: true }); },
      onExists(callback) { ring = callback; },
      closed: () => ended,
      async noop() { await watcher.noop(); },
      async close() { await watcher.logout().catch(() => watcher.close()); },
    };
  };
  await runImapWatch({
    connect, signal: abort.signal,
    changed: () => process.stdout.write('{"changed":true}\n'),
    onError: (error) => console.error(`imap watch: ${error instanceof Error ? error.message : String(error)}`),
  });
  process.exit(0);
}

const client = new ImapFlow({
  host, port: Number(env("TOPICS_IMAP_PORT") || 993), secure: true, auth: { user, pass },
  logger: false, disableAutoIdle: true, connectionTimeout: 15_000, greetingTimeout: 10_000, socketTimeout: 25_000,
});
client.on("error", () => { /* surfaced by the awaited call that fails */ });

const caFile = env("TOPICS_IMAP_PEC_CA_FILE");
const session: ImapSession = {
  async fetchRaw(uid) {
    const row = await client.fetchOne(String(uid), { source: true }, { uid: true });
    return row ? new Uint8Array(row.source ?? []) : new Uint8Array();
  },
  async open() {
    const box = await client.mailboxOpen(env("TOPICS_IMAP_FOLDER") || "INBOX", { readOnly: true });
    return { uidValidity: String(box.uidValidity), uidNext: Number(box.uidNext) };
  },
  async search(query) {
    const found = "fromUid" in query
      ? await client.search({ uid: `${query.fromUid}:*` }, { uid: true })
      : await client.search({ since: query.since }, { uid: true });
    return Array.isArray(found) ? found : [];
  },
  async fetch(uids) {
    const rows = await client.fetchAll(uids.join(","), { uid: true, internalDate: true, headers: IMAP_HEADER_FIELDS }, { uid: true });
    return rows.map((row) => ({ uid: row.uid, internalDate: new Date(row.internalDate ?? NaN), headers: row.headers?.toString("utf8") ?? "" }));
  },
};

try {
  await client.connect();
  const answer = await createImapList(session, {
    pecAuthserv: env("TOPICS_IMAP_PEC_AUTHSERV") || undefined,
    pecVerify: caFile ? (envelope, sender) => verifyPecEnvelope(envelope, caFile, sender) : undefined,
  })({
    cursor: request.cursor ?? null, sinceMs: Number(request.sinceMs), limit: Number(request.limit ?? 100),
  });
  process.stdout.write(JSON.stringify(answer));
} catch (error) {
  fail(`imap list failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await client.logout().catch(() => client.close());
}
