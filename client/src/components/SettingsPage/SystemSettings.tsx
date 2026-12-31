/** «System»: how the ground of the agents is, who works on it and what it costs. */
import { useT } from '../../hooks/useT';
import { SettingGroup } from '../../ui/settings/SettingList';
import { SettingSpot } from './SettingSpot';

export function SystemSettings() {
  const tr = useT();
  return (
    <>
      <SettingSpot id="health"><SettingGroup title={tr('settingsPage.item.health')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="agentsJobs"><SettingGroup title={tr('settingsPage.item.agentsJobs')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="performance"><SettingGroup title={tr('settingsPage.item.performance')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="terminals"><SettingGroup title={tr('settingsPage.item.terminals')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="processes"><SettingGroup title={tr('settingsPage.item.processes')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="diskSpace"><SettingGroup title={tr('settingsPage.item.diskSpace')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
      <SettingSpot id="agentTools"><SettingGroup title={tr('settingsPage.item.agentTools')}><p className="px-3.5 py-3 text-prose text-app-text-secondary">{tr('common.loading')}</p></SettingGroup></SettingSpot>
    </>
  );
}
