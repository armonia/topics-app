/**
 * `useState` for a field where a person writes, surviving reload, restart and
 * unmount (`state/textDrafts.ts`). Never for passwords, codes, tokens or keys.
 *
 * `saved` is what the server holds (empty for a message being composed): the
 * draft exists only while the text differs from it. A text `memoryOnly` accepts
 * is held by this window and never written. Call `clear(sent)` once the
 * server confirmed the send; on failure do nothing, the text stays. A `null`
 * key (the thing being edited is not known yet) keeps nothing.
 *
 * The draft remembers the value it started from. When `saved` is no longer that
 * one, the fourth item says so: show it (`Shared/DraftConflict`) and write
 * nothing over the new value until the person chooses.
 */
import { useCallback, useState, useSyncExternalStore } from 'react';
import { clearFieldDraft, getDraftBase, getFieldDraft, setDraftBase, setFieldDraft, subscribeDrafts } from '../state/textDrafts';

type Next<T> = T | ((previous: T) => T);

export interface DraftConflictState {
  /** What is saved now. */
  saved: string;
  keep(): void;
  drop(): void;
}

export function useTextDraft(key: string | null, saved = '', memoryOnly?: (text: string) => boolean): [string, (next: Next<string>) => void, (sent?: string) => void, DraftConflictState | null] {
  const [local, setLocal] = useState<string | null>(null);
  const stored = useSyncExternalStore(subscribeDrafts, () => (key ? getFieldDraft(key) : null), () => null);
  const base = useSyncExternalStore(subscribeDrafts, () => (key ? getDraftBase(key) : null), () => null);
  const value = (key ? stored : local) ?? saved;
  const set = useCallback((next: Next<string>) => {
    const apply = (previous: string | null): string | null => {
      const text = typeof next === 'function' ? next(previous ?? saved) : next;
      return text === saved ? null : text;
    };
    if (!key) { setLocal(apply); return; }
    const text = apply(getFieldDraft(key));
    setFieldDraft(key, text, saved, text !== null && !!memoryOnly?.(text));
  }, [key, saved, memoryOnly]);
  const clear = useCallback((sent?: string) => {
    if (key) clearFieldDraft(key, sent);
    else setLocal(null);
  }, [key]);
  const conflict = key && stored !== null && base !== null && base !== saved && stored !== saved
    ? { saved, keep: () => setDraftBase(key, saved), drop: () => clearFieldDraft(key) }
    : null;
  return [value, set, clear, conflict];
}
