/**
// probe: narrow PR verdict measure for #3192 (do not merge)
 * A repeating background round that never overlaps itself: a tick that finds the previous round still running is
 * skipped, and a failed round is logged and does not stop the beat.
 */
export function createBeat(round: () => Promise<unknown>, label: string, everyMs: number): { start(): void; stop(): void } {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  return {
    start(): void {
      if (timer) return;
      timer = setInterval(() => {
        if (running) return;
        running = true;
        void round().catch((error) => console.warn(`[${label}] round failed:`, error)).finally(() => { running = false; });
      }, everyMs);
      timer.unref?.();
    },
    stop(): void { if (timer) clearInterval(timer); timer = null; },
  };
}
