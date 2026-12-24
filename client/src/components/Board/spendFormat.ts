/**
 * THE SPEND CAPS, READ AND WRITTEN AS A SHARE of an account's week.
 *
 * The server keeps a cap in cents and compares it in cents: the threshold never
 * moves by itself. A box shows it through the measured rate, so the share it
 * shows may drift by a hair as the rate does; the cents change only when a
 * person writes a different share.
 */
const digitsOf = (pct: number) => (pct < 1 ? 2 : 1);

/** What a cap box shows, as an input reads it: EMPTY when there is no cap, since zero is the absence of one. */
export function capBoxValue(cents: number, pointsPerUsd: number | null): string {
  if (cents <= 0 || pointsPerUsd === null) return '';
  const pct = (cents / 100) * pointsPerUsd;
  return String(Number(pct.toFixed(digitsOf(pct))));
}

/** The cents of a written share, or `null` when the text says what the box already said: nothing to write. */
export function capCentsOf(raw: string, shown: string, pointsPerUsd: number | null): number | null {
  if (raw.trim() === shown || pointsPerUsd === null) return null;
  const pct = raw.trim() === '' ? 0 : Number(raw);
  return Number.isFinite(pct) && pct > 0 ? Math.max(1, Math.round((pct / pointsPerUsd) * 100)) : 0;
}
