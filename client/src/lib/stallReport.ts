/**
 * Record in the local server log every time the desktop window's JavaScript
 * stops for long enough to lose its native browser panes (the server drops a
 * pane after 15 s without a pong), and say which of the two it was.
 *
 * A worker ticks once a second and stamps each tick. A tick handled late means
 * this thread was busy (`main`). A hole between two stamps means the worker
 * stopped too, so the whole process was frozen: swap, suspension, machine
 * asleep (`process`). Desktop shell only, like the interaction summary.
 *
 * A late tick alone does not say what the thread was doing: one long task and a
 * queue of thousands of short ones read the same. So the page also ticks itself,
 * and the line carries the longest hole between two of its own ticks (`gapMs`)
 * and how many server frames it handled meanwhile, by type.
 */
import { detectShell } from './shell/index';
import { tracePaneAttach } from './paneAttachTrace';
import { subscribeFrames } from './wsFrameBus';

export const STALL_MIN_MS = 10_000;
const TICK_MS = 1_000;
const BEAT_MS = 250;
const TOP_FRAME_TYPES = 3;
const REPORT_EVENT = 'js-stall';

/** Starts a clock that calls `onTick` with the stamp of each tick; returns its stop. */
export type StallClock = (onTick: (sentAt: number) => void) => () => void;

const workerClock: StallClock = (onTick) => {
  const source = `setInterval(() => postMessage(Date.now()), ${TICK_MS});`;
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
  const worker = new Worker(url);
  worker.onmessage = (event: MessageEvent<number>) => onTick(event.data);
  return () => {
    worker.terminate();
    URL.revokeObjectURL(url);
  };
};

/** The page's own beat, on the main thread: what a busy thread delays. */
const mainBeat: StallClock = (onBeat) => {
  const id = setInterval(() => onBeat(Date.now()), BEAT_MS);
  return () => clearInterval(id);
};

/** What the page did since the last tick that arrived on time. */
function meter(startedAt: number) {
  return { beatAt: startedAt, gapMs: 0, frames: 0, types: new Map<string, number>() };
}

/** Called once, at app boot. Returns the stop of the clock. */
export function startStallReport(
  clock: StallClock = workerClock,
  now: () => number = Date.now,
  beat: StallClock = mainBeat,
): () => void {
  if (detectShell() !== 'tauri') return () => {};
  let lastSentAt: number | null = null;
  // Ticks queued during a stall that is already reported stay silent.
  let reportedUntil = 0;
  let since = meter(now());
  const stopBeat = beat(() => {
    const at = now();
    since.gapMs = Math.max(since.gapMs, at - since.beatAt);
    since.beatAt = at;
  });
  const stopFrames = subscribeFrames((frame) => {
    const type = (frame as { type?: unknown } | null)?.type;
    if (typeof type !== 'string') return;
    since.frames += 1;
    since.types.set(type, (since.types.get(type) ?? 0) + 1);
  });
  const stopClock = clock((sentAt) => {
    const handledAt = now();
    const holeMs = lastSentAt === null ? 0 : sentAt - lastSentAt;
    const lateMs = handledAt - sentAt;
    lastSentAt = sentAt;
    if (sentAt < reportedUntil) return;
    const ms = Math.max(holeMs, lateMs);
    if (ms < STALL_MIN_MS) {
      // On time again: the next stall counts from here.
      if (lateMs < TICK_MS) since = meter(handledAt);
      return;
    }
    reportedUntil = handledAt;
    tracePaneAttach(REPORT_EVENT, {
      kind: holeMs >= STALL_MIN_MS ? 'process' : 'main',
      ms,
      hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
      // The hole still open counts too: the beat may not have come back yet.
      gapMs: Math.max(since.gapMs, handledAt - since.beatAt),
      frames: since.frames,
      top: Object.fromEntries([...since.types].sort((a, b) => b[1] - a[1]).slice(0, TOP_FRAME_TYPES)),
    });
    since = meter(handledAt);
  });
  return () => {
    stopClock();
    stopBeat();
    stopFrames();
  };
}
