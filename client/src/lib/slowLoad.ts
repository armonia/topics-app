import { useSyncExternalStore } from 'react';

/**
 * A part of the app that is being asked for again (`retryingChunk`) shows the
 * loading state it had, for up to ~16 s. Past this long, that state says why.
 */
export const SLOW_LOAD_MS = 4_000;

let slow = 0;
const listeners = new Set<() => void>();
const tell = (by: number) => { slow += by; for (const l of listeners) l(); };

/** A load failed and is being tried again. Returns what to call when it ends, either way. */
export function trackRetry(afterMs = SLOW_LOAD_MS): () => void {
  let counted = false;
  const timer = setTimeout(() => { counted = true; tell(1); }, afterMs);
  return () => {
    clearTimeout(timer);
    if (counted) tell(-1);
    counted = false;
  };
}

export const isLoadSlow = (): boolean => slow > 0;

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** True while some part of the app has been tried again for longer than `SLOW_LOAD_MS`. */
export const useSlowLoad = (): boolean => useSyncExternalStore(subscribe, isLoadSlow, isLoadSlow);
