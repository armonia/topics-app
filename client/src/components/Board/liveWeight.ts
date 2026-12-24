/** How a card's live weight is written on the board: short, in the unit that reads at a glance. */
import { MB_PER_GB, type CardLiveWeight, type CardLiveWeightsAnswer } from '../../../../shared/card-live-weight';

/** 420 MB, 1.2 GB. */
export function fmtMem(mb: number): string {
  if (!Number.isFinite(mb) || mb < 0) return '';
  return mb < MB_PER_GB ? `${Math.round(mb)} MB` : `${(mb / MB_PER_GB).toFixed(1)} GB`;
}

/** The card's memory on this machine: its session plus the check tree while pre-review gates run. */
export function liveWeightMemMB(w: CardLiveWeight): number {
  return w.memMB + (w.checkMB ?? 0);
}

/** The sum over the cards in flight, for the gauge. */
export function liveWeightTotal(a: CardLiveWeightsAnswer): { memMB: number; peakMB: number; cpuPct: number | null; cards: number } {
  let memMB = 0, peakMB = 0, cpu: number | null = null;
  for (const c of a.cards) {
    memMB += liveWeightMemMB(c);
    peakMB += c.peakMB + (c.checkPeakMB ?? 0);
    if (c.cpuPct != null) cpu = (cpu ?? 0) + c.cpuPct;
  }
  return { memMB, peakMB, cpuPct: cpu, cards: a.cards.length };
}

/** The sampling cost as a share of the machine: 0.12%, or "< 0.01%" under the second decimal. */
export function fmtCostPct(pct: number | null): string {
  if (pct == null || !Number.isFinite(pct) || pct < 0) return '-';
  return pct < 0.01 ? '< 0.01%' : `${pct.toFixed(2)}%`;
}
