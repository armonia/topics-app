import { useLayoutEffect, useState, type RefObject } from 'react';
import { useWindowNarrowerThan } from '../../hooks/useMobile';

/** From this window width up the bar is the full row, with nothing folded. */
const FULL_BAR_WINDOW = 1280;
/** What the search (240), the five views and the sheet's button ask of the bar, with a finger's 44px targets. */
const VIEWS_ROOM = 560;
/** The same, plus the project filter at its widest (one project picked, a long name). */
const PROJECTS_ROOM = 760;

/**
 * THE BAR BETWEEN A PHONE AND A DESKTOP. Its controls need about 1050px, and with the sidebar open a tablet
 * leaves 578 to 944: they ran past the edge and the search was cut to a few letters. The phone's shape holds
 * (the search and one button for the rest), so it is that one, and what fits beside the search stays: the views
 * first, then the projects. The room is the BAR's, read with an observer, because a split narrows it too.
 *
 * `ready`: the bar is in the page (the skeleton comes first).
 */
export function useTabletBar(barRef: RefObject<HTMLElement | null>, ready: boolean) {
  const belowDesktop = useWindowNarrowerThan(FULL_BAR_WINDOW);
  const phone = useWindowNarrowerThan();
  const [room, setRoom] = useState(0);
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar || !ready) return;
    const read = () => setRoom(bar.clientWidth);
    read();
    const ro = new ResizeObserver(read);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [barRef, ready]);
  const tablet = belowDesktop && !phone;
  return { tablet, viewsFit: tablet && room >= VIEWS_ROOM, projectsFit: tablet && room >= PROJECTS_ROOM };
}
