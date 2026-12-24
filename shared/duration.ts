/**
 * HOW A DURATION IS WRITTEN: `42s`, `7m`, `7m 05s`, `1h 02m`.
 *
 * One writer under the formatters that already print this shape. What differs
 * between them is only whether the seconds stay past the first minute, and
 * whether a part of a second rounds or is dropped: both are arguments here.
 * The formatters that print another shape keep it until their surface moves to
 * the work measure.
 */
export interface DurationStyle {
  /** Keep the seconds up to the hour: a readout somebody watches move. */
  seconds?: boolean;
  /** Round to the nearest second instead of dropping what is not whole. */
  round?: boolean;
}

export function durationText(ms: number, style: DurationStyle = {}): string {
  const total = Math.max(0, style.round ? Math.round(ms / 1000) : Math.floor(ms / 1000));
  if (total < 60) return `${total}s`;
  const two = (n: number) => String(n).padStart(2, "0");
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return style.seconds ? `${minutes}m ${two(total % 60)}s` : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h ${two(minutes % 60)}m`;
}
