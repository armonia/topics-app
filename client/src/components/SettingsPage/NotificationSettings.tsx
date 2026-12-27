/** «Notifiche»: the notices as they are chosen today, and the two numbers that say how many are waiting. */
import { useAppSettingsPatch } from '../../hooks/useAppSettingsPatch';
import { useT } from '../../hooks/useT';
import { DANGER_TEXT } from '../../lib/popoverStyles';
import { SettingGroup } from '../../ui/settings/SettingList';
import { Select } from '../Shared/Select';
import { NotificationsLevelBody } from '../Sidebar/NotificationsLevelBody';
import { PreferenceRow } from '../Sidebar/PreferenceRow';
import { SettingSpot } from './SettingSpot';
import { NoticeTypes } from './NoticeTypes';
import { useSettingsPageState } from './settingsPageContext';

const SEEN_AFTER_HOURS = [0, 6, 12, 24, 48, 72] as const;

export function NotificationSettings() {
  const tr = useT();
  const { preferences } = useSettingsPageState();
  const { settings, error, patch } = useAppSettingsPatch();
  const hours = settings?.finishedSeenAfterHours ?? 0;
  // A number written by hand elsewhere stays visible as itself.
  const steps = (SEEN_AFTER_HOURS as readonly number[]).includes(hours) ? [...SEEN_AFTER_HOURS] : [...SEEN_AFTER_HOURS, hours].sort((a, b) => a - b);
  return (
    <>
      <SettingSpot id="notices">
        <SettingGroup title={tr('settingsPage.item.notices')}>
          <NotificationsLevelBody preferences={preferences} />
        </SettingGroup>
      </SettingSpot>
      <SettingSpot id="noticeTypes">
        <NoticeTypes />
      </SettingSpot>
      <SettingGroup title={tr('settingsPage.bell')}>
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
      {error && <p role="alert" className={`text-compact ${DANGER_TEXT}`}>{tr('settingsPage.saveFailed')}</p>}
    </>
  );
}
