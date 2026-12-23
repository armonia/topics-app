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
import { useEffect, useLayoutEffect, type RefObject } from 'react';
import { CHAT_NOTICE_ROOM_PROPERTY, NOTICE_LIFT_PROPERTY, NOTICE_RESERVE_PROPERTY } from '../../lib/selectionStyles';

/** Two notices, one on the other: the most the band shows. */
const NOTICES_MAX_PX = 150;

/** Returns whether the notices cover the end of the transcript. */
export function useNoticeOverComposer({ paneRootRef, inFront, inputAreaHeight, composerOffset }: {
  paneRootRef: RefObject<HTMLDivElement | null>;
  /** On a phone, and the pane in front. */
  inFront: boolean;
  inputAreaHeight: number;
  /** How far the centred composer stands off the bottom; 0 when docked. */
  composerOffset: number;
}): boolean {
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
  // The room to scroll the covered lines above the notice, only once the reader
  // scrolls: there from the start, every pin to the end would count it and move
  // the conversation by the notice's height as it comes and goes.
  useEffect(() => {
    const pane = paneRootRef.current;
    if (!above || !pane) return;
    const arm = () => {
      const shown = parseFloat(document.documentElement.style.getPropertyValue('--mobile-transport-h')) > 0;
      if (shown) pane.style.setProperty(CHAT_NOTICE_ROOM_PROPERTY, 'var(--mobile-transport-h, 0px)');
      else pane.style.removeProperty(CHAT_NOTICE_ROOM_PROPERTY);
    };
    pane.addEventListener('wheel', arm, { passive: true });
    pane.addEventListener('touchstart', arm, { passive: true });
    return () => {
      pane.removeEventListener('wheel', arm);
      pane.removeEventListener('touchstart', arm);
      pane.style.removeProperty(CHAT_NOTICE_ROOM_PROPERTY);
    };
  }, [above, paneRootRef]);
  return above;
}
