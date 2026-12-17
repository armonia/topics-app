import type { CardLiveWeight, CardResources } from '../../../../shared/card-live-weight';

const fmtMB = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${Math.round(mb)} MB`);

/**
 * The measured weight of one card, as the short text of its chip; null while unmeasured.
 *
 * Two readings can speak for a card: the tree of its pre-review checks (`weights`)
 * and every process standing in its worktree (`resources`, sampled with or without
 * a check). The chip shows the larger memory of the two, and the title says what
 * else the resource sample saw (processes, CPU, disk).
 */
export function cardWeightLabel(
  weights: readonly CardLiveWeight[] | undefined,
  taskId: string,
  resources?: readonly CardResources[],
): { text: string; peak: string; usage: { procs: number; cpu: string; disk: string } | null } | null {
  const w = weights?.find((x) => x.taskId === taskId);
  const r = resources?.find((x) => x.taskId === taskId);
  const mem = Math.max(w?.memMB ?? 0, r?.memMB ?? 0);
  if (!(mem > 0)) return null;
  const peak = Math.max(w?.peakMB ?? 0, mem);
  const usage = r
    ? { procs: r.procs, cpu: `${Math.round(r.cpuPct)}%`, disk: `${fmtMB((r.diskReadKBs + r.diskWriteKBs) / 1024)}/s` }
    : null;
  return { text: fmtMB(mem), peak: fmtMB(peak), usage };
}
