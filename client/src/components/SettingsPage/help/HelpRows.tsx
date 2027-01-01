/** The first-run setup again, the community, and the way to start the app over. */
import '../../../lib/i18n-settings-parts-words';
import { Compass, MessageCircle, Power, RotateCw } from 'lucide-react';
import { useAppVersion } from '../../../hooks/useAppVersion';
import { useT } from '../../../hooks/useT';
import { DISCORD_SUPPORT_INVITE_URL } from '../../../lib/externalLinks';
import { openExternalOnce } from '../../../lib/openExternal';
import { openFirstRun } from '../../../lib/openFirstRun';
import { isDesktop } from '../../../lib/shell';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { PreferenceRow } from '../../Sidebar/PreferenceRow';
import { SettingSpot } from '../SettingSpot';

export function HelpRows() {
  const tr = useT();
  // No development flag here: these rows only reload and restart.
  const { restarting, reload, restart } = useAppVersion(undefined);
  return (
    <SettingGroup title={tr('settingsHelp.more')}>
      <PreferenceRow setting="firstRun" icon={<Compass size={16} />} label={tr('settingsPage.item.firstRun')} hint={tr('settingsHelp.firstRunHint')}>
        <Button variant="outline" className="coarse:h-11" testId="settings-first-run" label={`${tr('settingsHelp.firstRunOpen')}: ${tr('settingsPage.item.firstRun')}`} onClick={openFirstRun}>{tr('settingsHelp.firstRunOpen')}</Button>
      </PreferenceRow>
      <PreferenceRow setting="support" icon={<MessageCircle size={16} />} label={tr('settingsPage.item.support')} hint={tr('settingsHelp.supportHint')}>
        <Button variant="outline" className="coarse:h-11" testId="settings-support" label={`${tr('settingsHelp.supportOpen')}: ${tr('settingsPage.item.support')}`} onClick={() => openExternalOnce(DISCORD_SUPPORT_INVITE_URL)}>{tr('settingsHelp.supportOpen')}</Button>
      </PreferenceRow>
      <SettingSpot id="restart" flush className="divide-y divide-app-border">
        <PreferenceRow icon={<RotateCw size={16} />} label={tr('settingsHelp.reload')} hint={tr('settingsHelp.reloadHint')}>
          <Button variant="outline" className="coarse:h-11" testId="settings-reload" onClick={restarting ? false : () => { void reload(); }}>{tr('settingsHelp.reloadButton')}</Button>
        </PreferenceRow>
        {isDesktop && (
          <PreferenceRow icon={<Power size={16} />} label={tr('statusBar.restartApp')} hint={tr('settingsHelp.restartHint')}>
            <Button variant="outline" className="coarse:h-11" testId="settings-restart" onClick={restarting ? false : () => { void restart(); }}>{tr('settingsHelp.restartButton')}</Button>
          </PreferenceRow>
        )}
      </SettingSpot>
    </SettingGroup>
  );
}
