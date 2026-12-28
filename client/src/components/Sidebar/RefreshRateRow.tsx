import { useEffect, useState } from 'react';
import { isTauri } from '@/lib/shell/index';
import { tauriInvoke } from '@/lib/shell/tauri';
import { useT } from '@/hooks/useT';
import { Segmented } from '../Shared/Segmented';
import { PreferenceRow } from './PreferenceRow';
import '../../lib/i18n-perf-words';

const MODES = ['auto', 'sixty', 'max'] as const;
type Mode = (typeof MODES)[number];

/**
 * How often the app redraws on a display faster than 60 Hz. The macOS shell
 * keeps the setting and answers null where it would do nothing (a 60 Hz
 * display, a WebKit that cannot change the rate): no row then, like in a browser.
 */
export function RefreshRateRow() {
  const tr = useT();
  const [mode, setMode] = useState<Mode | null>(null);

  useEffect(() => {
    if (!isTauri) return;
    void tauriInvoke<Mode | null>('refresh_rate_get').then(setMode).catch(() => {});
  }, []);

  if (mode === null) return null;

  return (
    <PreferenceRow label={tr('perf.refreshRate')} hint={tr('perf.refreshRate.hint')} testId="perf-refresh-rate">
      <Segmented<Mode>
        value={mode}
        onChange={(next) => {
          void tauriInvoke('refresh_rate_set', { mode: next }).then(() => setMode(next)).catch(() => {});
        }}
        ariaLabel={tr('perf.refreshRate')}
        options={MODES.map((m) => ({ value: m, label: tr(`perf.refreshRate.${m}`) }))}
      />
    </PreferenceRow>
  );
}
