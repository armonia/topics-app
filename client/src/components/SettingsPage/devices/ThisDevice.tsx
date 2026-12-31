/**
 * THE ONE IN YOUR HAND: the computer the server runs on, or the paired device
 * this page is open on. The computer has no row in the database, so it has no
 * rename and no revoke; it carries the security mark its machine row carries.
 */
import { useEffect, useState } from 'react';
import { Pencil } from 'lucide-react';
import { useActiveLocale, useT } from '../../../hooks/useT';
import { useDeviceEdit, type RunDeviceGesture } from '../../../hooks/useDeviceEdit';
import { getSession, subscribeSession } from '../../../lib/auth/session';
import type { DevicesSnapshot, PairedDevice } from '../../../lib/devicesRead';
import { deviceSeenLine } from '../../../lib/deviceAudit';
import { apiFetch } from '../../../lib/shell/net';
import { healthOf, useMachineHealth } from '../../../state/machineHealthStore';
import { useMachines } from '../../../state/machinesStore';
import { AppPreview } from '../../../ui/settings/AppPreview';
import { Button } from '../../../ui/primitives/Button';
import { SecurityRow } from '../../Sidebar/MachineSecurityMark';
import { usePreviewRows, usePreviewWords, useThemeOnScreen } from '../usePreview';
import { useSettingsPageState } from '../settingsPageContext';
import { TOUCH } from '../EntryRow';
import { DeviceEditRow } from './DeviceName';

const OS: Record<string, string> = { darwin: 'macOS', win32: 'Windows', linux: 'Linux' };

/** The system of this browser, for a device the server knows only by name. */
function browserOs(): string | null {
  const ua = navigator.userAgent;
  if (/iPhone|iPad/.test(ua)) return 'iOS';
  if (/Android/.test(ua)) return 'Android';
  if (/Mac OS X/.test(ua)) return 'macOS';
  if (/Windows/.test(ua)) return 'Windows';
  return /Linux/.test(ua) ? 'Linux' : null;
}

export function ThisDevice({ devices, run }: { devices: DevicesSnapshot | null; run: RunDeviceGesture }) {
  const tr = useT();
  const [session, setSession] = useState(getSession);
  useEffect(() => subscribeSession(setSession), []);
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void apiFetch('/api/version', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { version?: string } | null) => { if (alive && d?.version) setVersion(d.version); })
      .catch(() => {});
    return () => { alive = false; };
  }, []);
  const local = (useMachines() ?? []).find((m) => m.baseUrl === null) ?? null;
  const health = useMachineHealth();

  const onComputer = devices?.computer?.current === true;
  const mine = devices?.devices.find((d) => d.current && d.revokedAt === null) ?? null;
  const host = ('installationName' in session ? session.installationName : null) || local?.name || null;
  const name = onComputer ? host ?? tr('statusBar.me.thisComputer') : mine?.name ?? tr('statusBar.me.thisDevice');
  const os = onComputer ? (local ? OS[local.platform] ?? local.platform : browserOs()) : browserOs();
  const about = [
    version ? tr(os ? 'sdev.version' : 'sdev.versionOnly', { v: version, os: os ?? '' }) : '',
    onComputer ? tr('sdev.dataHere') : host ? tr('sdev.dataThere', { name: host }) : tr('sdev.dataElsewhere'),
  ].filter(Boolean).join(' ');

  return (
    <section data-testid="settings-this-device" className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-3 rounded-lg border border-app-border bg-app-inset px-4 py-4">
      <DevicePicture phone={!onComputer && (os === 'iOS' || os === 'Android')} />
      <div className="min-w-0 flex-1 basis-52">
        <p className="flex items-center gap-1.5 text-compact text-app-text-secondary">
          <span aria-hidden="true" className="h-2 w-2 flex-none rounded-full bg-emerald-500" />
          {tr('sdev.using')}
        </p>
        {onComputer ? (
          <SecurityRow entry={healthOf(health, null)} name={name} className="flex min-w-0 items-center gap-1.5" rowProps={{ 'data-testid': 'device-row', 'data-connected': 'true' }}>
            {(mark) => (<><h2 data-testid="device-name" className="min-w-0 break-words text-title font-semibold text-app-text">{name}</h2>{mark}</>)}
          </SecurityRow>
        ) : (
          <h2 data-testid="this-device-name" className="min-w-0 break-words text-title font-semibold text-app-text">{name}</h2>
        )}
        <p className="break-words text-compact text-app-text-secondary">{about}</p>
      </div>
      {!onComputer && mine && <OwnDevice key={mine.id} device={mine} run={run} />}
    </section>
  );
}

/** The paired device in your hand: its audit line, and the rename. */
function OwnDevice({ device: d, run }: { device: PairedDevice; run: RunDeviceGesture }) {
  const tr = useT();
  const locale = useActiveLocale();
  const edit = useDeviceEdit(d, run);
  if (edit.mode !== 'read') return <div className="basis-full"><DeviceEditRow device={d} edit={edit} /></div>;
  return (
    <div data-testid="device-row" data-connected={d.connected} className="flex basis-full flex-wrap items-center gap-x-3 gap-y-2">
      <span data-testid="device-seen" className="min-w-0 flex-1 text-compact text-app-text-secondary">{deviceSeenLine(d, tr, locale)}</span>
      <Button variant="outline" icon={Pencil} className={TOUCH} testId="device-rename" onClick={edit.startRename}>{tr('devices.rename')}</Button>
    </div>
  );
}

/** A small drawing of the app on the thing you hold: decoration, hidden from readers. */
function DevicePicture({ phone }: { phone: boolean }) {
  const words = usePreviewWords();
  const rows = usePreviewRows();
  const theme = useThemeOnScreen(useSettingsPageState().preferences.themeMode);
  return (
    <div aria-hidden="true" className="hidden flex-none flex-col items-center @lg:flex">
      <div className={phone ? 'h-26 w-14 overflow-hidden rounded-lg border-4 border-neutral-800' : 'h-24 w-36 overflow-hidden rounded-t-lg border-4 border-neutral-800'}>
        <AppPreview theme={theme} rows={rows} words={words} scale={phone ? '0.1rem' : '0.0875rem'} column={!phone} />
      </div>
      {!phone && <div className="h-1.5 w-42 rounded-b-md bg-neutral-400" />}
    </div>
  );
}
