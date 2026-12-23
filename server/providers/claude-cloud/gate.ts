/**
 * Whether the cloud is switched on here. Decided at boot and, while it is off, re-read by the
 * heartbeat: the login Keychain can be unavailable right after a login and fine a minute later.
 * The read is one call per beat at most, and none for `LOCKED_BACKOFF_MS` after a locked answer
 * (a locked Keychain opens a password dialog for every read).
 */
export const LOCKED_BACKOFF_MS = 60_000;

export interface CloudGateDeps {
  /** The boot read: synchronous, run once when the gate is built (before the server listens). */
  read: () => { present: boolean; locked: boolean };
  /**
   * The heartbeat's re-read: asynchronous, with its own deadline. `skipped` means the system command
   * did not answer in time: the beat leaves this reading out and logs it. Without it, `read` is used.
   */
  readAsync?: () => Promise<{ present: boolean; locked: boolean; skipped?: "timeout" }>;
  log?: (message: string) => void;
  quiet: () => boolean;
  now?: () => number;
}

export function createCloudGate(deps: CloudGateDeps) {
  const now = deps.now ?? Date.now;
  const listeners: Array<() => void> = [];
  let on = false;
  let lockedAt: number | null = null;
  const quiet = deps.quiet();

  function read(): void {
    const r = deps.read();
    lockedAt = r.locked ? now() : null;
    if (r.present && !quiet) on = true;
  }
  read();

  let inFlight: Promise<void> | null = null;
  const log = deps.log ?? ((m: string) => console.warn(`[Heartbeat] ${m}`));
  /** One re-read at a time: a slow Keychain must not pile up one command per beat. */
  async function readLater(): Promise<void> {
    const readAsync = deps.readAsync;
    if (!readAsync) { read(); return; }
    let r: Awaited<ReturnType<typeof readAsync>>;
    try { r = await readAsync(); } catch (err) { log(`cloud credential read failed: ${err}`); lockedAt = now(); return; }
    if (r.skipped) {
      // Treated like a locked answer: no new command for a minute, the machine is busy enough.
      log(`cloud credential read skipped: the system command did not answer in time (${r.skipped}); next try after ${LOCKED_BACKOFF_MS / 1000}s`);
      lockedAt = now();
      return;
    }
    lockedAt = r.locked ? now() : null;
    if (r.present && !quiet && !on) { on = true; for (const fn of listeners) fn(); }
  }

  return {
    enabled: (): boolean => on,
    onEnabled(fn: () => void): void { listeners.push(fn); },
    /**
     * One read if the cloud is off and the Keychain did not say "locked" in the last minute.
     * With `readAsync` the read runs behind the call: the answer is the state now, the next beat sees the new one.
     */
    recheck(): boolean {
      if (on || quiet) return on;
      if (lockedAt !== null && now() - lockedAt < LOCKED_BACKOFF_MS) return false;
      if (deps.readAsync) {
        inFlight ??= readLater().finally(() => { inFlight = null; });
        return false;
      }
      read();
      if (on) for (const fn of listeners) fn();
      return on;
    },
    /** Resolves when the read started by `recheck` is over (tests). */
    settled(): Promise<void> { return inFlight ?? Promise.resolve(); },
  };
}
