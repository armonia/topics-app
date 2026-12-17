import type { CardLiveWeight, CheckQueueWeight } from '../../../../shared/card-live-weight';

/** The measured weight of one card, as the short text of its chip; null while unmeasured. */
export function cardWeightLabel(weights: readonly CardLiveWeight[] | undefined, taskId: string): { text: string; peak: string } | null {
  const w = weights?.find((x) => x.taskId === taskId);
  if (!w || !(w.memMB > 0)) return null;
  const fmt = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`);
  return { text: fmt(w.memMB), peak: fmt(Math.max(w.peakMB, w.memMB)) };
}

/** The check queue as chip numbers; null when no check waits. */
export function checkQueueLabel(q: CheckQueueWeight | undefined): { waiting: number; running: number; mem: string } | null {
  if (!q || !(q.waiting > 0)) return null;
  const mem = q.waitingMemMB >= 1000 ? `${(q.waitingMemMB / 1000).toFixed(1)} GB` : `${Math.round(q.waitingMemMB)} MB`;
  return { waiting: q.waiting, running: q.running, mem };
}
