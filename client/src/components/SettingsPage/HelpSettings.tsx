/** «Help and version»: the version that runs, the keys, and who to ask. */
import { useT } from '../../hooks/useT';
import { SettingGroup } from '../../ui/settings/SettingList';
import { SettingSpot } from './SettingSpot';

export function HelpSettings() {
  const tr = useT();
  return (
    <>
      <SettingSpot id="version"><SettingGroup title={tr('settingsPage.item.version')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="shortcuts"><SettingGroup title={tr('settingsPage.item.shortcuts')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="firstRun"><SettingGroup title={tr('settingsPage.item.firstRun')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="support"><SettingGroup title={tr('settingsPage.item.support')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="restart"><SettingGroup title={tr('settingsPage.item.restart')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
    </>
  );
}
