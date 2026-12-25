/**
 * A duration as a person reads it: «12 min», «1 h 20», «2 g 4 h». The
 * countdowns printed «oltre la stima di 340 min»; past an hour the figure is
 * rounded so it does not claim a precision an estimate does not have.
 */
import type { WorkMeasure } from '../../../shared/work-measure';

type Translate = (key: string, vars?: Record<string, string | number>) => string;

const DAY_MIN = 24 * 60;

export function etaText(tr: Translate, ms: number): string {
  const raw = Math.max(1, Math.round(ms / 60_000));
  if (raw < 60) return tr('eta.min', { n: raw });
  // 5 minutes under three hours, a quarter of an hour up to a day, whole hours past it.
  const step = raw < 180 ? 5 : raw < DAY_MIN ? 15 : 60;
  const min = Math.round(raw / step) * step;
  if (min < DAY_MIN) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? tr('eta.hm', { h, m }) : tr('eta.h', { h });
  }
  const hours = Math.round(min / 60);
  const d = Math.floor(hours / 24);
  const h = hours % 24;
  return h ? tr('eta.dh', { d, h }) : tr('eta.d', { d });
}

/** Whole minutes as they are, for figures read against one another: «28 min», «1 h 52». Up to `asMinutes` they stay minutes, so 28 of 65 subtracts by eye. */
export function minutesText(tr: Translate, min: number, asMinutes = 60): string {
  if (min < 1) return tr('meter.under');
  if (min < asMinutes) return tr('eta.min', { n: min });
  const h = Math.floor(min / 60);
  if (h >= 24) return h % 24 ? tr('eta.dh', { d: Math.floor(h / 24), h: h % 24 }) : tr('eta.d', { d: h / 24 });
  return min % 60 ? tr('eta.hm', { h, m: String(min % 60).padStart(2, '0') }) : tr('eta.h', { h });
}

/** The countdown in one short piece: «~40 min», saying so when it was re-estimated, or how far past the estimate it is. */
export function countdownText(tr: Translate, { estimate }: WorkMeasure): string {
  if (!estimate) return '';
  if (estimate.overMs > 0) return tr('board.countdown.over', { time: etaText(tr, estimate.overMs) });
  return tr(estimate.revised ? 'board.countdown.leftRevised' : 'board.countdown.left', { time: etaText(tr, estimate.leftMs) });
}

/** The tooltip: the time worked, and where the figure comes from. */
export function countdownTitle(tr: Translate, { workedMs, estimate }: WorkMeasure): string {
  if (!estimate) return '';
  const spent = etaText(tr, workedMs);
  const total = etaText(tr, estimate.currentMs);
  return estimate.revised
    ? tr('board.countdown.titleRevised', { spent, from: etaText(tr, estimate.firstMs), to: total })
    : tr('board.countdown.title', { spent, total });
}
