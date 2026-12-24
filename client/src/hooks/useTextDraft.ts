/**
 * `useState` for a field where a person writes, surviving reload, restart and
 * unmount (`state/textDrafts.ts`). Never for passwords, codes, tokens or keys.
 *
 * `saved` is what the server holds (empty for a message being composed): the
 * draft exists only while the text differs from it. Call `clear(sent)` once the
 * server confirmed the send; on failure do nothing, the text stays. A `null`
 * key (the thing being edited is not known yet) keeps nothing.
 */
import { useCallback, useState, useSyncExternalStore } from 'react';
import { clearFieldDraft, getFieldDraft, setFieldDraft, subscribeDrafts } from '../state/textDrafts';

type Next<T> = T | ((previous: T) => T);

export function useTextDraft(key: string | null, saved = ''): [string, (next: Next<string>) => void, (sent?: string) => void] {
  const [local, setLocal] = useState<string | null>(null);
  const stored = useSyncExternalStore(subscribeDrafts, () => (key ? getFieldDraft(key) : null), () => null);
  const value = (key ? stored : local) ?? saved;
  const set = useCallback((next: Next<string>) => {
    const apply = (previous: string | null): string | null => {
      const text = typeof next === 'function' ? next(previous ?? saved) : next;
      return text === saved ? null : text;
    };
    if (key) setFieldDraft(key, apply(getFieldDraft(key)));
    else setLocal(apply);
  }, [key, saved]);
  const clear = useCallback((sent?: string) => {
    if (key) clearFieldDraft(key, sent);
    else setLocal(null);
  }, [key]);
  return [value, set, clear];
}
