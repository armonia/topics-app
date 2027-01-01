/**
 * THE PHONE'S NOTICES OVER THE COMPOSER OF THE CHAT IN FRONT, not under it.
 *
 * While this chat is the one on screen the notices reserve nothing at the foot,
 * and stand on the composer block: the field is where it was from the first
 * frame, whatever comes or goes. Published in the layout phase, so there is no
 * frame with the old room.
 *
 * A centred composer (an empty chat) has the notices below it, where they were:
 * above it they would cover the greeting. Unless there is no room for them.
 */
import { useLayoutEffect, type RefObject } from 'react';
import { NOTICE_LIFT_PROPERTY, NOTICE_RESERVE_PROPERTY } from '../../lib/selectionStyles';
import { useLayoutMobile } from '../../hooks/useMobile';
import { usePaneAlive } from '../../state/paneLiveness';
import type { ComposerResizeHandler } from './useComposerDock';

/** Two notices, one on the other: the most the band shows. */
const NOTICES_MAX_PX = 150;

/** `inFront`: the chat on screen of a phone. `above`: the notices cover the end of its transcript. */
export function useNoticeOverComposer({ composerResizeRef, isMobile, isFocused, inputAreaHeight, composerOffset }: {
  /** The list's re-pin, the one a growing composer calls. */
  composerResizeRef: RefObject<ComposerResizeHandler | null>;
  isMobile: boolean;
  isFocused: boolean;
  inputAreaHeight: number;
  /** How far the centred composer stands off the bottom; 0 when docked. */
  composerOffset: number;
}): { inFront: boolean; above: boolean } {
  // The pane in front. On a phone that is the one on screen, even before anything has the focus (a new device).
  const alive = usePaneAlive();
  const onePane = useLayoutMobile();
  const inFront = isMobile && (isFocused || (onePane && alive));
  const above = inFront && composerOffset < NOTICES_MAX_PX;
  useLayoutEffect(() => {
    if (!inFront) return;
    const root = document.documentElement;
    root.style.setProperty(NOTICE_RESERVE_PROPERTY, '0px');
    return () => {
      root.style.removeProperty(NOTICE_RESERVE_PROPERTY);
      root.style.removeProperty(NOTICE_LIFT_PROPERTY);
    };
  }, [inFront]);
  useLayoutEffect(() => {
    if (inFront) document.documentElement.style.setProperty(NOTICE_LIFT_PROPERTY, `${above ? Math.round(inputAreaHeight + composerOffset) : 0}px`);
  }, [inFront, above, inputAreaHeight, composerOffset]);
  // The list's foot is as much taller as the notice (`CHAT_NOTICE_PROPERTY`),
  // so it is followed like a composer that grows: who reads the end keeps the
  // last line in view, who reads further up is not moved. The band writes its
  // height on the document, and this runs right after, before the paint.
  useLayoutEffect(() => {
    if (!above) return;
    const root = document.documentElement;
    const read = () => parseFloat(root.style.getPropertyValue('--mobile-transport-h')) || 0;
    let height = 0;
    const follow = () => {
      const now = read();
      if (now === height) return;
      const grew = now > height;
      height = now;
      composerResizeRef.current?.(grew);
    };
    follow();
    const observer = new MutationObserver(follow);
    observer.observe(root, { attributes: true, attributeFilter: ['style'] });
    return () => observer.disconnect();
  }, [above, composerResizeRef]);
  return { inFront, above };
}
