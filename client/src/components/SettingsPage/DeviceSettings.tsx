/** «Devices»: this one, the others that see your chats, the computers that work for you, the logins they need. */
import { useT } from '../../hooks/useT';
import { SettingGroup } from '../../ui/settings/SettingList';
import { SettingSpot } from './SettingSpot';

export function DeviceSettings() {
  const tr = useT();
  return (
    <>
      <SettingSpot id="thisDevice"><SettingGroup title={tr('settingsPage.item.thisDevice')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="devices"><SettingGroup title={tr('settingsPage.item.devices')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="machines"><SettingGroup title={tr('settingsPage.item.machines')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="accesses"><SettingGroup title={tr('settingsPage.item.accesses')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
    </>
  );
}
