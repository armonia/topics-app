/**
 * THE OTHERS THAT SEE YOUR CHATS. Each row carries its audit line (when it was
 * seen, from where it paired): the only place where an access you do not
 * recognise shows up. The revoked ones keep their date under their own title.
 */
import { useState } from 'react';
import { Copy, Monitor, Pencil, Plus, Trash2, Users } from 'lucide-react';
import { useActiveLocale, useT } from '../../../hooks/useT';
import { useDeviceEdit, type RunDeviceGesture } from '../../../hooks/useDeviceEdit';
import { moveDevice } from '../../../lib/devicesApi';
import type { DevicePerson, DevicesSnapshot, PairedDevice } from '../../../lib/devicesRead';
import { deviceRevokedLine, deviceSeenLine } from '../../../lib/deviceAudit';
import { isAppLoopbackOrigin } from '../../../lib/shell/net';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { Button } from '../../../ui/primitives/Button';
import { PressArea } from '../../../ui/primitives/Bare';
import { FoldArrow } from '../../../ui/primitives/FoldArrow';
import { PALLINO_OK } from '../../Sidebar/chromeSignals';
import { useCopyWithToast, useObjectMenu } from '../../Shared/ObjectMenu';
import { WithObjectMenu } from '../../Shared/WithObjectMenu';
import { NotRead } from '../../Shared/NotRead';
import { SecurityRow } from '../../Sidebar/MachineSecurityMark';
import { healthOf, useMachineHealth } from '../../../state/machineHealthStore';
import { Select } from '../../Shared/Select';
import { EmptyLine, EntryRow, StateMark, TOUCH } from '../EntryRow';
import { DeviceEditRow } from './DeviceName';
import { deviceIcon } from './deviceIcon';

