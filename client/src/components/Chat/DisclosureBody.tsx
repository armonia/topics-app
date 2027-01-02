/**
 * THE BODY OF A FOLD, the same for every fold in the transcript.
 *
 * It opens and closes by animating its HEIGHT (a grid track from 0fr to 1fr,
 * `MOTION.base`, `FOLD_EASE`), from the header down: the header never
 * moves, the content unrolls under it. Height and not a transform, for the
 * reason `transcriptRowResize.ts` records: a translated body enlarges the
 * scroller's overflow, and every geometry read during the slide is false. On
 * close the body stays in the tree for the length of its animation; under
 * reduced motion it comes and goes in one frame. A press while the body is
 * still moving turns it back from where it is.
 *
 * It is mounted only while open or closing, so a closed fold costs nothing,
 * and its children are rendered as soon as it opens: the track animates over
 * the content's real height, never over a box that is still empty.
 *
 * `onMotion` hears the length of the animation in the layout phase of the
 * change (a live tool row tells the transcript, `transcriptRowResize.ts`).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { FOLD_EASE, startAfterFirstFrame } from '../../lib/foldMotion';
import { animateEl, MOTION, pageIsHidden } from '../../lib/motion';
import { prefersReducedMotion } from '../../lib/reducedMotion';

export function DisclosureBody({ open, children, className, id, testId, onMotion, instantClose, followContent = true }: {
  open: boolean;
  /** A function is called only while the body is drawn: a closed one costs nothing. */
  children: ReactNode | (() => ReactNode);
  /** Applied to the box that holds the children (indent, padding, border). */
  className?: string;
  id?: string;
  testId?: string;
  onMotion?: (durationMs: number) => void;
  /**
   * Closes in one frame, like under reduced motion. For a body that folds by
   * itself (nobody pressed) at a moment the transcript must not be moving: an
   * animation that is still running when the turn ends is a move of the
   * transcript after the end.
   */
  instantClose?: boolean;
  /** Off where the content's own rows already animate their changes (the
   *  sidebar column): a second motion would add to theirs. */
  followContent?: boolean;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  const [shownOpen, setShownOpen] = useState(open);
  const [closing, setClosing] = useState(false);
  if (shownOpen !== open) {
    setShownOpen(open);
    // Where nothing will play (a hidden page) there is no end to wait for: the
    // body would stay drawn over what follows it.
    setClosing(!open && !instantClose && !prefersReducedMotion() && !pageIsHidden());
  }
  const animatedOpenRef = useRef(open);
  const closeAnimationRef = useRef<Animation | null>(null);
  /** The share of its open height the moving body had in the last frame drawn. */
  const drawnRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (animatedOpenRef.current === open) return;
    animatedOpenRef.current = open;
    const track = trackRef.current;
    if (!track) {
      onMotion?.(0);
      return;
    }
    // Where the body is now, as a share of its open height. Its opacity runs
    // with its height, so a press that turns back a body still on its way (a
    // quick close and reopen) reads it there and turns it from that point.
    // Restarted from the end it had set out from, the body first jumped shut
    // by all that was left of it, 47-55 px, and only then reopened (08/10).
    // The height last drawn comes first: Chromium stops an animation's clock
    // between two frames, WebKit lets it run, and read at the press the body
    // was already further on than the person saw it (65 to 124 px on a late
    // frame), so it jumped there before it turned.
    const running = track.getAnimations();
    const from = running.length > 0 ? drawnRef.current ?? Number(getComputedStyle(track).opacity) : open ? 0 : 1;
    const to = open ? 1 : 0;
    for (const a of running) a.cancel();
    const clip = track.firstElementChild as HTMLElement | null;
    // Filled backwards too. Chromium may start a new animation a tenth of a
    // millisecond after the time of the next frame, and that frame is then
    // before the start: without the fill it painted the track's own style, the
    // body wide open for one frame between two closed ones (08/10, start 13.3
    // and frame 13.2; chat-accordion-no-shift, "2 separate runs").
    const animation = animateEl(
      track,
      [{ gridTemplateRows: `${from}fr`, opacity: from }, { gridTemplateRows: `${to}fr`, opacity: to }],
      { duration: MOTION.base, easing: FOLD_EASE, fill: open ? 'backwards' : 'both' },
    );
    if (animation) startAfterFirstFrame(animation);
    drawnRef.current = null;
    if (animation && typeof ResizeObserver !== 'undefined') {
      // Called after the layout of each frame and before its paint.
      const drawn = new ResizeObserver(() => {
        const full = contentRef.current?.offsetHeight ?? 0;
        if (full > 0) drawnRef.current = Math.min(1, track.getBoundingClientRect().height / full);
      });
      drawn.observe(track);
      for (const end of ['finish', 'cancel']) animation.addEventListener(end, () => drawn.disconnect());
    }
    onMotion?.(animation ? MOTION.base : 0);
    if (clip) {
      // Clipped only while the track is shorter than the content: a menu or a
      // form inside an open body is never cut. Unclipped when this animation
      // finishes, never when a turn cancels it: the cancel is reported a frame
      // later, in the middle of the animation that took over, and the body
      // then unrolled unclipped.
      clip.style.overflow = animation ? 'hidden' : '';
      animation?.addEventListener('finish', () => { clip.style.overflow = ''; });
    }
    if (open) return;
    // Ended or taken away, a shut body leaves the tree: waiting for the end alone, one whose motion was cancelled, or never
    // began, stayed drawn. Only the last close speaks: a cancel is reported a frame late.
    closeAnimationRef.current = animation;
    const leave = () => { if (!closeAnimationRef.current || closeAnimationRef.current === animation) setClosing(false); };
    if (!animation) leave();
    else for (const end of ['finish', 'cancel']) animation.addEventListener(end, leave);
  }, [open, onMotion]);

  // The close animation fills `both` so the body holds its last frame until it
  // leaves the tree. In WebKit a finished animation that still fills is
  // "relevant" for good: the document timeline keeps it, its target and the
  // closures of its listeners (`clip`), so every body closed by hand stayed in
  // memory, detached, with its whole subtree (heap probe, three hours:
  // `tool-call-row-…>div` roots that were never collected). It is let go in
  // the layout phase of the commit that removed the body, before the paint,
  // and when the component goes away in the middle of a close.
  useLayoutEffect(() => {
    if (open || closing) return;
    closeAnimationRef.current?.cancel();
    closeAnimationRef.current = null;
  }, [open, closing]);
  useLayoutEffect(() => () => {
    closeAnimationRef.current?.cancel();
    closeAnimationRef.current = null;
  }, []);

  // The content of an OPEN body can change height by itself: a running shell
  // gets its output, a card swaps a loading line for its text. Left alone that
  // is a one-frame step of the whole transcript (core:F02, the output of a
  // live tool adding 30 px). The track follows the content with an explicit
  // height animation from the old height to the new one. It is armed in the
  // layout phase of the render that changed the content, never from a
  // ResizeObserver: a frame's script (a probe, a scroll follower) reads the
  // layout before the observers run, and would see the step for one frame.
  // The observer stays for a change that no render of this component brought.
  const contentRef = useRef<HTMLDivElement>(null);
  const contentHeightRef = useRef<number | null>(null);
  const followRef = useRef<Animation | null>(null);
  // Read through a ref: the callback is rarely stable, and re-arming the
  // observer on every render would forget the height it last saw.
  const onMotionRef = useRef(onMotion);
  const follow = useCallback(() => {
    const content = contentRef.current;
    const track = trackRef.current;
    if (!content || !track) return;
    const next = content.offsetHeight;
    const prev = contentHeightRef.current;
    contentHeightRef.current = next;
    if (prev === null || Math.abs(next - prev) < 1) return;
    const mine = followRef.current;
    // The open/close animation (not ours) already carries the height.
    if (track.getAnimations().some((a) => a !== mine)) return;
    // A follow still running restarts from where it is on screen.
    const from = mine ? track.getBoundingClientRect().height : prev;
    mine?.cancel();
    const animation = animateEl(track, [{ height: `${from}px` }, { height: `${next}px` }], { duration: MOTION.base, easing: FOLD_EASE });
    followRef.current = animation;
    if (!animation) return;
    onMotionRef.current?.(MOTION.base);
    const clip = track.firstElementChild as HTMLElement | null;
    if (clip) clip.style.overflow = 'hidden';
    animation.addEventListener('finish', () => {
      if (followRef.current === animation) { followRef.current = null; if (clip) clip.style.overflow = ''; }
    });
  }, []);
  useLayoutEffect(() => {
    onMotionRef.current = onMotion;
    if (open) { if (followContent) follow(); } else contentHeightRef.current = null;
  });
  useEffect(() => {
    const content = contentRef.current;
    const track = trackRef.current;
    if (!followContent || !open || !content || !track || typeof ResizeObserver === 'undefined') return;
    const clip = track.firstElementChild as HTMLElement | null;
    const observer = new ResizeObserver(follow);
    observer.observe(content);
    return () => { observer.disconnect(); followRef.current?.cancel(); followRef.current = null; if (clip) clip.style.overflow = ''; };
  }, [open, follow, followContent]);

  if (!open && !closing) return null;
  return (
    <div ref={trackRef} data-disclosure="" className="grid" style={{ gridTemplateRows: open ? '1fr' : '0fr' }}>
      <div className="min-h-0">
        <div ref={contentRef} id={id} data-testid={testId} className={className}>
          {typeof children === 'function' ? children() : children}
        </div>
      </div>
    </div>
  );
}
