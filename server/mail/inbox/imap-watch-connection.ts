// The imapflow side of the IMAP watch: one connection, read only (EXAMINE), IDLE renewed before the server drops it.
// Kept apart from scripts/mail-adapters/imap.ts so a test can hand it a fake client.
import { ImapFlow } from "imapflow";
import type { ImapWatchConnection } from "./imap-watch";

/** IDLE is renewed every 25 minutes, under the 29 the RFC allows. */
export const IMAP_IDLE_RENEW_MS = 25 * 60_000;

type WatchClient = Pick<ImapFlow, "on" | "once" | "connect" | "capabilities" | "mailboxOpen" | "noop" | "logout" | "close">;
export type WatchClientFactory = (options: ConstructorParameters<typeof ImapFlow>[0]) => WatchClient;

export interface ImapWatchTarget { host: string; port: number; user: string; pass: string; folder: string }

export function createImapWatchConnector(target: ImapWatchTarget, makeClient: WatchClientFactory = (o) => new ImapFlow(o)) {
  return async (): Promise<ImapWatchConnection> => {
    const watcher = makeClient({
      host: target.host, port: target.port, secure: true, auth: { user: target.user, pass: target.pass },
      logger: false, maxIdleTime: IMAP_IDLE_RENEW_MS, connectionTimeout: 15_000, greetingTimeout: 10_000,
    });
    watcher.on("error", () => { /* the close below ends the session and the loop reconnects */ });
    const ended = new Promise<void>((resolve) => watcher.once("close", () => resolve()));
    await watcher.connect();
    let ring: () => void = () => undefined;
    watcher.on("exists", () => ring());
    return {
      supportsIdle: watcher.capabilities.has("IDLE"),
      async open() { await watcher.mailboxOpen(target.folder, { readOnly: true }); },
      onExists(callback) { ring = callback; },
      closed: () => ended,
      async noop() { await watcher.noop(); },
      async close() { await watcher.logout().catch(() => watcher.close()); },
    };
  };
}
