import { useCallback, useEffect, useRef, useState } from 'react';
import { appSettingsApi, type AppBehaviorSettings } from '../lib/api';

/** Loads the app settings once and offers a patch that reports failure instead of throwing. */
export function useAppSettingsPatch() {
  const [settings, setSettings] = useState<AppBehaviorSettings | null>(null);
  const [error, setError] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void appSettingsApi.get().then((s) => { if (alive.current) setSettings(s); }).catch(() => {});
    return () => { alive.current = false; };
  }, []);

  const patch = useCallback(async (body: Partial<AppBehaviorSettings>) => {
    setError(false);
    try {
      const next = await appSettingsApi.update(body);
      if (alive.current) setSettings(next);
    } catch {
      if (alive.current) setError(true);
    }
  }, []);

  return { settings, error, patch };
}
