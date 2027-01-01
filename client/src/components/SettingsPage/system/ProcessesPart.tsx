/** One line on how the computer is coping, and the way to the Processes view. Only with the usage hub. */
import { useT } from '../../../hooks/useT';
import { WARNING_TEXT } from '../../../lib/popoverStyles';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup, SettingLine } from '../../../ui/settings/SettingList';
import { useHubSystemFacts } from '../../Sidebar/useHubSystemFacts';

export function ProcessesPart() {
  const tr = useT();
  const { strain, macRead } = useHubSystemFacts(false);
  return (
    <SettingGroup title={tr('settingsPage.item.processes')}>
      <SettingLine
        label={tr('settingsSystem.processes.name')}
        hint={strain
          ? <span className={WARNING_TEXT}>{tr('settingsSystem.processes.strain', { state: strain })}</span>
          : tr(macRead ? 'settingsSystem.processes.fine' : 'settingsSystem.processes.unknown')}
        control={(
          <Button
            variant="outline" size="compact" className="coarse:h-11" testId="settings-open-processes" label={tr('settingsSystem.processes.openName')}
            onClick={() => { window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'processes' } })); }}
          >
            {tr('settingsSystem.processes.open')}
          </Button>
        )}
      />
    </SettingGroup>
  );
}
