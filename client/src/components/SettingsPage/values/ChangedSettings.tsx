/** «Changed»: every choice that differs from the one the app starts with, how it is and how it was. */
import { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { PressArea } from '../../../ui/primitives/Bare';
import { EmptyState } from '../../../ui/primitives/EmptyState';
import { ChangedMark, SettingGroup } from '../../../ui/settings/SettingList';
import { NotRead, PartialRead } from '../../Shared/NotRead';
import { EntryRow } from '../EntryRow';
import { openSettingsPlace } from '../settingsNav';
import { SETTINGS } from '../settingsIndex';
import { useReadValues } from './context';
import type { RegistryEntry } from './model';
import { changedValues } from './registry';
import { mergePatches, writePatch } from './write';

export function ChangedSettings() {
  const tr = useT();
  const { values, source, writers, refresh } = useReadValues();
  const [failed, setFailed] = useState(false);
  useEffect(() => { void refresh(); }, [refresh]);
  const changed = changedValues(values);

  const reset = async (entry: RegistryEntry<unknown>) => {
    const patch = mergePatches([entry.write(entry.initial, values)], values);
    setFailed((await writePatch(patch, values, writers)).failed);
  };

  if (changed.length === 0) {
    // «Nothing changed» is a claim: it needs every source read.
    return source.state === 'ok'
      ? <div data-testid="settings-changed-none"><EmptyState icon={Check} title={tr('settingsValues.changed.empty')}>{tr('settingsValues.changed.emptyHint')}</EmptyState></div>
      : <NotRead source={source} testId="settings-changed-again" />;
  }
  return (
    <div className="flex flex-col gap-3">
      <p className="text-compact text-app-text-secondary">{tr('settingsValues.changed.intro')}</p>
      <SettingGroup>
        {changed.map(({ entry, value }) => {
          const section = SETTINGS.find((s) => s.id === entry.setting)!.section;
          const first = entry.sayInitial?.(tr) ?? entry.say(entry.initial, values, tr);
          return (
            <EntryRow
              key={entry.id} data-testid={`changed-${entry.id}`}
              title={(
                <PressArea className="min-w-0 break-words text-left hover:underline coarse:min-h-11" data-testid={`changed-open-${entry.id}`} onClick={() => openSettingsPlace(section, entry.setting)}>
                  {entry.name(tr)}
                </PressArea>
              )}
              sub={tr(`settingsPage.section.${section}`)}
              action={<ChangedMark said value={first} label={tr('settingsPage.reset', { value: first })} onReset={() => { void reset(entry); }} />}
            >
              <span data-testid={`changed-value-${entry.id}`} className="min-w-0 max-w-full break-words text-prose font-medium text-app-text">{entry.say(value, values, tr)}</span>
            </EntryRow>
          );
        })}
        <PartialRead source={source} testId="settings-changed-partial" />
      </SettingGroup>
      {failed && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{tr('settingsPage.saveFailed')}</p>}
    </div>
  );
}
