/**
 * THE USER MENU, written once and hung in two places: over the user card on the
 * desktop (`ProfileMenu`), in the sheet of the title on the phone.
 *
 * Six rows, and each one is a door (USERMENU-01): you, the usage, the people,
 * the settings, the system, help with the version. What changes by itself and is
 * read at a glance is here; what is set now and then is in the Settings. A press
 * opens the page and closes the menu; there is no level inside it. A row says
 * one fact at its end or none.
 */
import '../../lib/i18n-user-menu-words';
import { LifeBuoy, ShieldCheck } from 'lucide-react';
import { useAppVersion } from '@/hooks/useAppVersion';
import type { IdentityMenuData } from '@/hooks/useIdentityMenuData';
import { useT } from '@/hooks/useT';
import { WARNING_TEXT } from '@/lib/popoverStyles';
import { openSettingsPlace } from '../SettingsPage/settingsNav';
import { MenuRowButton } from '../Shared/MenuRowButton';
import { PeopleRow } from './PeopleRow';
import { PersonRow } from './PersonRow';
import { SettingsRow } from './SettingsRow';
import { SystemProblemCount } from './SystemProblemCount';
import { WeekUseRow } from './WeekUseRow';

export interface UserMenuBodyProps {
  data: IdentityMenuData;
  isMobile?: boolean;
  onClose: () => void;
}

export function UserMenuBody({ data, isMobile = false, onClose }: UserMenuBodyProps) {
  const tr = useT();
  return (
    <>
      <PersonRow data={data} onClose={onClose} />
      <div data-testid="user-menu-rows" className="border-t border-app-border py-1">
        <WeekUseRow isMobile={isMobile} onClose={onClose} />
        <PeopleRow data={data} isMobile={isMobile} onClose={onClose} />
        <SettingsRow isMobile={isMobile} onClose={onClose} />
        <MenuRowButton testId="menu-system-status" isMobile={isMobile} onClick={() => { onClose(); openSettingsPlace('system'); }}>
          <ShieldCheck size={14} className="flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-left">{tr('system.row')}</span>
          <SystemProblemCount testId="menu-system-problems" />
        </MenuRowButton>
        <MenuRowButton testId="menu-version" isMobile={isMobile} onClick={() => { onClose(); openSettingsPlace('help'); }}>
          <LifeBuoy size={14} className="flex-shrink-0" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-left">{tr('userBar.help')}</span>
          <VersionTail />
        </MenuRowButton>
      </div>
    </>
  );
}

/** The update that waits, or the number that runs. A bundle behind its server says so with the colour; the page says it in words. */
function VersionTail() {
  const tr = useT();
  const { version, drift, updateAvailable } = useAppVersion(undefined);
  return (
    <span
      data-testid="menu-version-tail"
      data-update={updateAvailable || undefined}
      className={`flex-shrink-0 tabular-nums ${updateAvailable ? 'text-primary' : drift ? WARNING_TEXT : 'text-app-text-secondary'}`}
    >
      {updateAvailable ? tr('userBar.updateReady') : `v${version}`}
    </span>
  );
}
