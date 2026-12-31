/** «Notifications»: the one switch over all, what arrives where and how it sounds, then the cases that have a rule of their own. */
import '../../lib/i18n-settings-words';
import { useAppSettingsPatch } from '../../hooks/useAppSettingsPatch';
import { useT } from '../../hooks/useT';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { SettingGroup } from '../../ui/settings/SettingList';
import { Select } from '../Shared/Select';
import { PreferenceRow, SwitchRow } from '../Sidebar/PreferenceRow';
import { AppClosed } from './notices/AppClosed';
import { FocusGateStatus, NativeBannerStatus } from './notices/ComputerNotices';
import { MutedProjects } from './notices/MutedProjects';
import { ProxyAlerts } from './notices/ProxyAlerts';
import { SettingSpot } from './SettingSpot';
import { NoticeTypes } from './NoticeTypes';
import { useSettingsPageState } from './settingsPageContext';

const SEEN_AFTER_HOURS = [0, 6, 12, 24, 48, 72] as const;

export function NotificationSettings() {
  const tr = useT();
  const { preferences: { settings: mine, onSettingChange } } = useSettingsPageState();
  const { settings, error, patch } = useAppSettingsPatch();
  const on = mine.notificationsEnabled;
  const hours = settings?.finishedSeenAfterHours ?? 0;
  // A number written by hand elsewhere stays visible as itself.
  const steps = (SEEN_AFTER_HOURS as readonly number[]).includes(hours) ? [...SEEN_AFTER_HOURS] : [...SEEN_AFTER_HOURS, hours].sort((a, b) => a - b);
  return (
    <>
      <SettingSpot id="notices">
        <SettingGroup>
          <SwitchRow label={tr('settingsPage.notices.all')} hint={tr('settingsPage.notices.allHint')} checked={on} onChange={(v) => onSettingChange('notificationsEnabled', v)} testId="notif-enabled" />
          <NativeBannerStatus />
          <FocusGateStatus />
        </SettingGroup>
      </SettingSpot>
      <SettingSpot id="noticeTypes">
        <NoticeTypes on={on} heard={mine.notificationsSound} />
      </SettingSpot>
      <SettingSpot id="noticeWhileOpen">
        <SettingGroup title={tr('settingsPage.item.noticeWhileOpen')}>
          <SwitchRow label={tr('notif.level.sound')} hint={tr('settingsPage.notices.soundHint')} checked={mine.notificationsSound} disabled={!on} onChange={(v) => onSettingChange('notificationsSound', v)} testId="notif-sound" />
          <SwitchRow label={tr('notif.level.focused')} hint={tr('settingsPage.notices.focusedHint')} checked={mine.notifyEvenWhenFocused} disabled={!on} onChange={(v) => onSettingChange('notifyEvenWhenFocused', v)} testId="notif-focused" />
          <ProxyAlerts />
          <PreferenceRow setting="dockCount" label={tr('settingsPage.item.dockCount')} hint={tr('settingsPage.dockCount.hint')}>
            <Select
              value={settings?.dockCount ?? 'lit'} disabled={!settings} ariaLabel={tr('settingsPage.item.dockCount')} testId="settings-dock-count" align="right"
              onChange={(v) => { void patch({ dockCount: v === 'lit' ? null : v }); }}
              options={[{ value: 'lit', label: tr('settingsPage.dockCount.lit') }, { value: 'needs-you', label: tr('settingsPage.dockCount.needsYou') }]}
            />
          </PreferenceRow>
          <PreferenceRow setting="finishedSeen" label={tr('settingsPage.item.finishedSeen')} hint={tr('settingsPage.finishedSeen.hint')}>
            <Select
              value={String(hours)} disabled={!settings} ariaLabel={tr('settingsPage.item.finishedSeen')} testId="settings-finished-seen" align="right"
              onChange={(v) => { void patch({ finishedSeenAfterHours: Number(v) || null }); }}
              options={steps.map((n) => ({ value: String(n), label: n === 0 ? tr('settingsPage.never') : tr('settingsPage.hours', { n }) }))}
            />
          </PreferenceRow>
        </SettingGroup>
      </SettingSpot>
      <SettingSpot id="noticeAppClosed"><AppClosed /></SettingSpot>
      <MutedProjects muted={mine.mutedProjects ?? []} onChange={(next) => onSettingChange('mutedProjects', next)} />
      {error && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{tr('settingsPage.saveFailed')}</p>}
    </>
  );
}
