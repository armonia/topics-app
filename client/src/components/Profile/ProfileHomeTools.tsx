import { ChevronDown } from 'lucide-react';
import { useMobile } from '../../hooks/useMobile';
import { openUserMenu } from '../../lib/openUserMenu';
import { tabButton } from '../../lib/selectionStyles';
import { InboxBell, toggleInbox, useInboxOpen } from '../Sidebar/Inbox';

/**
 * What the phone's home row used to hold, at the head of the Profile pane.
 *
 * The home lost its top row (09/12, the list runs under the status bar like
 * the Claude app's), and the Profile door is where the person goes for "me and
 * this install": the Topics menu (archived, view, settings, account) and the
 * bell sit here now. Both are doors to the SAME surfaces as before, opened by
 * their buses (`openUserMenu`, the inbox open/close pair) and the bell is the
 * column's own `InboxBell`, never a second copy.
 * The desktop keeps them in the column's header: nothing renders there.
 */
export function ProfileHomeTools() {
  const { isMobile } = useMobile();
  const inboxOpen = useInboxOpen();
  if (!isMobile) return null;
  return (
    <div data-testid="profile-home-tools" className="mb-3 flex items-center justify-between gap-2">
      <button
        type="button"
        onClick={() => openUserMenu()}
        data-testid="sidebar-topics-menu"
        className={`flex min-h-11 items-center gap-1 rounded-lg px-2 -ml-2 ${tabButton(false)}`}
      >
        <span className="text-title font-semibold tracking-[-0.01em] text-app-text">Topics</span>
        <ChevronDown size={14} aria-hidden="true" className="text-app-text-secondary" />
      </button>
      <InboxBell open={inboxOpen} onClick={toggleInbox} isMobile />
    </div>
  );
}