export function OtherDevices({ devices, failed, reread, run }: {
  devices: DevicesSnapshot | null;
  failed: boolean;
  reread: () => Promise<unknown>;
  run: RunDeviceGesture;
}) {
  const tr = useT();
  const locale = useActiveLocale();
  const copy = useCopyWithToast();
  const [connecting, setConnecting] = useState(false);
  const [showRevoked, setShowRevoked] = useState(false);
  const computer = devices?.computer ?? null;
  const health = useMachineHealth();
  const onComputer = computer?.current === true;
  // The one in your hand has its own block above.
  const others = (devices?.devices ?? []).filter((d) => d.revokedAt === null && !d.current);
  const revoked = (devices?.devices ?? []).filter((d) => d.revokedAt !== null);
  const people = devices?.people ?? [];
  const host = computer && !onComputer;

  return (
    <SettingGroup
      plain
      title={tr('sdev.others')}
      description={tr('sdev.others.desc')}
      actions={<Button variant="outline" icon={Plus} className={TOUCH} expanded={connecting} testId="settings-device-connect" onClick={() => setConnecting((v) => !v)}>{tr('sdev.connect')}</Button>}
    >
      <div className="min-w-0 divide-y divide-app-border rounded-lg border border-app-border bg-surface">
        {connecting && <ConnectSteps onClose={() => setConnecting(false)} />}
        {failed && <NotRead source={{ state: 'failed', reread }} title={tr('devices.loadFailed')} testId="devices-retry" />}
        {!devices && !failed && <NotRead source={{ state: 'reading', reread }} />}
        {host && (
          <SecurityRow entry={healthOf(health, null)} name={tr('sdev.dataComputer')} className="" rowProps={{ 'data-testid': 'device-row', 'data-connected': 'true' }}>
            {(mark) => (
              <EntryRow icon={Monitor} title={<>{tr('sdev.dataComputer')}{mark}</>}>
                <StateMark dot={PALLINO_OK}>{tr('devices.connectedNow')}</StateMark>
              </EntryRow>
            )}
          </SecurityRow>
        )}
        {others.map((d) => <OtherDevice key={d.id} device={d} people={people} run={run} />)}
        {devices && others.length === 0 && <EmptyLine testId="devices-none">{tr('sdev.others.empty')}</EmptyLine>}
        {revoked.length > 0 && (
          <div>
            <PressArea
              data-testid="devices-revoked-level" aria-expanded={showRevoked} onClick={() => setShowRevoked((v) => !v)}
              className="flex min-h-11 w-full items-center gap-2 px-3.5 text-left text-compact text-app-text-secondary hover:bg-app-hover"
            >
              <FoldArrow open={showRevoked} />
              <span>{tr('sdev.revoked')}</span>
              <span className="tabular-nums">{revoked.length}</span>
            </PressArea>
            {showRevoked && (
              <ul data-testid="devices-revoked">
                {revoked.map((d) => (
                  // A revoked device has no verbs left but its name, for the audit.
                  <li key={d.id}>
                    <WithObjectMenu label={d.name} testId="device-revoked-row-menu" items={[{ id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(d.name) }]}>
                      {(target) => (
                        <div {...target} data-testid="device-revoked-row" className="flex min-h-9 flex-wrap items-center gap-x-3 px-3.5 py-1 text-compact text-app-text-secondary">
                          <span className="min-w-0 flex-1 basis-32 truncate line-through">{d.name}</span>
                          <span data-testid="device-revoked-when">{deviceRevokedLine(d, tr, locale)}</span>
                        </div>
                      )}
                    </WithObjectMenu>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </SettingGroup>
  );
}

function OtherDevice({ device: d, people, run }: { device: PairedDevice; people: DevicePerson[]; run: RunDeviceGesture }) {
  const tr = useT();
  const locale = useActiveLocale();
  const copy = useCopyWithToast();
  const edit = useDeviceEdit(d, run);
  const menu = useObjectMenu({
    label: d.name,
    testId: 'device-row-menu',
    enabled: edit.mode === 'read',
    items: [
      { id: 'rename', label: tr('devices.rename'), icon: Pencil, run: edit.startRename },
      { id: 'copy-name', label: tr('objectMenu.copyName'), icon: Copy, run: () => copy(d.name), separated: true },
      { id: 'revoke', label: tr('devices.revokeShort'), icon: Trash2, danger: true, separated: true, run: () => edit.setMode('confirm') },
    ],
  });
  if (edit.mode !== 'read') return <DeviceEditRow device={d} edit={edit} />;
  const owner = people.length > 1 ? d.person ?? null : null;
  return (
    <EntryRow
      {...menu.target}
      data-testid="device-row"
      data-connected={d.connected}
      icon={deviceIcon(d.name)}
      title={(
        <>
          <span data-testid="device-name" className="min-w-0 break-all">{d.name}</span>
          {d.role === 'guest' && <span className="rounded bg-app-hover px-1 text-mini text-app-text-secondary" title={tr('devices.guestTitle')}>{tr('devices.guest')}</span>}
        </>
      )}
      sub={(
        <>
          <span data-testid="device-seen">{deviceSeenLine(d, tr, locale)}</span>
          {owner && <> · <span data-testid="device-owner">{tr('devices.ofPerson', { nome: owner.name })}</span></>}
        </>
      )}
    >
      {menu.menu}
      {d.connected && <span aria-hidden="true" className={`h-2 w-2 flex-none rounded-full ${PALLINO_OK}`} />}
      {people.length > 1 && (
        <span className="flex items-center gap-1.5">
          <Users size={14} aria-hidden="true" className="text-app-text-secondary" />
          <Select
            testId="device-whose" align="right" ariaLabel={tr('devices.whoseOf', { nome: d.name })}
            value={d.person?.id ?? ''} placeholder={tr('devices.whose')}
            options={people.map((p) => ({ value: p.id, label: p.owner ? `${p.name} ${tr('devices.you')}` : p.name }))}
            onChange={(id) => { void run(moveDevice(d.id, id)); }}
            className="max-w-48"
          />
        </span>
      )}
      <Button variant="ghost" icon={Pencil} className={TOUCH} label={tr('devices.renameName', { nome: d.name })} testId="device-rename" onClick={edit.startRename}>{tr('devices.rename')}</Button>
      <Button variant="danger" className={TOUCH} label={tr('devices.revokeName', { nome: d.name })} testId="device-revoke" onClick={() => edit.setMode('confirm')}>{tr('devices.revokeShort')}</Button>
    </EntryRow>
  );
}

/** How a device is connected today: it opens the address, shows a code, and the card to approve it arrives here. */
function ConnectSteps({ onClose }: { onClose: () => void }) {
  const tr = useT();
  const copy = useCopyWithToast();
  const origin = window.location.origin;
  // The desktop shell and a loopback address speak of this computer only.
  const local = !origin.startsWith('http') || isAppLoopbackOrigin(origin) || /\/\/(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(origin);
  return (
    <div data-testid="device-connect-steps" className="flex flex-col gap-2 px-3.5 py-3 text-compact text-app-text">
      {local ? <p data-testid="device-connect-local">{tr('sdev.connect.local')}</p> : (
        <>
          <p>{tr('sdev.connect.step1')}</p>
          <div className="flex flex-wrap items-center gap-2">
            <code data-testid="device-connect-address" className="min-w-0 select-all break-all rounded bg-app-inset px-2 py-1 font-mono">{origin}</code>
            <Button variant="outline" icon={Copy} className={TOUCH} onClick={() => copy(origin)}>{tr('sdev.connect.copy')}</Button>
          </div>
        </>
      )}
      <p className="text-app-text-secondary">{tr('sdev.connect.step2')}</p>
      <div><Button variant="ghost" className={TOUCH} onClick={onClose}>{tr('sdev.connect.close')}</Button></div>
    </div>
  );
}
