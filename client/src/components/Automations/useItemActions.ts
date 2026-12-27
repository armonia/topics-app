import { useState } from 'react';
import { useConfirm } from '../../hooks/useConfirm';
import { useT } from '../../hooks/useT';
import type { AutomationItem } from '../../lib/automationList';
import type { AgentsPageData } from '../Agents/useAgentsPage';

export interface ItemActions {
  run(item: AutomationItem): void;
  enable(item: AutomationItem, on: boolean): void;
  remove(item: AutomationItem): void;
  /** Null when it can be commanded, or why it cannot. */
  blocked(item: AutomationItem): 'readOnly' | 'off' | null;
}

/** The commands of a row, on whichever engine owns it. */
export function useItemActions(page: AgentsPageData): ItemActions & { ranAt(item: AutomationItem): number } {
  const tr = useT();
  const confirm = useConfirm();
  const { hub, jobs } = page;
  const [ran, setRan] = useState<Record<string, number>>({});
  return {
    ranAt: (item) => ran[item.id] ?? (item.hub ? hub.ranAt[item.hub.key] ?? 0 : 0),
    blocked: (item) => (item.job ? (item.job.shadow ? 'readOnly' : null) : !item.hub?.jobId ? 'readOnly' : hub.gatewayDown || item.hub.enabled === null ? 'off' : null),
    run: (item) => {
      if (item.job) void jobs.runNow(item.job.id).then((ok) => { if (ok) setRan((r) => ({ ...r, [item.id]: Date.now() })); });
      else if (item.hub) void hub.command(item.hub, { kind: 'run' });
    },
    enable: (item, on) => {
      if (item.job) void jobs.update(item.job.id, { enabled: on });
      else if (item.hub) void hub.command(item.hub, { kind: 'enable', on });
    },
    remove: (item) => {
      void confirm({ title: tr('auto.confirm.remove', { title: item.title }), body: tr('auto.confirm.removeBody'), confirmLabel: tr('auto.cmd.remove'), irreversible: true }).then((ok) => {
        if (!ok) return;
        if (item.job) void jobs.remove(item.job.id);
        else if (item.hub) void hub.command(item.hub, { kind: 'remove' });
      });
    },
  };
}
