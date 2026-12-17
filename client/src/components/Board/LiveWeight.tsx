/**
 * THE LIVE WEIGHT OF A CARD, ON ITS ROW AND IN THE "IN PROGRESS" HEADER.
 *
 * What the processes of each card in flight hold and burn right now (memory,
 * CPU, disk), read by the server from the same process table the dispatcher
 * admits with (`server/lib/card-live-weight.ts`). The header carries the sum
 * and, in its tooltip, what measuring it cost: Attilio asked that the
 * management never weigh more than the task, and the board shows the figure
 * that proves it.
 *
 * A figure the server did not measure is not drawn as zero: the CPU of a card
 * read once has no window yet, the network is never measured per process.
 */
import { Cpu } from 'lucide-react';
import { useActiveLocale, useT } from '../../hooks/useT';
import { useGlobalDispatchCap } from '../../state/globalDispatchCap';
import type { CardLiveWeightRow, LiveWeightsReading } from '../../../../shared/board';
import { fmtBps, fmtGB, fmtPct, liveWeightLine } from './liveWeightFormat';

function useLiveWeights(): LiveWeightsReading | null {
  const { capacity } = useGlobalDispatchCap();
  return capacity?.liveWeights ?? null;
}

/** On the row of a working card: its own processes, now. Nothing until the server has read it. */
export function CardLiveWeightChip({ taskId }: { taskId: string }) {
  const reading = useLiveWeights();
  return <CardLiveWeightView row={reading?.cards.find((c) => c.taskId === taskId) ?? null} />;
}

export function CardLiveWeightView({ row }: { row: CardLiveWeightRow | null }) {
  const tr = useT();
  const locale = useActiveLocale();
  if (!row) return null;
  const disk = row.diskReadBps != null && row.diskWriteBps != null
    ? tr('board.liveWeight.disk', { read: fmtBps(row.diskReadBps, locale), write: fmtBps(row.diskWriteBps, locale) })
    : tr('board.liveWeight.diskUnmeasured');
  const title = [
    tr('board.liveWeight.cardTitle', { mem: fmtGB(row.memGB, locale), peak: fmtGB(row.peakMemGB, locale), n: row.processCount }),
    row.cpuPct == null ? tr('board.liveWeight.cpuUnmeasured') : tr('board.liveWeight.cpu', { pct: fmtPct(row.cpuPct, locale) }),
    disk,
    tr('board.liveWeight.netUnmeasured'),
    ...(row.ambiguous ? [tr('board.liveWeight.ambiguous')] : []),
  ].join('\n');
  return (
    <span
      data-testid="card-live-weight"
      title={title}
      className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded bg-black/[0.08] px-1.5 py-0.5 text-compact leading-4 md:text-mini text-app-text-secondary tabular-nums dark:bg-white/[0.12]"
    >
      <Cpu size={11} aria-hidden="true" className="flex-none" />
      {row.ambiguous ? '≈ ' : ''}{liveWeightLine(row, locale)}
    </span>
  );
}

/** In the header of "In progress": the sum over the cards in flight, and the cost of measuring it. */
export function LiveWeightTotal() {
  const reading = useLiveWeights();
  return <LiveWeightTotalView reading={reading} />;
}

export function LiveWeightTotalView({ reading }: { reading: LiveWeightsReading | null }) {
  const tr = useT();
  const locale = useActiveLocale();
  if (!reading || reading.totals.cards === 0) return null;
  const { totals, cost } = reading;
  const title = [
    tr('board.liveWeight.totalTitle', { n: totals.cards, mem: fmtGB(totals.memGB, locale) }),
    totals.cpuPct == null ? tr('board.liveWeight.cpuUnmeasured') : tr('board.liveWeight.cpu', { pct: fmtPct(totals.cpuPct, locale) }),
    cost.percentOfOneCore == null
      ? tr('board.liveWeight.costPending')
      : tr('board.liveWeight.cost', { pct: cost.percentOfOneCore.toLocaleString(locale, { maximumFractionDigits: 3 }), ms: cost.maxSampleMs.toLocaleString(locale, { maximumFractionDigits: 1 }) }),
  ].join('\n');
  return (
    <span
      data-testid="live-weight-total"
      title={title}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded bg-black/5 px-1.5 text-compact leading-4 text-app-text-secondary tabular-nums dark:bg-white/10"
    >
      <Cpu size={11} aria-hidden="true" className="flex-none" />
      {/* Memory only: the header shares its line with the load gauge and the count; CPU is in the tooltip. */}
      {fmtGB(totals.memGB, locale)}
    </span>
  );
}
