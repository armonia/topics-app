import { fromHex } from './iconTint';

/** A colour's place on the wheel, in degrees; null for a grey and for what is not a colour. */
export function hueOf(color: string): number | null {
  const rgb = fromHex(color);
  if (!rgb) return null;
  const { r, g, b } = rgb;
  const max = Math.max(r, g, b);
  const span = max - Math.min(r, g, b);
  if (span < 24) return null;
  const turn = max === r ? (g - b) / span : max === g ? 2 + (b - r) / span : 4 + (r - g) / span;
  return (turn * 60 + 360) % 360;
}

/**
 * Is a card's colour kin to the amber of a row that asks or the red of one in error?
 * From pink through red and orange to yellow (320° to 70°). A grey has no hue and is never warm.
 */
export function isWarmTint(color: string): boolean {
  const hue = hueOf(color);
  return hue !== null && (hue >= 320 || hue <= 70);
}
