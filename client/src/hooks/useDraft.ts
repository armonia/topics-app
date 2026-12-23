/**
 * The draft of a field a person writes in (CHAT-DRAFT-01).
 *
 * `useState` alone loses the text on an app restart, a reload, a chat switch or
 * any unmount. This keeps it in the composer's store (`chatDraft.ts`), written
 * on every change, under a stable key: two places showing the same key (the
 * strip and the bell of one question) show the same draft.
 *
 * `saved` is what the field holds when there is no draft: '' for an empty
 * field, the server's value for an edit field. A value equal to it is not a
 * draft and is removed. Call `drop` only once the server has CONFIRMED the
 * send, or when the person gives the text up; a failed send keeps it.
 *
 * Never for passwords, codes or keys.
 */
import { useCallback, useMemo, useSyncExternalStore, type SetStateAction } from 'react';
import { readStoredDraft, storeDraft } from '../components/Chat/chatDraft';

/** Prefix of every field draft; `draft:` is what `storageLedger` counts as typed text. */
const FIELD_PREFIX = 'draft:field:';

const listeners = new Map<string, Set<() => void>>();
/** What the storage refused (private mode, a full quota): kept for this page's life. */
const unsaved = new Map<string, string | null>();

function notify(key: string): void {
  for (const l of listeners.get(key) ?? []) l();
}

function read(key: string): string | null {
  return unsaved.has(key) ? unsaved.get(key)! : readStoredDraft(key);
}

function write(key: string, raw: string | null): void {
  if (storeDraft(key, raw)) unsaved.delete(key);
  else unsaved.set(key, raw);
  notify(key);
}

// Another window of the app wrote the same field.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e: StorageEvent) => {
    if (!e.key?.startsWith(FIELD_PREFIX)) return;
    unsaved.delete(e.key);
    notify(e.key);
  });
}

// Strings are stored as typed; anything else (a form) as JSON.
const encode = <T,>(value: T, saved: T): string => (typeof saved === 'string' ? (value as string) : JSON.stringify(value));

function decode<T>(raw: string | null, saved: T): T {
  if (raw === null) return saved;
  if (typeof saved === 'string') return raw as T;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return saved;
  }
}

/** Removes a field's draft; with `sent`, only if nothing was typed since it left. */
export function dropDraft<T>(id: string, sent?: T): void {
  const key = FIELD_PREFIX + id;
  const raw = read(key);
  if (raw === null) return;
  if (sent !== undefined && raw !== encode(sent, sent)) return;
  write(key, null);
}

/** Every id with a draft that starts with `prefix`, for the sweep of dead owners. */
export function draftIds(prefix: string): string[] {
  const full = FIELD_PREFIX + prefix;
  const keys = new Set<string>(unsaved.keys());
  try {
    for (let i = 0; i < localStorage.length; i++) keys.add(localStorage.key(i) ?? '');
  } catch { /* storage denied: only the unsaved ones exist */ }
  return [...keys].filter((k) => k.startsWith(full)).map((k) => k.slice(FIELD_PREFIX.length));
}

export function useDraft<T = string>(id: string, saved: T): [T, (next: SetStateAction<T>) => void, (sent?: T) => void] {
  const key = FIELD_PREFIX + id;
  const subscribe = useCallback((l: () => void) => {
    let set = listeners.get(key);
    if (!set) listeners.set(key, (set = new Set()));
    set.add(l);
    return () => { set.delete(l); };
  }, [key]);
  const raw = useSyncExternalStore(subscribe, () => read(key), () => null);
  const savedRaw = encode(saved, saved);
  // `saved` is compared by content: a caller may build it anew at every render.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- savedRaw is `saved` by content
  const value = useMemo(() => decode(raw, saved), [raw, savedRaw]);
  const set = useCallback((next: SetStateAction<T>) => {
    const base = decode(read(key), saved);
    const resolved = typeof next === 'function' ? (next as (prev: T) => T)(base) : next;
    const encoded = encode(resolved, saved);
    write(key, encoded === savedRaw ? null : encoded);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- savedRaw is `saved` by content
  }, [key, savedRaw]);
  const drop = useCallback((sent?: T) => dropDraft(id, sent), [id]);
  return [value, set, drop];
}
