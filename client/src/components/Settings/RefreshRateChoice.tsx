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
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-app-border pt-2">
      <span className="flex min-w-0 flex-col">
        <span className="text-compact text-app-text">{tr('settings.refreshRate.label')}</span>
        <span className="text-mini text-app-text-muted break-words">{tr('settings.refreshRate.blurb')}</span>
      </span>
      <Select
        ariaLabel={tr('settings.refreshRate.label')}
        align="right"
        value={mode}
        onChange={(v) => {
          const next = v as Mode;
          void tauriInvoke('refresh_rate_set', { mode: next }).then(() => setMode(next)).catch(() => {});
        }}
        className="max-w-full flex-shrink-0 min-w-35"
        options={MODES.map((m) => ({ value: m, label: tr(`settings.refreshRate.${m}`) }))}
      />
    </div>
  );
}
