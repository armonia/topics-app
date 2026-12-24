import { useLayoutEffect, useRef, type RefObject } from 'react';
import { animateEl, MOTION } from './motion';

/**
 * THE CLOCK OF A FOLD: one duration, one curve, one start for everything a
 * press on a fold changes (its body, the ground of its card, its arrow).
 *
 * The curve is gentle at both ends. A body that opens in a loaded page
 * spends tens of milliseconds in layout before its first frame, and the
 * animation clock runs through them: with `EASE.standard`, which is steep at
 * the start, the first painted frame already sat at 82% of the way (core:F02,
 * 25.9 of 31.6 px in one frame). This one is at 30% after the same delay.
 */
export const FOLD_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)';

/**
 * Start an animation's clock two frames after it was made, not at once. The
 * first frame of a body that opens carries its layout (and, in a loaded page,
 * tens of milliseconds of other work), and the clock of an animation that
 * started before it counts them: the next frame then finds it two thirds of
 * the way through and the body steps (core:F02, 20 to 26 px in one frame).
 * Until then it holds its first keyframe, which the fill makes visible.
 *
 * Animations made in one commit get the same frame time, so they start on the
 * same instant.
 */
export function startAfterFirstFrame(animation: Animation): void {
  animation.pause();
  requestAnimationFrame(() => {
    requestAnimationFrame((frameTime) => {
      if (animation.playState === 'paused') animation.startTime = frameTime;
    });
  });
}

/**
 * Moves an element along with the fold that opens or closes in the same
 * commit. `at` says how it looks with the fold open by `share` (0 to 1). A
 * press in the middle turns it back from where it is, like the body.
 */
export function useFoldAlong(
  ref: RefObject<HTMLElement | null>,
  open: boolean,
  at: (share: number, el: HTMLElement) => Keyframe,
  opts?: {
    pseudoElement?: string;
    /** For a piece that leaves the tree once the fold is open: it keeps its last frame until it does. */
    onGone?: () => void;
  },
): void {
  const shown = useRef(open);
  const move = useRef<{ animation: Animation; from: number; to: number } | null>(null);
  useLayoutEffect(() => {
    if (shown.current === open) return;
    shown.current = open;
    const to = open ? 1 : 0;
    const running = move.current;
    const from = running
      ? running.from + (running.to - running.from) * (running.animation.effect?.getComputedTiming().progress ?? 0)
      : 1 - to;
    running?.animation.cancel();
    move.current = null;
    const el = ref.current;
    const animation = el && animateEl(el, [at(from, el), at(to, el)], {
      duration: MOTION.base, easing: FOLD_EASE, fill: open && opts?.onGone ? 'both' : 'backwards', pseudoElement: opts?.pseudoElement,
    });
    if (!animation) { if (open) opts?.onGone?.(); return; }
    startAfterFirstFrame(animation);
    move.current = { animation, from, to };
    animation.addEventListener('finish', () => {
      if (move.current?.animation !== animation) return;
      if (open && opts?.onGone) opts.onGone();
      else move.current = null;
    });
  });
  useLayoutEffect(() => () => { move.current?.animation.cancel(); move.current = null; }, []);
}
