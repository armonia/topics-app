/**
 * Countdown and weight of work in progress as one plain line, for the places
 * that have only text: a tab's tooltip, the rows of the lists, the tray menu.
 * The same two calculations the components draw (`workMeasure`,
 * `sessionWeight`), so a line and a chip cannot disagree.
 *
 * Each part is present only if it is known: no estimate, no countdown; no
 * context from the provider, no percent; nothing spent, no tokens. With
 * nothing known the line is empty.
 */
import { sessionWeight } from '../../../shared/task-countdown';
import { workMeasure, type RunningSummary, type WorkClock } from '../../../shared/work-measure';
import type { WorkWeight } from '../../../shared/live-work';
import { fmtTok } from '../components/Board/format';
import { countdownText, etaText } from './etaText';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface WorkLineInput {
  clock: WorkClock;
  now: number;
  weight?: WorkWeight | null;
}

export function workLine(tr: Translate, i: WorkLineInput): string {
  const parts: string[] = [];
  const left = countdownText(tr, workMeasure(i.clock, i.now));
  if (left) parts.push(left);
  if (i.weight) {
    const w = sessionWeight({ ...i.weight });
    if (w.percent != null && w.usedTokens != null) parts.push(tr('workLine.context', { approx: w.estimated ? '≈ ' : '', pct: w.percent, used: fmtTok(w.usedTokens) }));
    if (w.billableTokens > 0) parts.push(tr('workLine.tokens', { n: fmtTok(w.billableTokens) }));
  }
  return parts.join(' · ');
}

/** What a count of work in progress says about time: when the first should be done, how many are past their estimate. Empty when nothing is known. */
export function runningLine(tr: Translate, s: RunningSummary): string {
  const parts: string[] = [];
  if (s.nearestLeftMs !== null) parts.push(tr('board.countdown.left', { time: etaText(tr, s.nearestLeftMs) }));
  if (s.over > 0) parts.push(tr('workLine.over', { n: s.over }));
  return parts.join(' · ');
}
