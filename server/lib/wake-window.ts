/**
 * HOW LONG AN AUTOMATIC WAKE WAITS BEFORE IT STARTS THE CHAT'S TURN.
 *
 * Every wake is a paid turn. In the coordinator chat the automatic ones were 80%
 * of the turns' cost, and two wakes were a median of 126 s apart while the old
 * windows were 1.5 and 2 s: nothing was ever merged. Calm news (a card in review
 * or done, a sub-agent that completed) now waits for a quiet stretch, so a
 * burst becomes one turn; news that needs the chat now (a failure, a question)
 * goes out after the short window and takes the calm news with it.
 */
export interface WakeEntry {
  /** When it was queued (ms). */
  at: number;
  /** Failure or question: not worth waiting for. */
  urgent: boolean;
}

export interface WakeWindows {
  /** Short window of urgent news. */
  urgentMs: number;
  /** Calm news goes when nothing new has arrived for this long. */
  quietMs: number;
  /** ...but never later than this after the first calm item, however busy the stream. */
  maxMs: number;
}

/** Calm news: a quiet stretch of 3 minutes, a cap of 15. */
export const CALM_WAKE_QUIET_MS = 3 * 60_000;
export const CALM_WAKE_MAX_MS = 15 * 60_000;

/**
 * The e2e bench's calm windows, in place of the 3 and 15 minutes: a spec waits
 * seconds for the parent's turn, not minutes. Only a server started with
 * `TOPICS_E2E=1` takes them; production never reads the variable.
 */
const BENCH_QUIET_MS = 1_500;
const BENCH_MAX_MS = 6_000;
const benchOn = (): boolean => process.env.TOPICS_E2E === "1";
export function calmWakeQuietMs(): number {
  return benchOn() ? BENCH_QUIET_MS : CALM_WAKE_QUIET_MS;
}
export function calmWakeMaxMs(): number {
  return benchOn() ? BENCH_MAX_MS : CALM_WAKE_MAX_MS;
}

/** The moment (ms) the queued entries should go out; `null` for none. */
export function wakeDeadline(entries: readonly WakeEntry[], w: WakeWindows): number | null {
  let deadline: number | null = null;
  const take = (t: number) => { deadline = deadline === null ? t : Math.min(deadline, t); };
  let firstCalm = Infinity;
  let lastCalm = -Infinity;
  for (const e of entries) {
    if (e.urgent) take(e.at + w.urgentMs);
    else { firstCalm = Math.min(firstCalm, e.at); lastCalm = Math.max(lastCalm, e.at); }
  }
  if (lastCalm > -Infinity) take(Math.min(lastCalm + w.quietMs, firstCalm + w.maxMs));
  return deadline;
}
