/**
 * THE OTHERS THAT SEE YOUR CHATS. Each row carries its audit line (when it was
 * seen, from where it paired): the only place where an access you do not
 * recognise shows up. The revoked ones keep their date under their own title.
 */
import '../../../lib/i18n-settings-parts-words';
import { useState } from 'react';
import { Copy, Ellipsis, Monitor, Pencil, Plus, Trash2 } from 'lucide-react';
import { useActiveLocale, useT } from '../../../hooks/useT';
import { useLayoutMobile } from '../../../hooks/useMobile';
import { useDeviceEdit, type RunDeviceGesture } from '../../../hooks/useDeviceEdit';
import { moveDevice, setDeviceAccess } from '../../../lib/devicesApi';
import type { DevicePerson, DevicesSnapshot, PairedDevice } from '../../../lib/devicesRead';
import { deviceKind } from '../../../lib/deviceKind';
import { deviceRevokedLine, deviceWhen } from '../../../lib/deviceAudit';
import { isAppLoopbackOrigin } from '../../../lib/shell/net';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { Button } from '../../../ui/primitives/Button';
import { PressArea } from '../../../ui/primitives/Bare';
import { MenuButton } from '../../../ui/primitives/Menu';
import { Select } from '../../Shared/Select';
import { FoldArrow } from '../../../ui/primitives/FoldArrow';
import { PALLINO_OK } from '../../Sidebar/chromeSignals';
import { useCopyWithToast, useObjectMenu } from '../../Shared/ObjectMenu';
import { WithObjectMenu } from '../../Shared/WithObjectMenu';
import { NotRead } from '../../Shared/NotRead';
import { SecurityRow } from '../../Sidebar/MachineSecurityMark';
import { healthOf, useMachineHealth } from '../../../state/machineHealthStore';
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
  // One column has room for the state and one button: there Revoke is in the menu.
  const narrow = useLayoutMobile();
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
  const kind = deviceKind(d.userAgent, tr('sdev.kind.app'));
  const address = d.firstIp?.replace(/^::ffff:/, '');
  // One of yours: everything, or only what you share. A guest's, a screen's and a node's are decided elsewhere.
  const held = d.access === 'shared';
  const choosable = d.role === 'owner' || held;
  const access = [
    { value: 'full' as const, label: tr('sdev.access.full') },
    { value: 'shared' as const, label: tr('sdev.access.shared') },
  ];
  return (
    <EntryRow
      {...menu.target}
      data-testid="device-row"
      data-connected={d.connected}
      icon={deviceIcon(d.name)}
      title={(
        <>
          <span data-testid="device-name" className="min-w-0 break-words">{d.name}</span>
          {d.role === 'guest' && !held && <span className="rounded bg-app-hover px-1 text-mini text-app-text-secondary" title={tr('devices.guestTitle')}>{tr('devices.guest')}</span>}
        </>
      )}
      sub={(
        <>
          {kind && <span data-testid="device-kind">{kind}</span>}
          {owner && <>{kind && ' · '}<span data-testid="device-owner">{tr('devices.ofPerson', { nome: owner.name })}</span></>}
        </>
      )}
    >
      {menu.menu}
      {d.connected
        ? <StateMark dot={PALLINO_OK} testId="device-when">{tr('sdev.now')}</StateMark>
        : <span data-testid="device-when" className="text-compact text-app-text-secondary">{deviceWhen(d.lastSeenAt, tr, locale)}</span>}
      {!narrow && choosable && (
        <Select value={held ? 'shared' : 'full'} options={access} onChange={(next) => void run(setDeviceAccess(d.id, next))} ariaLabel={tr('sdev.access.of', { name: d.name })} testId="device-access" className={TOUCH} align="right" />
      )}
      {!narrow && <Button variant="ghost" className={TOUCH} label={tr('devices.revokeName', { nome: d.name })} testId="device-revoke" onClick={() => edit.setMode('confirm')}>{tr('devices.revokeShort')}</Button>}
      <span data-testid="device-more" className="flex">
        <MenuButton
          iconOnly icon={Ellipsis} variant="ghost" align="right" label={tr('sdev.more', { name: d.name })}
          className="coarse:[&>button]:h-11 coarse:[&>button]:w-11"
          items={[
            { id: 'rename', label: tr('devices.rename'), icon: Pencil },
            ...(people.length > 1 ? [
              { id: 'whose', label: tr('devices.whose'), heading: true },
              ...people.map((p) => ({ id: `person:${p.id}`, label: p.owner ? `${p.name} ${tr('devices.you')}` : p.name, checked: p.id === d.person?.id })),
            ] : []),
            ...(narrow && choosable ? [
              { id: 'access', label: tr('sdev.access'), heading: true },
              ...access.map((a) => ({ id: `access:${a.value}`, label: a.label, checked: a.value === (held ? 'shared' : 'full') })),
            ] : []),
            ...(address ? [
              { id: 'details', label: tr('sdev.details'), heading: true },
              { id: 'copy-address', label: tr('sdev.address', { ip: address }), icon: Copy, title: tr('sdev.address.copy') },
            ] : []),
            ...(narrow ? [
              { id: 'line', label: '', separator: true },
              { id: 'revoke', label: tr('devices.revokeShort'), icon: Trash2, danger: true },
            ] : []),
          ]}
          onSelect={(id) => {
            if (id === 'rename') edit.startRename();
            else if (id === 'revoke') edit.setMode('confirm');
            else if (id === 'copy-address') void copy(address!);
            else if (id === 'access:full' || id === 'access:shared') void run(setDeviceAccess(d.id, id === 'access:full' ? 'full' : 'shared'));
            else void run(moveDevice(d.id, id.slice('person:'.length)));
          }}
        />
      </span>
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
