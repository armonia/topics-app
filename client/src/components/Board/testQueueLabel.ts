import type { HeavyCheckQueueView } from '../../../../shared/card-live-weight';

const fmtMB = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/** The board's test-queue chip: how many heavy checks, and what the local ones weigh now. Null when the queue is empty. */
export function testQueueLabel(view: HeavyCheckQueueView | undefined | null): { count: number; mem: string; local: number; offloaded: number; max: string } | null {
  if (!view || view.entries.length === 0) return null;
  const local = view.entries.filter((e) => e.where === 'local').length;
  return { count: view.entries.length, mem: fmtMB(view.localMB), local, offloaded: view.entries.length - local, max: fmtMB(view.localMaxMB) };
}
