/**
 * THE ACCOUNT AND THE COMPUTER: what is looked at now and then, and so left the
 * user menu (SETPAGE-08). Each row opens what it always opened.
 */
import '../../../lib/i18n-disk-words';
import '../../../lib/i18n-settings-words';
import { HardDrive, Wrench } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { ConfirmInsidePopoverContext } from '../../../hooks/confirmInsidePopover';
import { openHome } from '../../../lib/openHome';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { MenuRowButton } from '../../Shared/MenuRowButton';
import { PlanLevel } from '../../Sidebar/FormLevels';
import { SystemMenuItem } from '../../Sidebar/SystemMenuItem';
import { openSystemPlace } from '../../System/systemNav';
import { SettingSpot } from '../SettingSpot';

export function AccountAndComputer() {
  const tr = useT();
  return (
    <SettingGroup title={tr('settingsPage.agents.computer')}>
      {/* The plan's form asks before it removes a licence: its level stays behind the question. */}
      <SettingSpot id="plan" className="rounded-none">
        <ConfirmInsidePopoverContext.Provider value={true}><PlanLevel /></ConfirmInsidePopoverContext.Provider>
      </SettingSpot>
      <SettingSpot id="agentTools" className="rounded-none">
        <MenuRowButton testId="topics-menu-agent-tools" onClick={() => openSystemPlace('tools')}>
          <Wrench size={14} className="flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-left">{tr('agentTools.row')}</span>
        </MenuRowButton>
      </SettingSpot>
      <SettingSpot id="system" className="rounded-none"><SystemMenuItem /></SettingSpot>
      <SettingSpot id="diskSpace" className="rounded-none">
        <MenuRowButton testId="settings-disk-space" onClick={() => openHome('disk')}>
          <HardDrive size={14} className="flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-left">{tr('home.disk')}</span>
        </MenuRowButton>
      </SettingSpot>
    </SettingGroup>
  );
}
