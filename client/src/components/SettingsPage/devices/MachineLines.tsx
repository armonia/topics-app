/** One row per computer: the hub's (with its confirmed power action) and the paired node, both with its seats. */
import '../../../lib/i18n-settings-parts-words';
import '../../../lib/i18n-settings-words';
import { useState } from 'react';
import { Cloud, Monitor, Power, Server } from 'lucide-react';
import { useActiveLocale, useT } from '../../../hooks/useT';
import type { useHubMachines } from '../../../hooks/useHubMachines';
import type { HubMachine } from '../../../lib/hubMachines';
import { deviceWhen } from '../../../lib/deviceAudit';
import { healthOf, isCloudNode, useMachineHealth } from '../../../state/machineHealthStore';
import type { Machine } from '../../../types';
import { Button } from '../../../ui/primitives/Button';
import { TextField } from '../../../ui/primitives/Field';
import { PALLINO_ATTESA, PALLINO_OK } from '../../Sidebar/chromeSignals';
import { hubMachineDetail, hubMachineDot, type Tr } from '../../Sidebar/hubMachineView';
import { SecurityRow } from '../../Sidebar/MachineSecurityMark';
import { saveNodeSlots, slotsMax } from '../../Settings/useNodePairing';
import { EntryRow, StateMark, TOUCH } from '../EntryRow';

type Health = ReturnType<typeof useMachineHealth>;

export function HubLine({ machine: m, node, hub, health, tr }: {
  machine: HubMachine;
  /** The paired node that is this same computer. */
  node?: Machine;
  hub: ReturnType<typeof useHubMachines>;
  health: Health;
  tr: Tr;
}) {
  const asked = (m.actions ?? []).find((a) => hub.confirming === `${m.id}:${a.id}`);
  if (asked) {
    return (
      <div data-testid="hub-machine-row" data-machine={m.id} data-confirming="true" className="flex min-h-13 flex-wrap items-center gap-2 px-3.5 py-2">
        <span data-testid="hub-machine-confirm-text" className="min-w-0 flex-1 basis-40 text-prose text-app-text">{asked.confirm || asked.label}</span>
        <Button variant="danger" className={TOUCH} testId="hub-machine-confirm" onClick={hub.busy ? false : () => void hub.run(asked)}>{asked.label}</Button>
        <Button variant="outline" autoFocus className={TOUCH} testId="hub-machine-cancel" onClick={hub.cancel}>{tr('devices.cancelLabel')}</Button>
      </div>
    );
  }
  // Money is said as a share of the cap on this page, and the hub's own line that names a sum is left out.
  const spend = m.spend && m.spend.cap > 0 ? tr('sdev.machines.spend', { pct: Math.round((m.spend.eur / m.spend.cap) * 100) }) : '';
  const said = hubMachineDetail({ caption: m.caption, lines: (m.lines ?? []).filter((l) => !/[€$]/.test(l)) });
  const detail = [spend, /[€$]/.test(said) ? '' : said, node?.slots ? tr('devices.nodeSlots', { n: node.slots }) : ''].filter(Boolean).join(' · ');
  return (
    <EntryRow
      data-testid="hub-machine-row" data-machine={m.id} data-on={String(m.on ?? true)} data-level={m.level} data-node={node?.id}
      icon={m.kind === 'cloud' ? Cloud : Monitor}
      title={<span className="min-w-0 break-words">{m.name}</span>}
      sub={detail && <span data-testid="hub-machine-detail">{detail}</span>}
    >
      {node && (
        <SecurityRow entry={healthOf(health, node.id)} name={node.name} measured={!isCloudNode(node)} className="flex items-center gap-2" rowProps={{}}>
          {(mark) => <>{mark}<Seats node={node} /></>}
        </SecurityRow>
      )}
      <StateMark dot={hubMachineDot(m)} testId="hub-machine-state">{m.state}</StateMark>
      {(m.actions ?? []).map((a) => (
        <Button key={a.id} variant="danger" icon={Power} className={TOUCH} testId="hub-machine-action" label={`${a.label} · ${m.name}`} onClick={() => hub.ask(`${m.id}:${a.id}`)}>{a.label}</Button>
      ))}
    </EntryRow>
  );
}

