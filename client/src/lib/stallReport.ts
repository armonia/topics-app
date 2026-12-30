/**
 * Record in the local server log every time the desktop window's JavaScript
 * stops for long enough to lose its native browser panes (the server drops a
 * pane after 15 s without a pong), and say which of the two it was.
 *
 * A worker ticks once a second and stamps each tick. A tick handled late means
 * this thread was busy (`main`). A hole between two stamps means the worker
 * stopped too, so the whole process was frozen: swap, suspension, machine
 * asleep (`process`). Desktop shell only, like the interaction summary.
 */
import { detectShell } from './shell/index';
import { tracePaneAttach } from './paneAttachTrace';

export const STALL_MIN_MS = 10_000;
const TICK_MS = 1_000;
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

let stop: (() => void) | null = null;

export function startStallReport(clock: StallClock = workerClock, now: () => number = Date.now): void {
  if (stop || detectShell() !== 'tauri') return;
  let lastSentAt: number | null = null;
  // Ticks queued during a stall that is already reported stay silent.
  let reportedUntil = 0;
  stop = clock((sentAt) => {
    const handledAt = now();
    const holeMs = lastSentAt === null ? 0 : sentAt - lastSentAt;
    const lateMs = handledAt - sentAt;
    lastSentAt = sentAt;
    if (sentAt < reportedUntil) return;
    const ms = Math.max(holeMs, lateMs);
    if (ms < STALL_MIN_MS) return;
    reportedUntil = handledAt;
    tracePaneAttach(REPORT_EVENT, {
      kind: holeMs >= STALL_MIN_MS ? 'process' : 'main',
      ms,
      hidden: typeof document !== 'undefined' && document.visibilityState === 'hidden',
    });
  });
}

export function resetStallReportForTests(): void {
  stop?.();
  stop = null;
}
