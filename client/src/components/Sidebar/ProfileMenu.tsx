/**
 * ONE DOOR AT THE FOOT OF THE COLUMN: the user card, and the menu that stands
 * on it. As wide as the card, so as the column, and never under a list's width
 * (MENU-01). The rows are `UserMenuBody`, the same on the phone.
 */
import { PresencePopover } from './PresencePopover';
import { UserMenuBody } from './UserMenuBody';
import type { MenuPreferences } from './menuPreferences';
import type { IdentityMenuData } from '@/hooks/useIdentityMenuData';
import type { UserMenuLevel } from '@/lib/openUserMenu';
import { ConfirmInsidePopoverContext } from '@/hooks/confirmInsidePopover';

/** What the menu needs from `App`, carried down through the foot of the column. */
export interface SidebarCommands {
  preferences: MenuPreferences;
  onOpenChangelog: (version: string) => void;
}

export function ProfileMenu({ anchorEl, onClose, identity, commands, openLevel = null, focusFirstRow = false, focusRequest = 0 }: {
  anchorEl: HTMLElement | null;
  onClose: () => void;
  /** The account, the people and the devices (`useIdentityMenuData`). */
  identity: IdentityMenuData;
  commands: SidebarCommands;
  /** The level `openUserMenu` asked for, open from the first render. */
  openLevel?: UserMenuLevel | null;
  /** Asked for by a command, not by a press on the card: the first row has the focus. */
  focusFirstRow?: boolean;
  /** Changes when the menu is asked for again while open: focus it again. */
  focusRequest?: number;
}) {
  return (
    <PresencePopover anchorEl={anchorEl} onClose={onClose} testId="profile-menu" focusFirstRow={focusFirstRow} focusRequest={focusRequest}>
      {/* A question asked in here («sign out?») is part of the menu: the dialog
          leaves it open, and answering is not a press outside. */}
      <ConfirmInsidePopoverContext.Provider value={true}>
        {/* The sign-in form can make it taller than a short window. */}
        <div className="max-h-[min(75vh,640px)] overflow-y-auto">
          <UserMenuBody data={identity} preferences={commands.preferences} openLevel={openLevel} onClose={onClose} onOpenChangelog={commands.onOpenChangelog} />
        </div>
      </ConfirmInsidePopoverContext.Provider>
    </PresencePopover>
  );
}
