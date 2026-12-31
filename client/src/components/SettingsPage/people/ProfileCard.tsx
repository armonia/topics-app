/** Who you are, the account behind it, and the door to your Profile. */
import '../../../lib/i18n-settings-words';
import { useEffect, useState } from 'react';
import { mostraSezione as accountsExist } from '../../Settings/accountState';
import { useAccountLink } from '../../../hooks/useAccountLink';
import { useT } from '../../../hooks/useT';
import { getSession, subscribeSession } from '../../../lib/auth/session';
import { apriProfilo } from '../../../state/profileTarget';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import type { SelfState } from '../../Profile/useSelf';
import { etichettaIdentita } from '../../Sidebar/identityLabel';
import { GroupNote, GroupNotRead } from '../GroupNote';
import { AccountAccess } from './AccountAccess';

export function ProfileCard({ self }: { self: SelfState }) {
  const tr = useT();
  const [session, setSession] = useState(getSession);
  useEffect(() => subscribeSession(setSession), []);
  const link = useAccountLink();
  const account = link.state;
  const who = etichettaIdentita(self.me, session);
  const line = account?.linked ? tr('settingsPeople.signedInAs', { email: account.email ?? '' })
    : accountsExist(account) ? tr('settingsPeople.notSignedIn')
    : self.me?.githubLogin ? `@${self.me.githubLogin}`
    : tr('settingsPeople.localProfile');
  return (
    <SettingGroup title={tr('settingsPage.item.profileCard')}>
      {!self.ready || self.error !== null
        ? <GroupNotRead state={self.error !== null ? 'failed' : 'reading'} reread={self.reload} testId="settings-profile" />
        : !self.me ? <GroupNote>{tr('profile.notFound')}</GroupNote> : (
          <div data-testid="settings-profile-card" className="flex flex-wrap items-center gap-x-4 gap-y-3 px-4 py-4">
            {who.avatarUrl
              ? <img src={who.avatarUrl} alt="" className="h-14 w-14 flex-none rounded-full object-cover" />
              : <span aria-hidden="true" className="flex h-14 w-14 flex-none items-center justify-center rounded-full bg-primary text-title font-semibold text-on-primary">{who.iniziali || '?'}</span>}
            <div className="min-w-40 flex-1">
              <p className="truncate text-title font-semibold text-app-text">{who.nome}</p>
              <p data-testid="settings-profile-line" className="text-compact leading-4.5 text-app-text-secondary wrap-anywhere">{line}</p>
            </div>
            <Button variant="outline" className="coarse:h-11" testId="settings-profile-edit" onClick={() => apriProfilo('profile')}>{tr('settingsPeople.edit')}</Button>
          </div>
        )}
      <AccountAccess link={link} />
    </SettingGroup>
  );
}
