import { useCallback, useEffect, useRef, useState } from 'react';
import { appSettingsApi, type AppBehaviorSettings } from '../lib/api';

type Patch = Partial<AppBehaviorSettings>;

/** How long a value must rest before it is sent: a drag passes through every number on its way. */
const SETTLE_MS = 300;

/** Loads the app settings once and offers a patch that reports failure instead of throwing. */
export function useAppSettingsPatch() {
  const [saved, setSaved] = useState<AppBehaviorSettings | null>(null);
  /** Values shown at once and not sent yet (`settle`). */
  const [draft, setDraft] = useState<Patch | null>(null);
  const [error, setError] = useState(false);
  const alive = useRef(true);
  const waiting = useRef<Patch | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  /** Sends one change and answers with the refusal, for a field that says why itself; null = kept. */
  const attempt = useCallback(async (body: Patch): Promise<unknown> => {
    try {
      const next = await appSettingsApi.update(body);
      if (alive.current) setSaved(next);
      return null;
    } catch (refusal) {
      return refusal ?? new Error('refused');
    }
  }, []);

  const patch = useCallback(async (body: Patch) => {
    setError(false);
    const refusal = await attempt(body);
    if (refusal && alive.current) setError(true);
  }, [attempt]);

  const send = useCallback(async () => {
    clearTimeout(timer.current);
    const body = waiting.current;
    waiting.current = null;
    if (!body) return;
    await patch(body);
    // Another change may have started while this one travelled: its draft stays.
    if (alive.current && !waiting.current) setDraft(null);
  }, [patch]);

  /** For a value that is dragged or stepped: it moves under the finger at once, the server hears of it when it rests. */
  const settle = useCallback((body: Patch) => {
    waiting.current = { ...waiting.current, ...body };
    setDraft((d) => ({ ...d, ...body }));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { void send(); }, SETTLE_MS);
  }, [send]);

  useEffect(() => {
    alive.current = true;
    void appSettingsApi.get().then((s) => { if (alive.current) setSaved(s); }).catch(() => {});
    // Leaving the page within the wait must not lose the change.
    return () => { alive.current = false; void send(); };
  }, [send]);

  return { settings: saved && draft ? { ...saved, ...draft } : saved, error, patch, attempt, settle };
}
