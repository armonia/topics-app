/** What the computer's own system says of Topics' banners: the permission, and the focus Topics cannot read. */
import '../../../lib/i18n-settings-words';
import { useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Moon } from 'lucide-react';
import { notificationStatus, requestNotificationPermission, type NativeNotificationStatus } from '../../../lib/shell/app';
import { describeNativeNotifications } from '../../../lib/notificationStatus';
import { notificationPermissionAction } from '../../../lib/notificationPermission';
import { focusGateState, FULL_DISK_ACCESS_URL, type FocusGateState } from '../../../lib/shell/focus';
import { openExternalOnce } from '../../../lib/openExternal';
import { useT } from '../../../hooks/useT';

const NOTE = 'flex items-start gap-2 px-3.5 py-2.5 text-compact leading-snug';
const ACTION = 'mt-1.5 rounded-lg bg-primary px-2.5 py-1 text-compact font-medium text-on-primary hover:bg-primary-hover disabled:opacity-50 coarse:min-h-11 coarse:px-3';

/**
 * The true state of the native banner chain, and the one action it allows.
 *
 * Read from the shell (`notification_status`); the button acts on the
 * permission and the level redraws from the status that call returns, so it
 * tells the truth right after the click. Which button, if any, is decided by
 * `notificationPermissionAction`.
 */
export function NativeBannerStatus() {
  const tr = useT();
  const [status, setStatus] = useState<NativeNotificationStatus | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    void notificationStatus().then((s) => { if (alive.current) setStatus(s); });
    return () => { alive.current = false; };
  }, []);

  const act = async () => {
    setBusy(true);
    try {
      const next = await requestNotificationPermission();
      if (alive.current) setStatus(next);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  // Still in flight: a diagnosis not yet read is not drawn.
  if (status === undefined) return null;

  const verdict = describeNativeNotifications(status);
  const action = notificationPermissionAction(status);
  const tone = {
    ok: 'text-app-text-secondary',
    degraded: 'text-amber-800 dark:text-amber-400',
    broken: 'text-red-700 dark:text-red-400',
    unknown: 'text-app-text-secondary',
  }[verdict.health];

  return (
    <div data-testid="notif-native-status" className={`${NOTE}`}>
      {verdict.health === 'ok'
        ? <Check size={12} className={`mt-px shrink-0 ${tone}`} />
        : <AlertCircle size={12} className={`mt-px shrink-0 ${tone}`} />}
      <div className="min-w-0">
        <div className={tone}>{verdict.headline}</div>
        {verdict.hint && <div className="mt-0.5 text-app-text-secondary">{verdict.hint}</div>}
        {status?.logPath && verdict.health !== 'ok' && (
          <div className="mt-0.5 break-all font-mono text-mini text-app-text-secondary">{status.logPath}</div>
        )}
        {action.kind !== 'none' && (
          <button
            type="button"
            disabled={busy}
            data-testid="notif-permission-action"
            onClick={() => { void act(); }}
            className={ACTION}
          >{tr(action.labelKey)}</button>
        )}
      </div>
    </div>
  );
}

/**
 * The «Do not disturb» gate, only when there is something to say: the Focus
 * state lives behind macOS privacy, and without Full Disk Access the gate
 * stays open (banners keep coming during a Focus). The grant stays a gesture of
 * the person; the app can only lead them there.
 */
export function FocusGateStatus() {
  const tr = useT();
  const [state, setState] = useState<FocusGateState>(() => focusGateState());
  useEffect(() => {
    // The first read is asynchronous: poll until it has landed.
    if (state !== 'pending') return;
    const timer = setInterval(() => {
      const next = focusGateState();
      if (next !== 'pending') { setState(next); clearInterval(timer); }
    }, 400);
    return () => clearInterval(timer);
  }, [state]);

  if (state !== 'blocked') return null;

  return (
    <div data-testid="notif-focus-gate" className={`${NOTE} text-app-text-secondary`}>
      <Moon size={12} className="mt-px shrink-0" />
      <div className="min-w-0">
        {tr('notif.focus.blurb')}{' '}
        <button
          type="button"
          onClick={() => openExternalOnce(FULL_DISK_ACCESS_URL)}
          className="underline underline-offset-2 hover:text-app-text"
        >{tr('notif.focus.grant')}</button>
        {tr('notif.focus.thenRestart')}
      </div>
    </div>
  );
}
