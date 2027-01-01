/** «Friends and organizations»: who waits for your answer, otherwise how many are here now, otherwise nothing. Opens «Profile and plan» on the friends. */
import '../../lib/i18n-user-menu-words';
import { Users } from 'lucide-react';
import type { IdentityMenuData } from '../../hooks/useIdentityMenuData';
import { useT } from '../../hooks/useT';
import { SUCCESS_TEXT, WARNING_TEXT } from '../../lib/popoverStyles';
import { openSettingsPlace } from '../SettingsPage/settingsNav';
import { MenuRowButton } from '../Shared/MenuRowButton';

export function PeopleRow({ data, isMobile, onClose }: { data: IdentityMenuData; isMobile: boolean; onClose: () => void }) {
  const tr = useT();
  const waiting = data.friends.incoming.length;
  return (
    <MenuRowButton testId="menu-people" isMobile={isMobile} onClick={() => { onClose(); openSettingsPlace('people', 'friends'); }}>
      <Users size={14} className="flex-shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-left">{tr('userBar.people')}</span>
      {waiting > 0
        ? <span data-testid="account-requests" title={tr('statusBar.friends.pending', { n: waiting })} className={`flex-shrink-0 tabular-nums ${WARNING_TEXT}`}>{tr('statusBar.friends.pendingCount', { n: waiting })}</span>
        : data.here > 0 && <span data-testid="menu-people-here" className={`flex-shrink-0 tabular-nums ${SUCCESS_TEXT}`}>{tr('userBar.here', { n: data.here })}</span>}
    </MenuRowButton>
  );
}
