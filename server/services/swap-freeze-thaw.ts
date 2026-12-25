/**
 * WHEN A FROZEN TREE IS CONTINUED (`swap-freeze.ts`). Pure: the readings come
 * in, the first reason that holds comes out.
 */
import { FREEZE_MAX_MS, FREEZE_MIN_GB, NO_EFFECT_FROM_MS, NO_EFFECT_RATIO, NO_EFFECT_TO_MS, SWAP_EPISODE_CALM_MS, type ThawReason } from "../../shared/swap-freeze";

/** What a frozen tree is asked on every beat. The first answer that holds wins. */
export function thawReason(i: {
  now: number;
  frozenAt: number;
  ownerGone: boolean;
  sustained: boolean;
  /** How long the swap has been calm without a break, 0 while sustained. */
  calmForMs: number;
  heldGB: number | null;
  /** The two-minute held reading on the beat of the freeze. */
  heldGBAtFreeze: number | null;
  residentGBAtFreeze: number;
  pagesReadBackPerS: number | null;
  pagesReadBackAtFreeze: number | null;
  /** The no-effect question is asked once per freeze. */
  effectAlreadyRead: boolean;
}): ThawReason | null {
  if (i.ownerGone) return "owner gone";
  const age = i.now - i.frozenAt;
  // ROOM IS RELATIVE TO THE FREEZE. A stop gives no memory back, so an
  // absolute floor (6 GB plus the tree) was only ever reached when the OTHER
  // apps let go: 13 thaws measured, none of them for room (card cda99908,
  // finding 27). Room is now the machine having gained what the tree will
  // take back since it was stopped, or a calm that outlasted a whole episode.
  if (!i.sustained) {
    if (i.calmForMs >= SWAP_EPISODE_CALM_MS) return "room";
    const backGB = Math.max(i.residentGBAtFreeze, FREEZE_MIN_GB);
    if (i.heldGB != null && i.heldGBAtFreeze != null && i.heldGB - i.heldGBAtFreeze >= backGB) return "room";
  }
  if (
    !i.effectAlreadyRead && age >= NO_EFFECT_FROM_MS && age < NO_EFFECT_TO_MS &&
    i.pagesReadBackPerS != null && i.pagesReadBackAtFreeze != null && i.pagesReadBackAtFreeze > 0 &&
    i.pagesReadBackPerS >= NO_EFFECT_RATIO * i.pagesReadBackAtFreeze
  ) return "no effect";
  if (age >= FREEZE_MAX_MS) return "max";
  return null;
}
