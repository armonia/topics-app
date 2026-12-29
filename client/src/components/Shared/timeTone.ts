/**
 * WHICH TIME IS THIS, said with colour instead of with words.
 *
 * Two durations live next to each other on rows and tabs, and they answer
 * opposite questions:
 *   · "it has been going for 12m"  — running now, the number grows while you
 *     look at it. It belongs to the same event the loader is drawing.
 *   · "it answered 12m ago"        — finished, the number is a receipt and it
 *     will only get older.
 * Both were the same grey, so the only way to tell them apart was to read the
 * sentence around them, and on a tab there is no sentence.
 *
 * The rule here is one line long: the live number MOVES and keeps the normal
 * text ink (`time-live` in index.css, the shared shimmer travelling through
 * muted-to-full text), a number parked on a question wears the amber of the
 * frozen ring, and a receipt keeps the quiet, still tone the surface already
 * gives it. Movement is the distinction; colour is spent only on the one state
 * that is asking something of the reader.
 */

/** What the number is measuring, from the surface's point of view. */
export type TimeVoice = 'live' | 'waiting' | 'past';

/**
 * The extra classes for a time readout, or `null` when the surface should keep
 * its own quiet tone (a receipt).
 */
export function timeToneClass(voice: TimeVoice): string | null {
  if (voice === 'live') return 'time-live';
  if (voice === 'waiting') return 'text-amber-600 dark:text-amber-400';
  return null;
}

/** The voice of a subject's time, from the two facts every surface already has:
 *  is it working, and is it parked waiting for the user. */
export function timeVoice(working: boolean, awaitingInput: boolean): TimeVoice {
  if (working) return 'live';
  return awaitingInput ? 'waiting' : 'past';
}
