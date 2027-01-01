/** Your people: who asks, who is a friend and here now, who you follow and who follows you. */
import '../../../lib/i18n-settings-words';
import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useFriendPresence } from '../../../hooks/useFriendPresence';
import { useLocale, useT } from '../../../hooks/useT';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { timeAgo } from '../../../lib/timeAgo';
import { apriProfilo, type PageProfile } from '../../../state/profileTarget';
import { PressArea } from '../../../ui/primitives/Bare';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import type { SelfState } from '../../Profile/useSelf';
import { PALLINO_OK } from '../../Sidebar/chromeSignals';
import { GroupNote, GroupNotRead } from '../GroupNote';
import { useNow } from '../useNow';
import { PersonLine } from './PersonLine';

export function FriendsBlock({ self }: { self: SelfState }) {
  const tr = useT();
  const locale = useLocale();
  const now = useNow();
  const { friends, incoming, rows, pronto, unread, reload, accept, decline } = useFriendPresence();
  const [busy, setBusy] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);

  const answer = async (id: string, gesture: (id: string) => Promise<unknown>) => {
    setBusy(id);
    setRefused(false);
    try {
      await gesture(id);
    } catch {
      // Refused (the request was withdrawn meanwhile) or unreachable: say so and read again.
      setRefused(true);
      await reload();
    }
    setBusy(null);
  };

  // `rows` carries the order and the presence: who is here first.
  const presence = new Map(rows.map((r) => [r.id, r]));
  const order = new Map(rows.map((r, i) => [r.id, i]));
  const sorted = [...friends].sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));

  const counts = self.me?.counts;
  const follow = (page: PageProfile, label: string, n: number | undefined, testId: string) => (
    <PressArea onClick={() => apriProfilo(page)} data-testid={testId} className="flex min-h-13 w-full items-center gap-3 px-3.5 py-2 text-left transition-colors first:rounded-t-lg last:rounded-b-lg hover:bg-app-hover coarse:min-h-14">
      <span className="min-w-0 flex-1 text-prose text-app-text">{label}</span>
      <span className="text-prose font-semibold tabular-nums text-app-text">{n ?? ''}</span>
      <ChevronRight size={14} aria-hidden="true" className="flex-none text-app-text-muted" />
    </PressArea>
  );

  return (
    <div className="flex flex-col gap-7">
      {!pronto ? (
        <SettingGroup title={tr('settingsPage.item.friends')}>
          <GroupNotRead state={unread ? 'failed' : 'reading'} reread={reload} testId="settings-friends" />
        </SettingGroup>
      ) : (
        <>
          {incoming.length > 0 && (
            <SettingGroup title={tr('profile.friend.incoming')}>
              {incoming.map((p) => (
                <PersonLine key={p.id} person={p} testId={`settings-request-${p.id}`} line={tr('profile.friend.wantsToBeFriends')}>
                  <Button variant="outline" className="coarse:h-11" testId={`settings-friend-decline-${p.id}`} onClick={busy === p.id ? false : () => { void answer(p.id, decline); }}>{tr('profile.friend.decline')}</Button>
                  <Button variant="primary" className="coarse:h-11" testId={`settings-friend-accept-${p.id}`} onClick={busy === p.id ? false : () => { void answer(p.id, accept); }}>{tr('profile.friend.accept')}</Button>
                </PersonLine>
              ))}
            </SettingGroup>
          )}
          {refused && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{tr('settingsPeople.answerFailed')}</p>}
          <SettingGroup
            title={tr('settingsPage.item.friends')}
            actions={<Button variant="outline" className="coarse:h-11" testId="settings-people-find" onClick={() => apriProfilo('people')}>{tr('settingsPeople.find')}</Button>}
          >
            {sorted.length === 0 ? <GroupNote testId="settings-friends-empty">{tr('settingsPeople.noFriends')}</GroupNote> : sorted.map((p) => {
              const seen = presence.get(p.id);
              return (
                <PersonLine
                  key={p.id} person={p} testId={`settings-friend-${p.id}`}
                  line={seen?.presente ? (
                    <span className="flex items-center gap-1.5"><span aria-hidden="true" className={`h-2 w-2 flex-none rounded-full ${PALLINO_OK}`} />{tr('profile.online')}</span>
                  ) : seen?.vistoA ? tr('settingsPeople.seen', { when: timeAgo(seen.vistoA, now, locale) }) : null}
                />
              );
            })}
          </SettingGroup>
        </>
      )}
      <SettingGroup title={tr('settingsPeople.follows')}>
        {follow('followingList', tr('settingsPeople.following'), counts?.following, 'settings-following')}
        {follow('followersList', tr('settingsPeople.followers'), counts?.followers, 'settings-followers')}
      </SettingGroup>
    </div>
  );
}
