import { ChevronDown } from 'lucide-react';
import { useMobile } from '../../hooks/useMobile';
import { openUserMenu } from '../../lib/openUserMenu';
import { Button } from '../../ui/primitives/Button';
import { MacLoadLine } from '../Sidebar/MacLoadLine';
import { InboxBell, toggleInbox, useInboxOpen } from '../Sidebar/Inbox';

/**
 * What the phone's home row used to hold, at the head of the Profile pane.
 *
 * The home lost its top row (09/12, the list runs under the status bar like
 * the Claude app's), and the Profile door is where the person goes for "me and
 * this install": the Topics menu (archived, view, settings, account) and the
 * bell sit here now. Both are doors to the SAME surfaces as before, opened by
 * their buses (`openUserMenu`, the inbox open/close pair) and the bell is the
 * column's own `InboxBell`, never a second copy. Under them the Mac's load, in
 * words: its dot used to sit on the door's face.
 * The desktop keeps them in the column's header: nothing renders there.
 */
export function ProfileHomeTools() {
  const { isMobile } = useMobile();
  const inboxOpen = useInboxOpen();
  if (!isMobile) return null;
  return (
    <div data-testid="profile-home-tools" className="mb-3">
      <div className="flex items-center justify-between gap-2">
      <Button
        variant="ghost"
        onClick={() => openUserMenu()}
        testId="sidebar-topics-menu"
        className="min-h-11 -ml-2"
      >
        <span className="text-title font-semibold tracking-[-0.01em] text-app-text">Topics</span>
        <ChevronDown size={14} aria-hidden="true" className="text-app-text-secondary" />
      </Button>
      <InboxBell open={inboxOpen} onClick={toggleInbox} isMobile />
      </div>
      <MacLoadLine />
    </div>
  );
}
