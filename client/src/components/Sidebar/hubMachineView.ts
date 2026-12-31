/** How a hub machine reads on the Devices page: the dot's colour and the second line. */
import { PALLINO_ATTESA, PALLINO_OK } from './chromeSignals';
import type { HubMachine } from '../../lib/hubMachines';

export type Tr = (key: string, vars?: Record<string, string | number>) => string;

/** The dot: red over the cap or strained, amber busy, green on, grey off. */
export function hubMachineDot(m: HubMachine): string {
  if (m.level >= 2) return 'bg-red-600 dark:bg-red-400';
  const on = m.on ?? true;
  if (!on) return 'bg-app-text-muted/40';
  return m.level === 1 ? PALLINO_ATTESA : PALLINO_OK;
}

/** What the hub says first of a machine. */
export function hubMachineDetail(m: Pick<HubMachine, 'lines' | 'caption'>): string {
  return m.lines?.[0] ?? m.caption ?? '';
}

