import { useCallback, useLayoutEffect, useRef, type RefObject, type UIEvent } from 'react';

/** At the end of the box within this: a reader a few pixels up has gone up on purpose. */
const FOLLOW_SLACK_PX = 4;

/** A box that keeps its end in sight as `content` grows, until the reader scrolls up inside it. */
export function useFollowEnd<T extends HTMLElement>(content: unknown, enabled = true): { ref: RefObject<T | null>; onScroll: (e: UIEvent<T>) => void } {
  const ref = useRef<T>(null);
  const followRef = useRef(true);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && enabled && followRef.current) el.scrollTop = el.scrollHeight;
  }, [content, enabled]);
  const onScroll = useCallback((e: UIEvent<T>) => {
    const el = e.currentTarget;
    followRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
  }, []);
  return { ref, onScroll };
}
