type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** Whole minutes as they are, for figures read against one another: «28 min», «1 h 52». Up to `asMinutes` they stay minutes, so 28 of 65 subtracts by eye. */
export function minutesText(tr: Translate, min: number, asMinutes = 60): string {
  if (min < 1) return tr('meter.under');
  if (min < asMinutes) return tr('eta.min', { n: min });
  const h = Math.floor(min / 60);
  if (h >= 24) return h % 24 ? tr('eta.dh', { d: Math.floor(h / 24), h: h % 24 }) : tr('eta.d', { d: h / 24 });
  return min % 60 ? tr('eta.hm', { h, m: String(min % 60).padStart(2, '0') }) : tr('eta.h', { h });
}
