/**
 * THE NOTICES WITH THE APP CLOSED, one row per device: this one first, then the
 * others. Each subscribes by itself and is switched off without touching the
 * rest. The subscribe button is there only when pressing it does something; with
 * the permission denied the row says where the remedy is.
 */
import '../../../lib/i18n-settings-parts-words';
import '../../../lib/i18n-settings-words';
import { Smartphone } from 'lucide-react';
import { usePushNotifications } from '../../../hooks/usePushNotifications';
import { useT } from '../../../hooks/useT';
import type { PushWhenOpen } from '../../../state/pushDevice';
import { DANGER_TEXT, WARNING_TEXT } from '../../../lib/popoverStyles';
import { Button } from '../../../ui/primitives/Button';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { Segmented } from '../../Shared/Segmented';
import { Switch } from '../../Shared/Switch';
import { PreferenceRow } from '../../Sidebar/PreferenceRow';
import { EntryRow, TOUCH } from '../EntryRow';

const TONE = { on: '', off: WARNING_TEXT, blocked: DANGER_TEXT, unavailable: '' } as const;

export function AppClosed() {
  const tr = useT();
  const { status, subscribed, devices, loading, subscribe, unsubscribe, setDevicePrefs } = usePushNotifications();
  const mine = subscribed ? devices.find((d) => d.isThisDevice) : undefined;
  const others = devices.filter((d) => !d.isThisDevice);
  const headline = status.headlineKey ? tr(status.headlineKey) : status.headline;
  const hint = status.hintKey ? tr(status.hintKey) : status.hint;
  return (
    <SettingGroup title={tr('settingsPage.item.noticeAppClosed')} description={tr('settingsPage.appClosed.hint')}>
      <div data-testid="settings-push-devices">
        <EntryRow
          icon={Smartphone} title={tr('notif.level.thisDevice')} data-testid="push-status"
          sub={(
            <>
              <span data-testid="push-status-headline" className={`block ${TONE[status.health]}`}>{headline}</span>
              {hint && <span data-testid="push-status-hint" className="block">{hint}</span>}
            </>
          )}
        >
          {status.canSubscribe && (
            <Button variant="outline" className={TOUCH} testId="push-subscribe" onClick={loading ? false : () => void subscribe()}>{tr('notif.push.enableHere')}</Button>
          )}
          {subscribed && <Button variant="ghost" className={TOUCH} testId="push-unsubscribe" onClick={loading ? false : () => void unsubscribe()}>{tr('settingsPage.appClosed.leave')}</Button>}
          {mine && <Switch checked={mine.enabled} onChange={(v) => void setDevicePrefs(mine.deviceId!, { enabled: v })} label={tr('notif.level.receiveHere')} testId="push-receive-here" />}
        </EntryRow>
      </div>
      {mine && (
        <PreferenceRow wide label={tr('notif.push.whenOpen')} hint={tr('notif.push.oneVoice')}>
          <Segmented<PushWhenOpen>
            value={mine.whenOpen} onChange={(v) => void setDevicePrefs(mine.deviceId!, { whenOpen: v })} ariaLabel={tr('notif.push.whenOpen')} testId="push-when-open"
            options={[{ value: 'native', label: tr('notif.level.whenOpenNative') }, { value: 'in-app', label: tr('notif.level.whenOpenInApp') }]}
          />
        </PreferenceRow>
      )}
      {others.length > 0 && (
        <div data-testid="notif-other-devices" className="divide-y divide-app-border">
          {others.map((d) => (
            <EntryRow key={d.deviceId ?? d.label} icon={Smartphone} title={d.label} data-testid={`push-device-${d.deviceId ?? 'legacy'}`}>
              {d.deviceId && <Switch checked={d.enabled} onChange={(v) => void setDevicePrefs(d.deviceId!, { enabled: v })} label={`${d.label}: ${tr('notif.level.receiveHere')}`} />}
            </EntryRow>
          ))}
        </div>
      )}
    </SettingGroup>
  );
}
