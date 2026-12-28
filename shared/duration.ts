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

/**
 * HOW LONG AGO: `now`, `5 min`, `3 h`, `2 d`, `4 mo`, with the words of the language it is asked for.
 *
 * The age of something past, in one unit, with the space every measure takes.
 * The words around it («{label} fa») are the caller's: under a minute there is
 * no figure to put them around.
 */
export function ageText(ms: number, locale: "it" | "en" = "en"): string {
  if (!Number.isFinite(ms)) return "";
  const it = locale === "it";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return it ? "ora" : "now";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} ${it ? "g" : "d"}`;
  const months = Math.floor(days / 30);
  return it ? `${months} mes${months === 1 ? "e" : "i"}` : `${months} mo`;
}
