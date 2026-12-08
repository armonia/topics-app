/**
 * A count in a tile: 950, 4.2K, 47K, 3.1M, 114.1B. One rule for the profile
 * header and the profile stats in Settings, which show the same figures: two
 * private copies had drifted (one stopped at millions, so 1.1e11 tokens came
 * out as «114109.1M» and overflowed its tile on a phone).
 */
export function compactCount(n: number): string {
  const a = Math.abs(n);
  if (a >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, '')}B`;
  if (a >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M`;
  if (a >= 1e4) return `${Math.round(n / 1e3)}K`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(n));
}
