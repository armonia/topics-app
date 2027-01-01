/**
 * The projects you muted, and the gesture to bring them back. The list grows
 * from a project's own menu in the column; here it is read and undone, from any
 * device. Nothing to list, nothing drawn.
 */
import '../../../lib/i18n-settings-words';
import { BellOff } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { getProjectLabel, useProjectNames } from '../../../lib/projectLabel';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { EntryRow, TOUCH } from '../EntryRow';

export function MutedProjects({ muted, onChange }: { muted: readonly string[]; onChange: (next: string[]) => void }) {
  useProjectNames();
  const tr = useT();
  if (muted.length === 0) return null;
  return (
    <div data-testid="settings-muted-projects">
      <SettingGroup title={tr('notif.muted.title')}>
        {muted.map((path) => (
          <EntryRow key={path} data-testid={`muted-project-${path}`} title={getProjectLabel(path)} icon={BellOff}>
            <Button
              variant="outline" className={TOUCH} testId="muted-project-unmute" label={`${tr('notif.muted.unmute')}: ${getProjectLabel(path)}`}
              onClick={() => onChange(muted.filter((p) => p !== path))}
            >
              {tr('notif.muted.reactivate')}
            </Button>
          </EntryRow>
        ))}
      </SettingGroup>
    </div>
  );
}
