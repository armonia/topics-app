/**
 * Says, to the board's zoom, which cards are INSIDE the thing it is put in (a
 * folded group, a version's card, the «show more» button). They have no form of
 * their own there, so in a flight they go into it and come out of it, instead
 * of vanishing. Draws nothing.
 */
import { useCallback } from 'react';
import { HELD, HOLDS_ATTR } from './zoomHeld';

export function ZoomHolds({ ids }: { ids: readonly string[] }) {
  const ref = useCallback((el: HTMLSpanElement | null) => { if (el) HELD.set(el, ids); }, [ids]);
  return <span ref={ref} hidden {...{ [HOLDS_ATTR]: '' }} />;
}
