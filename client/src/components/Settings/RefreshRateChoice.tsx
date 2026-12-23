import { useEffect, useState } from 'react';
import { isTauri } from '@/lib/shell/index';
import { tauriInvoke } from '@/lib/shell/tauri';
import { useT } from '@/hooks/useT';
import { Select } from '../Shared/Select';

const MODES = ['auto', 'sixty', 'max'] as const;
type Mode = (typeof MODES)[number];

/**
 * How often the app redraws on a display faster than 60 Hz. The setting lives
 * in the macOS shell, which answers null where the rate cannot be changed: the
 * row is then absent instead of offering a choice that does nothing.
 */
export function RefreshRateChoice() {
  const tr = useT();
  const [mode, setMode] = useState<Mode | null>(null);

  useEffect(() => {
    if (!isTauri) return;
    void tauriInvoke<Mode | null>('refresh_rate_get').then(setMode).catch(() => {});
  }, []);

  if (mode === null) return null;

  return (
    <div className="border-t border-app-border py-2">
      <div className="flex items-center justify-between gap-3">
        <span className="min-w-0 text-compact text-app-text">{tr('settings.refreshRate.label')}</span>
        <Select
          ariaLabel={tr('settings.refreshRate.label')}
          align="right"
          value={mode}
          onChange={(v) => {
            const next = v as Mode;
            void tauriInvoke('refresh_rate_set', { mode: next }).then(() => setMode(next)).catch(() => {});
          }}
          className="flex-shrink-0 min-w-35"
          options={MODES.map((m) => ({ value: m, label: tr(`settings.refreshRate.${m}`) }))}
        />
      </div>
      <p className="mt-1 text-mini text-app-text-muted break-words">{tr('settings.refreshRate.blurb')}</p>
    </div>
  );
}
