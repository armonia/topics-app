/** Which texts are open for correcting, in this window: a reload and a virtualized list find them open (FILE-32). */
import { useCallback, useSyncExternalStore } from 'react';

const STORE = 'suggest-open';

function read(): string[] {
  try {
    const v = JSON.parse(sessionStorage.getItem(STORE) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

let open: ReadonlySet<string> | null = null;
const listeners = new Set<() => void>();
const current = () => (open ??= new Set(read()));
const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; };

export function setSuggestOpen(key: string, on: boolean): void {
  const next = new Set(current());
  if (on) next.add(key);
  else next.delete(key);
  open = next;
  try { sessionStorage.setItem(STORE, JSON.stringify([...next])); } catch { /* private mode: open until the reload */ }
  listeners.forEach((cb) => cb());
}

export function useSuggestOpen(key: string): [boolean, (on: boolean) => void] {
  const isOpen = useSyncExternalStore(subscribe, () => current().has(key), () => false);
  return [isOpen, useCallback((on: boolean) => setSuggestOpen(key, on), [key])];
}
