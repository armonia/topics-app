/**
 * «AT THIS PACE»: does the quota of a window last until it resets? Worked out
 * from the two numbers every installation has (the share used and when it
 * resets), so the answer is there with or without the usage hub.
 */
export const WEEK_MS = 7 * 24 * 3_600_000;

export type Forecast =
  /** At this pace part of the window is left over at the reset. */
  | { kind: 'lasts'; leftPct: number }
  /** It ends before the reset, at `endsAtMs`. */
  | { kind: 'ends'; endsAtMs: number }
  | { kind: 'spent' };

/** Below this share of the week gone, one long afternoon would read as a pace. */
const MIN_ELAPSED = 0.05;

export function weekForecast(pct: number | null, resetsAtMs: number | null, now: number): Forecast | null {
  if (pct === null || resetsAtMs === null || resetsAtMs <= now) return null;
  if (pct >= 100) return { kind: 'spent' };
  const elapsedMs = now - (resetsAtMs - WEEK_MS);
  if (elapsedMs < WEEK_MS * MIN_ELAPSED) return null;
  if (pct <= 0) return { kind: 'lasts', leftPct: 100 };
  const endsAtMs = now + ((100 - pct) * elapsedMs) / pct;
  if (endsAtMs < resetsAtMs) return { kind: 'ends', endsAtMs };
  return { kind: 'lasts', leftPct: Math.max(0, Math.round(100 - (pct * WEEK_MS) / elapsedMs)) };
}