export function NodeLine({ node: n, health }: { node: Machine; health: Health }) {
  const tr = useT();
  const locale = useActiveLocale();
  const online = n.status === 'online';
  const cloud = n.cloud;
  return (
    <SecurityRow entry={healthOf(health, n.id)} name={n.name} measured={!isCloudNode(n)} className="" rowProps={{ 'data-testid': 'device-node-row', 'data-connected': online ? 'true' : 'false' }}>
      {(mark) => (
      <EntryRow
        data-testid={`node-row-${n.id}`}
        icon={isCloudNode(n) ? Cloud : Server}
        title={<><span className="min-w-0 break-words">{n.name}{n.slots === 0 ? ` (${tr('settings.machines.slots.paused')})` : ''}</span>{mark}</>}
        sub={(
          <>
            {!online && <span>{tr('devices.nodeSeen', { when: deviceWhen(Date.parse(n.lastHeartbeatAt) || null, tr, locale) })}</span>}
            {cloud?.slots != null && (
              <span className="block" data-testid={`node-cloud-seats-${n.id}`} title={cloud.slotsReason ?? undefined}>
                {tr(n.slots === cloud.slots ? 'settings.machines.slots.limited' : 'settings.machines.slots.measured', { used: cloud.liveSessions, n: cloud.slots })}{cloud.slotsReason ? ` · ${cloud.slotsReason}` : ''}
              </span>
            )}
            {(cloud?.pace?.length ?? 0) > 0 && (
              <span className="block" data-testid={`node-cloud-pace-${n.id}`}>
                {cloud!.pace!.map((a) => (
                  <span key={a.account} className={`block ${a.over ? 'text-amber-700 dark:text-amber-400' : ''}`}>
                    {a.usedPct >= 100 ? tr('settings.machines.pace.spent', { account: a.account }) : tr('settings.machines.pace.row', {
                      account: a.account, used: Math.round(a.usedPct), rate: a.ratePerHour, allowed: a.allowedPerHour,
                      reset: a.resetsAtMs ? new Date(a.resetsAtMs).toLocaleDateString() : '?',
                    })}
                  </span>
                ))}
                {cloud!.pace!.some((a) => a.over) && <span className="block text-amber-700 dark:text-amber-400" data-testid={`node-cloud-pace-note-${n.id}`}>{tr('settings.machines.pace.overNote')}</span>}
              </span>
            )}
          </>
        )}
      >
        <Seats node={n} />
        <StateMark dot={online ? PALLINO_OK : PALLINO_ATTESA}>{tr(online ? 'sdev.machines.connected' : 'sdev.machines.silent')}</StateMark>
      </EntryRow>
      )}
    </SecurityRow>
  );
}

/** How many cards the node may run at once. An empty field is «no limit». */
function Seats({ node: m }: { node: Machine }) {
  const tr = useT();
  return (
    <span data-testid={`node-seats-${m.id}`} className="flex items-center gap-2">
      <span aria-hidden="true" className="text-compact text-app-text-secondary">{tr('sdev.machines.seats')}</span>
      <SeatsField key={m.slots ?? ''} node={m} />
    </span>
  );
}

/** Saved when the field is left: keyed on the saved value, so a refused number goes back to it. */
function SeatsField({ node: m }: { node: Machine }) {
  const tr = useT();
  const [value, setValue] = useState(String(m.slots ?? ''));
  return (
    <TextField
      type="number" min={0} max={slotsMax(m)} value={value} onChange={setValue}
      ariaLabel={tr('sdev.machines.seats.of', { name: m.name })}
      placeholder={isCloudNode(m) ? tr('settings.machines.slots.noLimit') : '2'}
      testId={`node-slots-${m.id}`}
      onBlur={() => { void saveNodeSlots(m.id, value, slotsMax(m)); }}
      className="w-24 coarse:[&_input]:h-11"
    />
  );
}
