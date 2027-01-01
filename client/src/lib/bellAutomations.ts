/**
 * THE AUTOMATIONS OF THE BELL, by the one rule of the Agents page (`automationFaults.ts`): what is broken now, once per
 * automation, and what waits for the person's word. The hub keeps an automation in its lists for a while after it has
 * recovered, so its lists are read as rows and judged here, never copied.
 */
import { automationFaults, needsPerson } from './automationFaults';
import { automationList } from './automationList';
import { readAutomations } from './automations';
import type { AutomationWait } from './hubGates';
import type { FailedJob } from './hubSystem';

const NONE: ReadonlyMap<string, string> = new Map();

export function bellAutomations(raw: unknown): { failed: FailedJob[]; automations: AutomationWait[] } {
  const items = automationList({ rows: readAutomations(raw)?.rows ?? [], own: [], jobs: [], projects: NONE, agents: NONE, jobAgents: NONE });
  return {
    failed: automationFaults(items).map(({ item, times, atLeast, since, said }) => ({ key: item.id, title: item.title, at: since, reason: said, times, atLeast, jobId: item.hub?.jobId ?? null })),
    automations: items.filter(needsPerson).map((item) => ({ key: item.id, title: item.title, reason: item.hub?.reason ?? null, since: item.hub?.since ?? null, gate: item.hub?.gate ?? false, jobId: item.hub?.jobId ?? null })),
  };
}
