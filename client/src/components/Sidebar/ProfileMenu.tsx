/**
 * ONE DOOR AT THE FOOT OF THE COLUMN: the user card, and the menu that stands
 * on it. As wide as the card, so as the column, and never under a list's width
 * (MENU-01). The rows are `UserMenuBody`, the same on the phone.
 */
import { PresencePopover } from './PresencePopover';
import { UserMenuBody } from './UserMenuBody';
import type { IdentityMenuData } from '@/hooks/useIdentityMenuData';

export function ProfileMenu({ anchorEl, onClose, identity, focusFirstRow = false, focusRequest = 0 }: {
  anchorEl: HTMLElement | null;
  onClose: () => void;
  /** The account and the people (`useIdentityMenuData`). */
  identity: IdentityMenuData;
  /** Asked for by a command, not by a press on the card: the first row has the focus. */
  focusFirstRow?: boolean;
  /** Changes when the menu is asked for again while open: focus it again. */
  focusRequest?: number;
}) {
  return (
    <PresencePopover anchorEl={anchorEl} onClose={onClose} testId="profile-menu" focusFirstRow={focusFirstRow} focusRequest={focusRequest}>
      <UserMenuBody data={identity} onClose={onClose} />
    </PresencePopover>
  );
}
