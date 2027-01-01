/** What your profile publishes, beside the card another person would see. */
import '../../../lib/i18n-settings-words';
import type { PersonWithProfile, ProfilePrivacy } from '../../../lib/api';
import { useLocale, useT } from '../../../hooks/useT';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { PersonAvatar } from '../../Profile/PersonAvatar';
import { usePrivacy } from '../../Profile/usePrivacy';
import type { SelfState } from '../../Profile/useSelf';
import { PALLINO_OK } from '../../Sidebar/chromeSignals';
import { SwitchRow } from '../../Sidebar/PreferenceRow';
import { GroupNote, GroupNotRead } from '../GroupNote';

const FIELDS: ReadonlyArray<keyof ProfilePrivacy> = ['showProfile', 'showPresence', 'showStats', 'showFollowers', 'showEmail'];

export function PrivacyBlock({ self }: { self: SelfState }) {
  const tr = useT();
  const meId = self.me?.id ?? null;
  const { privacy, error, saving, toggle, reread } = usePrivacy(meId);
  const readFailed = self.error !== null || (error && !privacy);
  const again = () => { if (self.error !== null) self.reload(); else reread(); };
  return (
    <SettingGroup title={tr('settingsPage.item.privacy')} plain>
      {!self.me || !privacy ? (
        <div className="rounded-lg border border-app-border bg-surface">
          {self.ready && !self.me && self.error === null
            ? <GroupNote>{tr('profile.notFound')}</GroupNote>
            : <GroupNotRead state={readFailed ? 'failed' : 'reading'} reread={again} testId="settings-privacy" />}
        </div>
      ) : (
        <div className="grid gap-4 @3xl:grid-cols-[minmax(0,1fr)_16rem] @3xl:items-start">
          <div className="min-w-0">
            <div className="min-w-0 divide-y divide-app-border rounded-lg border border-app-border bg-surface">
              {FIELDS.map((field) => (
                <SwitchRow
                  key={field} label={tr(`privacy.${field}.label`)} hint={tr(`privacy.${field}.help`)} testId={`settings-privacy-${field}`}
                  checked={privacy[field]} disabled={saving} onChange={() => { void toggle(field); }}
                />
              ))}
            </div>
            {error && <p role="alert" className={`mt-2 text-compact ${DANGER_TEXT}`}>{tr('privacy.failed')}</p>}
          </div>
          <Preview me={self.me} privacy={privacy} />
        </div>
      )}
    </SettingGroup>
  );
}

/** The card as it looks from outside: each line is there only while its switch is on. */
function Preview({ me, privacy }: { me: PersonWithProfile; privacy: ProfilePrivacy }) {
  const tr = useT();
  const locale = useLocale();
  const n = (value: number) => value.toLocaleString(locale, { useGrouping: 'always' });
  return (
    <div data-testid="settings-privacy-preview" className="rounded-lg bg-black/10 p-4 dark:bg-black/30">
      <p className="mb-2 text-compact text-app-text-secondary">{tr('settingsPeople.preview')}</p>
      <div className="rounded-lg bg-surface p-4 shadow-lg">
        {!privacy.showProfile ? <p className="text-compact text-app-text-secondary">{tr('settingsPeople.preview.hidden')}</p> : (
          <>
            <PersonAvatar github={me.github} name={me.github?.name || me.displayName} size={48} />
            <p className="mt-2.5 truncate text-body-lg font-semibold text-app-text">{me.github?.name || me.displayName}</p>
            {privacy.showEmail && me.email && <p className="truncate text-compact text-app-text-secondary">{me.email}</p>}
            {privacy.showPresence && (
              <p className="flex items-center gap-1.5 text-compact text-app-text"><span aria-hidden="true" className={`h-2 w-2 flex-none rounded-full ${PALLINO_OK}`} />{tr('profile.online')}</p>
            )}
            {privacy.showFollowers && me.counts && (
              <p className="mt-2 text-compact text-app-text-secondary">
                <b className="text-app-text">{n(me.counts.followers)}</b> {tr('settingsPeople.preview.followers')} · <b className="text-app-text">{n(me.counts.following)}</b> {tr('settingsPeople.preview.following')}
              </p>
            )}
            {privacy.showStats && me.stats && (
              <p className="text-compact text-app-text-secondary"><b className="text-app-text">{n(me.stats.prompts)}</b> {tr('settingsPeople.preview.prompts')}</p>
            )}
          </>
        )}
      </div>
    </div>
  );
}
