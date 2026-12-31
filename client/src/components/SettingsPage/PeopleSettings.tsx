/** «Profile and plan»: you, your plan, your people, and what others see of you. */
import { useT } from '../../hooks/useT';
import { SettingGroup } from '../../ui/settings/SettingList';
import { SettingSpot } from './SettingSpot';

export function PeopleSettings() {
  const tr = useT();
  return (
    <>
      <SettingSpot id="profileCard"><SettingGroup title={tr('settingsPage.item.profileCard')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="plan"><SettingGroup title={tr('settingsPage.item.plan')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="friends"><SettingGroup title={tr('settingsPage.item.friends')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="organizations"><SettingGroup title={tr('settingsPage.item.organizations')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="privacy"><SettingGroup title={tr('settingsPage.item.privacy')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="outside"><SettingGroup title={tr('settingsPage.item.outside')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
    </>
  );
}
