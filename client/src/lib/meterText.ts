/**
 * The words of the work meter, for whoever sees the line and for whoever hears
 * it: one place, so the sentence of a screen reader says what the line shows.
 */
import type { WorkClock } from '../../../shared/work-measure';
import { minutesText } from './etaText';
import type { MeterReading, MeterWork } from './meterReading';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface MeterText {
  spent: string;
  /** What it is held against, and the first figure when that one moved. */
  total: string;
  first: string;
  /** «28 of 65 min»: one unit, written once, when both stay under a hundred minutes. */
  bare: boolean;
  note: string;
  say: string;
}

const MIN = 60_000;

export function meterText(tr: Translate, r: MeterReading, heldMin: number | null): MeterText {
  const { line, state } = r;
  const bare = !!line && Math.max(line.againstMin, line.firstMin, r.workedMin) < 100;
  const time = (min: number) => minutesText(tr, min, bare ? 100 : 60);
  const spent = time(r.workedMin);
  const note = state === 'failed' ? tr('meter.failed')
    : state === 'still' ? (heldMin === null ? tr('meter.still') : tr('meter.heldFor', { time: minutesText(tr, heldMin) }))
      : !line ? tr(state === 'done' ? 'meter.done' : 'meter.noEstimate')
        : state === 'done' ? (line.pastMin === 0 ? tr('meter.onTime') : tr(line.pastMin < 0 ? 'meter.less' : 'meter.more', { time: time(Math.abs(line.pastMin)) }))
          : line.pastMin > 0 ? tr('meter.past', { time: time(line.pastMin) }) : tr(line.pastMin === 0 ? 'meter.leftUnder' : 'meter.left', { time: time(-line.pastMin) });
  if (!line) return { spent, total: '', first: '', bare, note, say: tr('meter.sayTime', { spent, note }) };
  const total = time(line.againstMin);
  const first = time(line.firstMin);
  return { spent, total, first, bare, note, say: line.revised ? tr('meter.sayRevised', { spent, total, first, note }) : tr('meter.say', { spent, total, note }) };
}

/** Where the figure comes from, and what the work waits for: the hover of the line, the caption of the panel. */
export function meterWhy(tr: Translate, work: MeterWork, r: MeterReading): string {
  const plan: WorkClock['plan'] = work.clock.plan;
  const why = !plan || !r.line ? tr('meter.why.none')
    : !r.line.revised ? tr('meter.why.first', { first: minutesText(tr, r.line.firstMin) })
      // Too few to read from: the server took twice the time spent (`estimatePlan`), so no share is claimed.
      : tr(plan.revisedMs === 2 * plan.reviseAtMs! ? 'meter.why.doubled' : 'meter.why.revised', {
        at: minutesText(tr, Math.round(plan.reviseAtMs! / MIN)), total: minutesText(tr, r.line.againstMin),
      });
  return work.held ? `${tr(`meter.why.${work.held.reason}`)} ${why}` : why;
}
