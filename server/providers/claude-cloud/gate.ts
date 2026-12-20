/**
 * Whether the cloud is switched on here. Decided at boot and, while it is off, re-read by the
 * heartbeat: the login Keychain can be unavailable right after a login and fine a minute later.
 * The read is one call per beat at most, and none for `LOCKED_BACKOFF_MS` after a locked answer
 * (a locked Keychain opens a password dialog for every read).
 */
export const LOCKED_BACKOFF_MS = 60_000;

export interface CloudGateDeps {
  read: () => { present: boolean; locked: boolean };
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

  return {
    enabled: (): boolean => on,
    onEnabled(fn: () => void): void { listeners.push(fn); },
    /** One read if the cloud is off and the Keychain did not say "locked" in the last minute. */
    recheck(): boolean {
      if (on || quiet) return on;
      if (lockedAt !== null && now() - lockedAt < LOCKED_BACKOFF_MS) return false;
      read();
      if (on) for (const fn of listeners) fn();
      return on;
    },
  };
}
