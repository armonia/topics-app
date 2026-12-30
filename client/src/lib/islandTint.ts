import { fromHex } from './iconTint';

/**
 * Is a card's colour kin to the amber of a row that asks or the red of one in error?
 * From pink through red and orange to yellow (320° to 70°). A grey has no hue and is never warm.
 */
export function isWarmTint(color: string): boolean {
  const rgb = fromHex(color);
  if (!rgb) return false;
  const { r, g, b } = rgb;
  const max = Math.max(r, g, b);
  const span = max - Math.min(r, g, b);
  if (span < 24) return false;
  const turn = max === r ? (g - b) / span : max === g ? 2 + (b - r) / span : 4 + (r - g) / span;
  const hue = (turn * 60 + 360) % 360;
  return hue >= 320 || hue <= 70;
}
