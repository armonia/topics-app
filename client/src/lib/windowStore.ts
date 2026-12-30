/**
 * ONE reading of the window for every component that asks the same question
 * (which language, which kind of screen), and ONE set of listeners for it.
 *
 * Each `useT` and each `useMobile` used to add its own listeners on `window`: a
 * card holds a dozen of them, so a column that mounted fifty cards added over a
 * thousand listeners in the commit (70 ms of 200, measured on the board), and
 * as many went when it left.
 *
 * For `useSyncExternalStore`: `subscribe` and `get`.
 */
export interface WindowStore<T> { subscribe: (listener: () => void) => () => void; get: () => T }

export function windowStore<T>(read: () => T, listen: (sync: () => void) => () => void, same: (a: T, b: T) => boolean = Object.is): WindowStore<T> {
  const listeners = new Set<() => void>();
  let held: { value: T } | null = null;
  let stop: (() => void) | null = null;
  /** The window the listeners are on: a unit bench swaps it under the module. */
  let on: unknown = null;
  const here = () => (typeof window === 'undefined' ? null : window);
  const refresh = (): boolean => {
    const next = read();
    if (held && same(held.value, next)) return false;
    held = { value: next };
    return true;
  };
  const sync = () => { if (refresh()) for (const listener of [...listeners]) listener(); };
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (!stop) {
        on = here();
        stop = listen(sync);
        refresh();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stop?.();
        stop = null;
      };
    },
    get() {
      // With nobody listening the held value may be old: read again, and keep the same object when nothing changed.
      if (!held || !stop || on !== here()) refresh();
      return held!.value;
    },
  };
}
