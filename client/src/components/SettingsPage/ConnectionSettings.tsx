/** «Connections»: what the agents may reach outside Topics. */
import { useT } from '../../hooks/useT';
import { SettingGroup } from '../../ui/settings/SettingList';
import { SettingSpot } from './SettingSpot';

export function ConnectionSettings() {
  const tr = useT();
  return (
    <>
      <SettingSpot id="mcpServers"><SettingGroup title={tr('settingsPage.item.mcpServers')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="calendar"><SettingGroup title={tr('settingsPage.item.calendar')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="mailRules"><SettingGroup title={tr('settingsPage.item.mailRules')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
    </>
  );
}
