/**
 * A click-to-ink overrun measured while the runner itself is oversubscribed says
 * nothing about the app (card d9569283: a queue group read 123 ms and 192 ms on
 * two gestures that sit at 25-60 ms on a quiet runner, with a load of 38 on 16
 * cores). Over this load per core the bench abstains (exit 2, not measured)
 * instead of failing every group.
 */
export const LOAD_PER_CORE_CEILING = 1;

export function runnerTooLoaded(load1m: number, cores: number): boolean {
  return cores > 0 && load1m / cores > LOAD_PER_CORE_CEILING;
}
