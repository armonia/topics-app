/** The calendar feed: what is saved, the address being typed and its trial read. */
import '../../lib/i18n-settings-parts-words';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../hooks/useT';
import { appSettingsApi, calendarApi, type AppBehaviorSettings, type CalendarProbe } from '../../lib/api';

export function useCalendarSettings() {
  const t = useT();
  const [settings, setSettings] = useState<AppBehaviorSettings | null>(null);
  const [feedUrl, setFeedUrl] = useState('');
  const [probe, setProbe] = useState<CalendarProbe | null>(null);
  const [probing, setProbing] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const alive = useRef(true);

  const reread = useCallback(() => appSettingsApi.get()
    .then((s) => { if (alive.current) { setSettings(s); setFailed(false); } })
    .catch(() => { if (alive.current) setFailed(true); }), []);
  useEffect(() => {
    alive.current = true;
    void reread();
    return () => { alive.current = false; };
  }, [reread]);

  const patch = useCallback(async (body: Partial<AppBehaviorSettings>) => {
    setSaveError(null);
    try {
      const next = await appSettingsApi.update(body);
      if (alive.current) setSettings(next);
      return true;
    } catch (err) {
      if (alive.current) setSaveError(err instanceof Error ? err.message : t('calendar.saveFailed'));
      return false;
    }
  }, [t]);

  const configured = !!settings?.calendarFeedUrl;
  const enabled = settings?.calendarEnabled === true && configured;

  const save = async () => {
    const url = feedUrl.trim();
    if (!url) return;
    // Saving the address is also what turns the sync on: someone who pastes a
    // feed and walks away has not asked for a switch to flip later.
    const ok = await patch({ calendarFeedUrl: url, calendarEnabled: true });
    if (ok && alive.current) setFeedUrl('');
  };

  const test = async () => {
    const url = feedUrl.trim();
    if (!url) return;
    setProbing(true);
    setProbe(null);
    try {
      const result = await calendarApi.probe(url);
      if (alive.current) setProbe(result);
    } catch {
      if (alive.current) setProbe({ ok: false, error: t('calendar.unreachable') });
    } finally {
      if (alive.current) setProbing(false);
    }
  };

  const editUrl = (url: string) => { setFeedUrl(url); setProbe(null); };
  const forget = () => patch({ calendarFeedUrl: null, calendarEnabled: false });

  return { settings, failed, reread, feedUrl, editUrl, probe, probing, saveError, patch, configured, enabled, save, test, forget };
}
