/**
 * WHEN THE STREAMING SNAPSHOT IS READ (`GET /api/topics/streaming`). No clock runs on an idle window: it is read at
 * the start, when a frame says something changed, and twice after the socket comes back. Only while something is at
 * work does a follow-up round stay armed, so that a lost end of turn is still caught by two snapshots that agree.
 */
export const EVENT_SETTLE_MS = 400;
export const REOPEN_SECOND_MS = 5_000;
export const BUSY_FOLLOW_MS = 15_000;

/** The frames after which the snapshot may differ. */
export const STREAMING_FRAMES: readonly string[] = ['background:changed', 'stream:start', 'stream:end', 'scripts:updated'];

export interface RefreshTimers {
  set(cb: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const REAL_TIMERS: RefreshTimers = {
  set: (cb, ms) => setTimeout(cb, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** `read` resolves to whether anything is at work, on the server or on screen. */
export function createStreamingRefresh(read: () => Promise<boolean>, timers: RefreshTimers = REAL_TIMERS) {
  let stopped = false;
  let pending: unknown = null;
  let follow: unknown = null;
  let second: unknown = null;

  const arm = () => { follow = timers.set(() => { follow = null; void run(); }, BUSY_FOLLOW_MS); };
  const run = async () => {
    if (follow !== null) { timers.clear(follow); follow = null; }
    // An unknown answer counts as busy: a failed read is tried again.
    const busy = await read().catch(() => true);
    if (!stopped && busy && follow === null) arm();
  };
  const changed = () => {
    if (stopped || pending !== null) return;
    pending = timers.set(() => { pending = null; void run(); }, EVENT_SETTLE_MS);
  };

  void run();
  return {
    changed,
    /**
     * A turn can light up on screen with no frame of the list: one of its own lines, after it was taken for over.
     * Its end can be lost like any other, so the round is armed then too.
     */
    lit(anything: () => boolean) {
      if (!stopped && follow === null && anything()) arm();
    },
    /** The frames sent while the socket was down are lost: read now, and again to confirm what ended meanwhile. */
    reopened() {
      changed();
      if (second !== null) timers.clear(second);
      second = timers.set(() => { second = null; void run(); }, REOPEN_SECOND_MS);
    },
    stop() {
      stopped = true;
      for (const h of [pending, follow, second]) if (h !== null) timers.clear(h);
    },
  };
}
