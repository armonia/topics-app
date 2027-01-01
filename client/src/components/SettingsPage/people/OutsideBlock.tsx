/** What somebody outside Topics sees of you: each thing with its state and its one gesture, the rest in the Profile. */
import '../../../lib/i18n-people-words';
import { useState } from 'react';
import { Globe, MessageCircle } from 'lucide-react';
import { useT } from '../../../hooks/useT';
import { copyText } from '../../../lib/clipboard';
import { DANGER_TEXT } from '../../../lib/popoverStyles';
import { apriProfilo } from '../../../state/profileTarget';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { useDiscordPresence } from '../../Settings/useDiscordPresence';
import { usePublicPage } from '../../Settings/usePublicPage';
import { PreferenceRow, SwitchRow } from '../../Sidebar/PreferenceRow';
import { GroupNotRead } from '../GroupNote';

export function OutsideBlock() {
  const tr = useT();
  const page = usePublicPage();
  const discord = useDiscordPresence();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    setCopied(await copyText(page.url ?? ''));
    setTimeout(() => setCopied(false), 2000);
  };
  const reach = page.reach === 'public' ? 'profile.public.hint' : page.reach === 'lan' ? 'profile.public.hintLanOnly' : 'profile.public.hintThisComputer';
  const status = discord.status;
  const connection = status?.connection ?? 'off';
  return (
    <SettingGroup
      title={tr('settingsPage.item.outside')}
      description={tr('settingsPeople.outside.hint')}
      actions={<Button variant="outline" className="coarse:h-11" testId="settings-outside-more" onClick={() => apriProfilo('outside')}>{tr('settingsPeople.outside.more')}</Button>}
    >
      {!page.known ? <GroupNotRead state={page.failed ? 'failed' : 'reading'} reread={page.reread} testId="settings-public" /> : (
        <PreferenceRow
          testId="settings-public-page"
          icon={<Globe size={16} />}
          label={tr('settingsPeople.outside.page')}
          hint={(
            <>
              <span className="block">{page.token ? tr(reach) : tr('settingsPeople.outside.unpublished')}</span>
              {page.error && <span role="alert" className={`block ${DANGER_TEXT}`}>{page.error}</span>}
            </>
          )}
        >
          {page.token ? (
            <Button variant="outline" className="coarse:h-11" testId="settings-public-copy" onClick={() => { void copy(); }}>{tr(copied ? 'profile.public.copied' : 'profile.public.copy')}</Button>
          ) : (
            <Button variant="outline" className="coarse:h-11" testId="settings-public-publish" onClick={page.busy ? false : () => { void page.publish(); }}>{tr(page.busy ? 'profile.public.publishing' : 'profile.public.publish')}</Button>
          )}
        </PreferenceRow>
      )}
      {!status ? <GroupNotRead state={discord.error ? 'failed' : 'reading'} reread={discord.reread} testId="settings-discord" /> : (
        <SwitchRow
          testId="settings-discord"
          icon={<MessageCircle size={16} />}
          label={tr('settingsPeople.outside.discord')}
          hint={(
            <>
              <span className="block" data-testid="settings-discord-state">{tr(`discord.state.${connection}`)}{connection === 'connected' && status.user?.username ? ` · ${status.user.username}` : ''}</span>
              {status.enabled && status.lastError && connection !== 'connected' && <span className="block">{status.lastError}</span>}
              {discord.error && <span role="alert" className={`block ${DANGER_TEXT}`}>{discord.error}</span>}
            </>
          )}
          checked={status.enabled} disabled={discord.busy} onChange={(v) => { void discord.save({ discordPresenceEnabled: v }); }}
        />
      )}
    </SettingGroup>
  );
}
