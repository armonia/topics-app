/**
 * YOU, at the top of the user menu: the face, the name and the account behind
 * it, one row that opens «Profile and plan». Signing in and out is there
 * (`SettingsPage/people/AccountAccess`), so a row is all the menu needs, linked
 * or not. When somebody waits for an answer the row says so and opens on them.
 */
import { Mail, ShieldCheck } from 'lucide-react';
import { mostraSezione as accountsExist } from '@/components/Settings/accountState';
import { useAccountLink } from '@/hooks/useAccountLink';
import type { IdentityMenuData } from '@/hooks/useIdentityMenuData';
import { useT } from '@/hooks/useT';
import { PressArea } from '../../ui/primitives/Bare';
import { openSettingsPlace } from '../SettingsPage/settingsNav';
import { SEGNALE_ATTESA } from './chromeSignals';

export function PersonRow({ data, onClose }: { data: IdentityMenuData; onClose: () => void }) {
  const tr = useT();
  const { state: account } = useAccountLink();
  const { who } = data;
  const waiting = data.friends.incoming.length;
  const linked = !!account?.linked;
  return (
    <PressArea
      onClick={() => { onClose(); openSettingsPlace('people', waiting > 0 ? 'friends' : null); }}
      data-testid="account-identity"
      // The row the user menu opens on when a command asks for it: once it has
      // the focus, `PresencePopover` stops following the first row.
      data-menu-first-row=""
      className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-app-hover transition-colors"
    >
      {who.avatarUrl
        ? <img src={who.avatarUrl} alt="" className="h-8 w-8 flex-shrink-0 rounded-full object-cover" />
        : <span className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full bg-primary text-compact font-semibold leading-none text-white">
            {who.iniziali || '?'}
          </span>}
      <span className="flex min-w-0 flex-1 flex-col">
        {/* The session can still be on its way: the row is there from the first
            frame, so nothing under it moves when the name arrives. */}
        <span className="truncate text-prose font-medium text-app-text">{who.nome || tr('settingsPage.section.people')}</span>
        {/* Only where accounts exist: on the free plan the name stands alone. */}
        {accountsExist(account) && (
          <span className={`flex min-w-0 items-center gap-1 text-mini ${linked ? 'text-app-text-secondary' : 'text-app-text-muted'}`}>
            {linked
              ? <ShieldCheck size={11} className="flex-shrink-0 text-app-text-muted" aria-hidden="true" />
              : <Mail size={11} className="flex-shrink-0 text-app-text-muted" aria-hidden="true" />}
            <span data-testid="account-line" className="truncate">{linked ? account?.email ?? '' : tr('account.notLinked')}</span>
          </span>
        )}
      </span>
      {waiting > 0 && (
        <span data-testid="account-requests" title={tr('statusBar.friends.pending', { n: waiting })} className={`flex-shrink-0 text-compact tabular-nums ${SEGNALE_ATTESA}`}>
          {tr('statusBar.friends.pendingCount', { n: waiting })}
        </span>
      )}
    </PressArea>
  );
}
