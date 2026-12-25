import type { MachinePayment } from '../../../../shared/usage-amount';

/**
 * THE SPEND CAPS, READ AND WRITTEN AS A SHARE of an account's week, or in
 * dollars where the work is billed per use.
 *
 * The server keeps a cap in cents and compares it in cents: the threshold never
 * moves by itself. A box shows it through the measured rate, so the share it
 * shows may drift by a hair as the rate does; the cents change only when a
 * person writes a different share.
 */
export interface CapBoxUnit {
  kind: 'quota' | 'dollars';
  /** What one dollar of cap reads as in the box. */
  perUsd: number;
}

/**
 * The unit a cap is written in; `null` when there is none yet. On a plan the
 * only unit is the share, so without a quota history the cap waits: dollars
 * would be shown to someone they are not a bill for. A machine with both keeps
 * the share, and falls back on dollars because some of its work is billed.
 */
export function capUnit(payment: MachinePayment, pointsPerUsd: number | null): CapBoxUnit | null {
  if (payment === 'metered' || (payment === 'mixed' && pointsPerUsd === null)) return { kind: 'dollars', perUsd: 1 };
  return pointsPerUsd === null ? null : { kind: 'quota', perUsd: pointsPerUsd };
}

const digitsOf = (unit: CapBoxUnit, shown: number) => (unit.kind === 'dollars' || shown < 1 ? 2 : 1);

/** What a cap box shows, as an input reads it: EMPTY when there is no cap, since zero is the absence of one. */
export function capBoxValue(cents: number, unit: CapBoxUnit | null): string {
  if (cents <= 0 || unit === null) return '';
  const shown = (cents / 100) * unit.perUsd;
  return String(Number(shown.toFixed(digitsOf(unit, shown))));
}

/** The cents of a written cap, or `null` when the text says what the box already said: nothing to write. */
export function capCentsOf(raw: string, shown: string, unit: CapBoxUnit | null): number | null {
  if (raw.trim() === shown || unit === null) return null;
  const written = raw.trim() === '' ? 0 : Number(raw);
  return Number.isFinite(written) && written > 0 ? Math.max(1, Math.round((written / unit.perUsd) * 100)) : 0;
}
