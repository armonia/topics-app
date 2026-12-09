/**
 * Tells the shell the person is still here, so a staged update relaunches only
 * after N minutes without input. The shell asks the OS where it can (macOS);
 * this report covers the other platforms and costs one IPC call per window.
 */
import { isTauri } from './index';
import { tauriInvoke } from './tauri';

/** At most one report per this many ms: input events fire hundreds of times a second. */
export const ACTIVITY_REPORT_MS = 15_000;

const EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'] as const;

export function startActivityReports(
  report: () => void = () => { void tauriInvoke('updater_note_activity').catch(() => {}); },
  now: () => number = Date.now,
): () => void {
  if (typeof window === 'undefined') return () => {};
  let last = Number.NEGATIVE_INFINITY;
  const onInput = () => {
    const t = now();
    if (t - last < ACTIVITY_REPORT_MS) return;
    last = t;
    report();
  };
  for (const e of EVENTS) window.addEventListener(e, onInput, { passive: true, capture: true });
  return () => { for (const e of EVENTS) window.removeEventListener(e, onInput, { capture: true }); };
}

export function startActivityReportsOnShell(): () => void {
  return isTauri ? startActivityReports() : () => {};
}
