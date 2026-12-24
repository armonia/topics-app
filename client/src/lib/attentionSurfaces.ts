import type { AttentionTier } from '../types';

/**
 * Two "needs you" surfaces, split by TIER so a permission gate never looks the
 * same as a finished turn (the fix for "one blue does two jobs, everything reads
 * equally urgent"). Both are the ACTUAL background of the tab/row (a solid fill
 * with white text), not a translucent overlay, and both breathe on the
 * compositor thread (an `::after` opacity pulse — see index.css).
 *
 *  - AWAITING_INPUT_SURFACE (LOUD amber): the session is blocked on a permission
 *    and needs an answer NOW → an assertive, faster/brighter pulse.
 *  - DONE_UNSEEN_SURFACE (calm blue): the turn finished / timed out → a gentle
 *    breathe that says "alive, look when you're ready".
 *
 * Pick by tier via {@link attentionSurface}. Shared by the tab bar AND the
 * sidebar so the two surfaces can't drift; change a hex here and every surface
 * of that tier moves together.
 *
 * NB: loading (running/tool-running) and awaiting are mutually exclusive in
 * time, so neither ever shows at the same instant as the loading spinner.
 */
// Each surface sets its OWN base text colour — dark on amber, white on blue —
// because white-on-amber is illegible (~2:1 contrast, the very grey-on-fill bug
// we're fixing) while black-on-amber is ~10:1, and blue wants white. Labels on a
// fill then just INHERIT this base (ON_FILL_TEXT = text-inherit), so the tier
// automatically gets the right text colour with no per-call-site branching.
/**
 * The tier tints, in ONE place.
 *
 * They were hand-written in four spots (the style module, the dot of
 * `SpaceSwitcher`, the status bar chip, the dot of `SessionActivityBar`) and the
 * fourth was ALREADY out of sync: `bg-sky-500`, a different blue from `#0a84ff`.
 * Nobody sees it one pixel at a time, only with two surfaces side by side.
 *
 * `#0a84ff` is macOS systemBlue, the tint the system uses for "this one is
 * waiting for you".
 */
export const TIER_DONE_BG = 'bg-[#0a84ff]';
export const TIER_INPUT_BG = 'bg-amber-500';
/** The turn ended badly and nobody has looked (`finished(error)`): systemRed, the
 *  red macOS uses for the same news, at the same weight as the blue. */
export const TIER_ERROR_BG = 'bg-[#ff3b30]';

/* `--fill-plate` is the ground of a chip on the fill, always away from the ink:
   lighter under the black, darker under the white. One plate for every tier took
   the white ink of the blue and the red down to 2:1. */
export const AWAITING_INPUT_SURFACE =
  `${TIER_INPUT_BG} text-black [--fill-plate:rgb(255_255_255/0.3)] animate-awaiting-attention`;
export const DONE_UNSEEN_SURFACE =
  `${TIER_DONE_BG} text-white [--fill-plate:rgb(0_0_0/0.35)] animate-awaiting-pulse`;
export const ERROR_UNSEEN_SURFACE =
  `${TIER_ERROR_BG} text-white [--fill-plate:rgb(0_0_0/0.35)] animate-awaiting-pulse`;

/** The fill class for an attention tier: 'needs-you' → loud amber, 'error' → red, 'done' → calm blue. */
export function attentionSurface(tier: AttentionTier): string {
  if (tier === 'needs-you') return AWAITING_INPUT_SURFACE;
  return tier === 'error' ? ERROR_UNSEEN_SURFACE : DONE_UNSEEN_SURFACE;
}

/**
 * Text classes for a label sitting ON an attention fill. They INHERIT the
 * surface's base colour (black on amber, white on blue — see above), which is
 * the fix for the "grey text on the fill" illegibility: a muted
 * `text-app-text-tertiary` timestamp / dark `text-app-text` name is swapped for
 * the surface's own high-contrast colour instead of a fixed tone that only
 * suited one tier. ON_FILL_TEXT for the primary label, ON_FILL_TEXT_SOFT
 * (dimmed) for secondary glyphs (timestamp, cloud, activity subline).
 */
export const ON_FILL_TEXT = 'text-inherit';
export const ON_FILL_TEXT_SOFT = 'text-inherit opacity-70';
/** A chip on a fill: the row's full ink on the fill's own plate. Never dimmed: its 11px strokes are mostly antialiasing, and the pulse whitens them too. */
export const ON_FILL_CHIP = 'text-inherit bg-[var(--fill-plate)]';
