/**
 * HOW A DURATION IS WRITTEN: `42 s`, `7 min`, `7 min 05 s`, `1 h 02`.
 *
 * One writer for every one, the shape of the work meter: twelve ways to write
 * the same time made two of them on one screen look like two facts. What
 * differs is only whether the seconds stay past the first minute, and whether
 * a part of a second rounds or is dropped: both are arguments here.
 */
export interface DurationStyle {
  /** Keep the seconds up to the hour: a readout somebody watches move. */
  seconds?: boolean;
  /** Round to the nearest second instead of dropping what is not whole. */
  round?: boolean;
}

export function durationText(ms: number, style: DurationStyle = {}): string {
  const total = Math.max(0, style.round ? Math.round(ms / 1000) : Math.floor(ms / 1000));
  if (total < 60) return `${total} s`;
  const two = (n: number) => String(n).padStart(2, "0");
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return style.seconds ? `${minutes} min ${two(total % 60)} s` : `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${two(minutes % 60)}`;
}
