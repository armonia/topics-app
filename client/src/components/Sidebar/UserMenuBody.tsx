/**
 * THE USER MENU, written once and hung in two places: over the user card on the
 * desktop (`ProfileMenu`), in the sheet of the title on the phone.
 *
 * Who you are, then four rows (USERMENU-01): the settings, the system, the
 * devices, help with the version. What is read or chosen now and then is one
 * press further, in the page the row opens; a row says one fact at its end or
 * none. Usage and quotas are in Settings, friends and organizations in the
 * profile the first row opens.
 */
import type { IdentityMenuData } from '@/hooks/useIdentityMenuData';
import type { UserMenuLevel } from '@/lib/openUserMenu';
import { AccountHeader, MachineRows } from './IdentityMenuItems';
import type { MenuPreferences } from './menuPreferences';
import { SettingsRow } from './SettingsRow';
import { SidebarSystemMenu } from './SidebarSystemMenu';

export interface UserMenuBodyProps {
  data: IdentityMenuData;
  preferences: MenuPreferences;
  isMobile?: boolean;
  /** The level `openUserMenu` asked for, open from the first render. */
  openLevel?: UserMenuLevel | null;
  onClose: () => void;
  onOpenChangelog: (version: string) => void;
}

export function UserMenuBody({ data, preferences, isMobile = false, openLevel = null, onClose, onOpenChangelog }: UserMenuBodyProps) {
  const paired = data.session.status === 'paired';
  return (
    <>
      {paired && (
        <>
          <AccountHeader data={data} onClose={onClose} />
          <div className="border-t border-app-border" />
        </>
      )}
      <div className="py-1">
        <SettingsRow isMobile={isMobile} onClose={onClose} />
        <SidebarSystemMenu
          isMobile={isMobile}
          terminals={preferences.settings.showLiveTerminals !== false}
          openLevel={openLevel}
          onNavigate={onClose}
          onOpenChangelog={(version) => { onClose(); onOpenChangelog(version); }}
          beforeVersion={paired && <MachineRows data={data} openLevel={openLevel} />}
        />
      </div>
    </>
  );
}
