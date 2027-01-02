import '../../lib/i18n-settings-words';
import { useEffect, useState } from 'react';
import { isTauri } from '@/lib/shell/index';
import { tauriInvoke } from '@/lib/shell/tauri';
import { useT } from '@/hooks/useT';
import { Select } from '../Shared/Select';
import { SettingLine } from '../../ui/settings/SettingList';
import { useRowWords } from '../Shared/rowLook';

/** Minutes of inactivity offered before a staged update relaunches the app; 0 = never. */
export const RELAUNCH_IDLE_CHOICES = [0, 5, 10, 30, 60] as const;

/**
 * How long the person has to be away before the app restarts into an update it
 * already downloaded. Desktop shell only: the setting lives in the shell, next
 * to the code that reads it, and the web build has no updater to configure.
 */
export function UpdateRelaunchChoice() {
  const tr = useT();
  const { page, label: name, hint } = useRowWords('relaunch', tr('settings.updateRelaunch.label'), tr('settings.updateRelaunch.blurb'));
  const [minutes, setMinutes] = useState<number | null>(null);

  useEffect(() => {
    if (!isTauri) return;
    void tauriInvoke<number>('updater_get_idle_minutes').then(setMinutes).catch(() => {});
  }, []);

  if (!isTauri || minutes === null) return null;

  const choices = RELAUNCH_IDLE_CHOICES.includes(minutes as (typeof RELAUNCH_IDLE_CHOICES)[number])
    ? [...RELAUNCH_IDLE_CHOICES]
    : [...RELAUNCH_IDLE_CHOICES, minutes].sort((a, b) => a - b);
  const label = (n: number) => (n === 0 ? tr('settings.updateRelaunch.never') : tr('settings.updateRelaunch.minutes', { n }));

  const select = (
    <Select
      ariaLabel={name}
      align="right"
      value={String(minutes)}
      onChange={(v) => {
        const next = Number(v);
        void tauriInvoke('updater_set_idle_minutes', { minutes: next }).then(() => setMinutes(next)).catch(() => {});
      }}
      className="max-w-full flex-shrink-0 min-w-35"
      options={choices.map((n) => ({ value: String(n), label: label(n) }))}
    />
  );
  if (page) return <SettingLine id="relaunch" lit={page.lit === 'relaunch'} label={name} hint={hint} control={select} />;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-t border-app-border pt-2">
      <span className="flex min-w-0 flex-col">
        <span className="text-compact text-app-text">{name}</span>
        <span className="text-mini text-app-text-muted break-words">{hint}</span>
      </span>
      {select}
    </div>
  );
}
