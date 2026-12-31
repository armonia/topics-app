/** Shared pieces of the inbox tests: a file database with the real migrations, a clock, a scripted adapter. */
import { afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContractMessage, ListAdapter, ListRequest, ListResponse } from "../../../scripts/mail-adapters/lib/contract";
import type { Mailbox } from "../../../scripts/mail-adapters/lib/mailboxes";
import type { ImapSession } from "../../../scripts/mail-adapters/lib/imap-adapter";

const MIGRATIONS = join(import.meta.dir, "../../../runtime/db/migrations");
const FILES = ["20261126100000-scheduled-delivery.sql", "20261128061145-mail-sent-once.sql", "20261128100000-mail-inbox.sql", "20261128140000-mail-waits.sql", "20261129190000-mail-rules.sql", "20261212080000-mail-rule-chat-action.sql", "20261212180000-mail-inbox-last-bell.sql"];
// The settings column belongs to the real migration chain; the tables are what is under test.
export const MAIL_SQL = FILES.map((file) => readFileSync(join(MIGRATIONS, file), "utf8").replace(/ALTER TABLE app_settings[^;]*;/g, "")).join("\n");

export interface TestDb { path: string; open: () => Database; dispose: () => void }

/** A database FILE, so two connections can share it like two servers would. */
export function createTestDb(): TestDb {
  const dir = mkdtempSync(join(tmpdir(), "mail-inbox-"));
  const path = join(dir, "test.db");
  const opened: Database[] = [];
  const open = () => {
    const db = new Database(path);
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;"); // the same pragmas as the real database
    opened.push(db);
    return db;
  };
  open().exec(MAIL_SQL);
  return { path, open, dispose: () => { for (const db of opened) { try { db.close(true); } catch { /* closed */ } } rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } };
}

/** Hands out file databases and disposes of every one after each test. Call once at the top of a test file. */
export function withFileDatabases(): () => TestDb {
  const opened: TestDb[] = [];
  afterEach(() => { for (const db of opened.splice(0)) db.dispose(); });
  return () => { const t = createTestDb(); opened.push(t); return t; };
}

export const clock = (start = "2026-11-28T10:00:00.000Z") => {
  const state = { at: new Date(start) };
  return { now: () => state.at, advance: (ms: number) => { state.at = new Date(state.at.getTime() + ms); } };
};

export const mailbox = (patch: Partial<Mailbox> = {}): Mailbox => ({
  name: "box", addresses: ["me@example.test"], adapter: { argv: ["/bin/adapter"], env: {} }, trustedAuthserv: "mx.example.test",
  agentsMayWait: true, rulesEnabled: false, pec: false, classifier: null, windowHours: 72, fromEnv: false, ...patch,
});

export const message = (id: string, receivedAt: string, patch: Partial<ContractMessage> = {}): ContractMessage => ({
  id, threadId: `t-${id}`, messageId: `<${id}@example.test>`, inReplyTo: null, from: "sender@example.test", to: ["me@example.test"],
  subject: `Subject ${id}`, snippet: `Snippet ${id}`, authResults: "mx.example.test; dmarc=pass header.from=example.test", sentAt: receivedAt, receivedAt, ...patch,
});

/** An adapter that serves the oldest `limit` messages after the cursor (a timestamp in ms) and records every request. */
export function scriptedAdapter(all: ContractMessage[]) {
  const requests: ListRequest[] = [];
  const state = { failWith: null as Error | null, expireCursors: false, gate: null as Promise<void> | null };
  const adapter: ListAdapter = async (request) => {
    requests.push(request);
    if (state.gate) await state.gate;
    if (state.failWith) throw state.failWith;
    if (request.cursor && state.expireCursors) return { messages: [], cursor: null, more: false, expired: true } satisfies ListResponse;
    const from = request.cursor ? Number(request.cursor) : request.sinceMs;
    const after = all.filter((item) => Date.parse(item.receivedAt) > from).sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
    const messages = after.slice(0, request.limit);
    const newest = messages.length ? Date.parse(messages[messages.length - 1]!.receivedAt) : null;
    return { messages, cursor: newest === null ? request.cursor : String(newest), more: after.length > messages.length, expired: false };
  };
  return { adapter, requests, state };
}

/** One message as an IMAP server holds it: UID, INTERNALDATE and the raw header block. */
export interface ImapSeed { uid: number; internalDate: string; headers: string[] }

/**
 * An IMAP folder on recorded answers, with the quirks of a real server: `UID n:*` answers the highest UID even when it
 * is below n, and SINCE compares days, not instants. `state.uidValidity` can change, like a server rebuilding the folder.
 */
export function recordedImap(seed: ImapSeed[], uidValidity = "1611163929") {
  const state = { uidValidity, folder: [...seed], fetches: [] as number[][] };
  const session: ImapSession = {
    async open() {
      const top = Math.max(0, ...state.folder.map((item) => item.uid));
      return { uidValidity: state.uidValidity, uidNext: top + 1 };
    },
    async search(query) {
      const uids = state.folder.map((item) => item.uid).sort((a, b) => a - b);
      if ("fromUid" in query) {
        const after = uids.filter((uid) => uid >= query.fromUid);
        return after.length ? after : uids.slice(-1);
      }
      const day = (value: Date | string) => new Date(value).toISOString().slice(0, 10);
      return state.folder.filter((item) => day(item.internalDate) >= day(query.since)).map((item) => item.uid);
    },
    async fetch(uids) {
      state.fetches.push(uids);
      return state.folder
        .filter((item) => uids.includes(item.uid))
        .map((item) => ({ uid: item.uid, internalDate: new Date(item.internalDate), headers: item.headers.join("\r\n") + "\r\n\r\n" }));
    },
  };
  return { session, state };
}
