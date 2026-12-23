/**
 * THE IMAP WATCH (real time arrival, step 3 of posta-in-tempo-reale).
 *
 * A long running loop over one read only IMAP connection: IDLE (RFC 2177) tells us the folder changed, and every
 * change becomes one `changed` call. The signal is a doorbell, never the truth: the cursor of `list` stays the truth,
 * and a missed doorbell costs one polling round of the core, never a message.
 *
 * - The folder is opened with EXAMINE (read only): nothing is marked as seen.
 * - A dropped connection is reopened with a growing wait (capped), reset once a connection has been up for a while.
 * - A server without IDLE falls back to a NOOP every `pollMs`, which makes it report new mail the same way.
 *
 * The connection is injected, so the suite runs on a recorded session; `scripts/mail-adapters/imap.ts` gives the
 * real one on imapflow.
 */

export interface ImapWatchConnection {
  /** True when the server advertises IDLE. */
  readonly supportsIdle: boolean;
  /** Opens the folder read only (EXAMINE). */
  open(): Promise<void>;
  /** Calls back on every EXISTS (new mail in the folder). */
  onExists(callback: () => void): void;
  /** Resolves when the connection ends, for any reason (the server closed it, the network dropped). */
  closed(): Promise<void>;
  /** Asks the server for pending news without waiting (NOOP): the fallback for a server without IDLE. */
  noop(): Promise<void>;
  close(): Promise<void>;
}

export interface ImapWatchOptions {
  connect: () => Promise<ImapWatchConnection>;
  /** One doorbell. */
  changed: () => void;
  signal: AbortSignal;
  /** First reconnect wait; doubles up to `maxBackoffMs`. */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** A connection that lived at least this long resets the wait. */
  stableMs?: number;
  /** NOOP period on a server without IDLE. */
  pollMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  now?: () => number;
  onError?: (error: unknown) => void;
}

const sleepUnlessAborted = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
  });

export async function runImapWatch(options: ImapWatchOptions): Promise<void> {
  const { signal } = options;
  const base = options.baseBackoffMs ?? 2_000;
  const cap = options.maxBackoffMs ?? 5 * 60_000;
  const stable = options.stableMs ?? 60_000;
  const pollMs = options.pollMs ?? 60_000;
  const sleep = options.sleep ?? sleepUnlessAborted;
  const now = options.now ?? Date.now;
  let wait = base;
  while (!signal.aborted) {
    const startedAt = now();
    let connection: ImapWatchConnection | null = null;
    try {
      connection = await options.connect();
      await connection.open();
      connection.onExists(options.changed);
      const live = connection;
      const ended = live.closed();
      if (live.supportsIdle) {
        await Promise.race([ended, new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))]);
      } else {
        let over = false;
        void ended.then(() => { over = true; });
        while (!over && !signal.aborted) {
          await Promise.race([sleep(pollMs, signal), ended]);
          if (!over && !signal.aborted) await live.noop();
        }
      }
    } catch (error) {
      options.onError?.(error);
    } finally {
      await connection?.close().catch(() => undefined);
    }
    if (signal.aborted) break;
    wait = now() - startedAt >= stable ? base : Math.min(wait * 2, cap);
    await sleep(wait, signal);
  }
}
