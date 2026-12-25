/**
 * Work the first frames can do without: at the browser's next idle moment, and no
 * later than `IDLE_TIMEOUT_MS`. WebKit (the desktop shell) has no
 * `requestIdleCallback`: there the wait is the fallback alone, after the first
 * frame, which is all the boot path needs.
 */
const IDLE_TIMEOUT_MS = 3000;
const IDLE_FALLBACK_MS = 1500;

export function whenIdle(fn: () => void): void {
  if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(fn, { timeout: IDLE_TIMEOUT_MS });
  } else {
    setTimeout(fn, IDLE_FALLBACK_MS);
  }
}
