/**
 * THE COMPUTERS THAT WORK INSTEAD OF THIS ONE: who is asking to come in first,
 * then the hub's machines and the paired nodes with their state and seats, the
 * authorizations still open, and «Add» to pair another.
 */
import { useState } from 'react';
import { Plus } from 'lucide-react';
import { useActiveLocale, useT } from '../../../hooks/useT';
import { useHubMachines } from '../../../hooks/useHubMachines';
import { useMachinesOverview } from '../../../hooks/useMachinesOverview';
import { keysOfNodes, nodesWithoutHubMachine, pairHubMachines } from '../../../lib/hubMachines';
import { useMachineHealth } from '../../../state/machineHealthStore';
import { nodesOf, reloadMachines, useMachines, useMachinesFailed } from '../../../state/machinesStore';
import { SettingGroup } from '../../../ui/settings/SettingList';
import { Button } from '../../../ui/primitives/Button';
import { NotRead } from '../../Shared/NotRead';
import { useRemoteNodeRequests } from '../../Settings/useRemoteNodeRequests';
import { EmptyLine, TOUCH } from '../EntryRow';
import { Authorizations, PendingRequest } from './MachineRequests';
import { HubLine, NodeLine } from './MachineLines';
import { PairMachine, ProviderTokenRows } from './PairMachine';

export function Machines() {
  const tr = useT();
  const locale = useActiveLocale();
  const [adding, setAdding] = useState(false);
  const all = useMachines();
  const failed = useMachinesFailed();
  const nodes = nodesOf(all);
  const overview = useMachinesOverview();
  const nodeKeys = keysOfNodes(overview?.machines);
  const health = useMachineHealth();
  const hub = useHubMachines();
  const remote = useRemoteNodeRequests();

  const hubMachines = hub.machines ?? [];
  const pairs = pairHubMachines(hubMachines, nodes, nodeKeys);
  const alone = nodesWithoutHubMachine(hubMachines, nodes, nodeKeys);
  const nothing = all !== null && hubMachines.length === 0 && nodes.length === 0 && remote.pending.length === 0;

  return (
    <SettingGroup
      plain
      title={tr('sdev.machines')}
      description={tr('sdev.machines.desc')}
      actions={<Button variant="outline" icon={Plus} className={TOUCH} expanded={adding} testId="settings-machine-add" onClick={() => setAdding((v) => !v)}>{tr('sdev.machines.add')}</Button>}
    >
      <div data-testid="settings-page-nodes" className="min-w-0 divide-y divide-app-border rounded-lg border border-app-border bg-surface">
        {remote.pending.map((request) => <PendingRequest key={request.id} request={request} remote={remote} />)}
        {adding && <PairMachine onClose={() => setAdding(false)} />}
        {all === null && <NotRead source={{ state: failed ? 'failed' : 'reading', reread: reloadMachines }} testId="settings-machines-retry" />}
        {hubMachines.map((m) => <HubLine key={m.id} machine={m} node={pairs.get(m.id)} hub={hub} health={health} tr={tr} locale={locale} />)}
        {alone.map((n) => <NodeLine key={n.id} node={n} health={health} />)}
        {nothing && <EmptyLine testId="settings-machines-empty">{tr('sdev.machines.empty')}</EmptyLine>}
        <ProviderTokenRows overview={overview} />
      </div>
      {remote.active.length > 0 && <Authorizations remote={remote} />}
      {hub.error && <p data-testid="hub-machine-error" role="alert" className="mt-2 text-compact text-red-700 dark:text-red-400">{tr('devices.hubActionFailed', { why: hub.error })}</p>}
      {remote.error && <p role="alert" className="mt-2 text-compact text-red-700 dark:text-red-400">{remote.error}</p>}
    </SettingGroup>
  );
}
