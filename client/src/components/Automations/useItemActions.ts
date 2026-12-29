import { useState } from 'react';
import { useConfirm } from '../../hooks/useConfirm';
import { useT } from '../../hooks/useT';
import { heldBy, type AutomationItem } from '../../lib/automationList';
import type { AgentsPageData } from '../Agents/useAgentsPage';

export interface ItemActions {
  run(item: AutomationItem): void;
  enable(item: AutomationItem, on: boolean): void;
  remove(item: AutomationItem): void;
  /** Null when it can be commanded, or why it cannot. */
  blocked(item: AutomationItem): 'readOnly' | 'off' | null;
  /** Why Jarvis's silence holds its commands, in words, or null: the row says so. */
  held(item: AutomationItem): string | null;
}

/** The commands of a row, on whichever engine owns it. */
export function useItemActions(page: AgentsPageData): ItemActions & { ranAt(item: AutomationItem): number } {
  const tr = useT();
  const confirm = useConfirm();
  const { hub, jobs } = page;
  const [ran, setRan] = useState<Record<string, number>>({});
  const held = (item: AutomationItem) => {
    const why = heldBy(item, hub.jobsListed);
    return why && tr(why === 'unread' ? 'auto.jarvisUnread' : 'auto.jarvisUnknown');
  };
  return {
    held,
    ranAt: (item) => ran[item.id] ?? (item.hub ? hub.ranAt[item.hub.key] ?? 0 : 0),
    // A copy brought over from Jarvis is not switched on until Jarvis has said whether it runs it.
    blocked: (item) => (item.job ? (item.job.shadow ? 'readOnly' : held(item) ? 'off' : null) : !item.hub?.jobId ? 'readOnly' : held(item) ? 'off' : null),
    run: (item) => {
      if (held(item)) return;
      if (item.job) void jobs.runNow(item.job.id).then((ok) => { if (ok) setRan((r) => ({ ...r, [item.id]: Date.now() })); });
      else if (item.hub) void hub.command(item.hub, { kind: 'run' });
    },
    enable: (item, on) => {
      if (held(item)) return;
      // On in both: the one switch turns the Jarvis copy off with the Topics one.
      if (item.twice && item.hub && !on) void hub.command(item.hub, { kind: 'enable', on });
      if (item.job) void jobs.update(item.job.id, { enabled: on });
      // Jarvis may have switched the Topics copy with its own: both lists are read again.
      else if (item.hub) void hub.command(item.hub, { kind: 'enable', on }).then(() => jobs.reload());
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
