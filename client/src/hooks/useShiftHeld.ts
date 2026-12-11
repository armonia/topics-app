/**
 * Whether Shift is held right now, for every component that asks.
 *
 * One set of window listeners for the whole app (a sidebar has dozens of rows,
 * and each would otherwise add its own). Shift held reveals the archive command
 * on a closed row (10/12): at rest a closed row has no command, because the
 * circle means «done» and a closed row has nothing to finish.
 *
 * The pointer events carry `shiftKey` too: Shift pressed while the window had
 * no focus is still seen as soon as the pointer moves over the app. Leaving the
 * window releases it, or a Shift let go elsewhere would stay held here.
 */
import { useSyncExternalStore } from 'react';

let held = false;
const listeners = new Set<() => void>();

function set(next: boolean): void {
  if (next === held) return;
  held = next;
  for (const l of listeners) l();
}

const onKey = (e: KeyboardEvent) => set(e.shiftKey);
const onPointer = (e: PointerEvent) => set(e.shiftKey);
const onBlur = () => set(false);

function subscribe(listener: () => void): () => void {
  if (listeners.size === 0) {
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKey, true);
    window.addEventListener('pointermove', onPointer, { capture: true, passive: true });
    window.addEventListener('blur', onBlur);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    window.removeEventListener('keydown', onKey, true);
    window.removeEventListener('keyup', onKey, true);
    window.removeEventListener('pointermove', onPointer, true);
    window.removeEventListener('blur', onBlur);
    held = false;
  };
}

export function useShiftHeld(): boolean {
  return useSyncExternalStore(subscribe, () => held, () => false);
}
