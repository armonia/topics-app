import { useLayoutEffect, useRef } from 'react';
import { gripThumb, markNativeBeside } from '@/lib/scrollbarGrip';
import { trackScrollEdges } from '@/lib/scrollEdges';

/** How long the thumb stays after the last scroll, with the pointer away. */
const LINGER_MS = 800;
/** The shortest thumb: below this it reads as a dot. */
const MIN_THUMB_PX = 24;

/**
 * The scroll position of the `.sidebar-scroll` right before it, drawn in the
 * column's 6px right margin.
 *
 * Drawn by us because no native bar can stay there: macOS lays its own over
 * the cards, and a styled one takes its width from the rows the moment they
 * overflow. The hand on it is in `lib/scrollbarGrip`: the strip that resizes
 * the column lies over this margin and passes the scrollbar its share.
 *
 * On the column itself it also tells the header and the foot, which float over
 * the rows, whether anything is under them (`data-at-top`, `data-at-bottom`).
 */
export function ScrollThumb({ inner = false }: { inner?: boolean }) {
  const railRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const rail = railRef.current;
    const scroller = rail?.previousElementSibling as HTMLElement | null;
    const thumb = rail?.firstElementChild as HTMLElement | null;
    if (!rail || !scroller || !thumb) return;
    const column = scroller.matches('.sidebar-column') ? scroller.closest<HTMLElement>('[data-sidebar]') : null;
    let linger = 0;
    const draw = () => {
      const { scrollTop, scrollHeight, clientHeight } = scroller;
      const room = scrollHeight - clientHeight;
      const railHeight = rail.clientHeight;
      column?.toggleAttribute('data-at-top', scrollTop <= 0);
      column?.toggleAttribute('data-at-bottom', room - scrollTop <= 1);
      rail.toggleAttribute('data-overflows', room > 1);
      if (room <= 1) return;
      const height = Math.max(MIN_THUMB_PX, (railHeight * clientHeight) / scrollHeight);
      const share = Math.min(1, Math.max(0, scrollTop / room));
      thumb.style.height = `${height}px`;
      thumb.style.transform = `translateY(${share * (railHeight - height)}px)`;
    };
    const onScroll = () => {
      rail.setAttribute('data-scrolling', '');
      clearTimeout(linger);
      linger = window.setTimeout(() => rail.removeAttribute('data-scrolling'), LINGER_MS);
    };
    column?.setAttribute('data-edges-new', '');
    draw();
    const drawn = requestAnimationFrame(() => requestAnimationFrame(() => column?.removeAttribute('data-edges-new')));
    const stopTracking = trackScrollEdges(scroller, draw);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    const onEnter = () => markNativeBeside(rail);
    scroller.addEventListener('mouseenter', onEnter);
    return () => {
      stopTracking();
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('mouseenter', onEnter);
      clearTimeout(linger);
      cancelAnimationFrame(drawn);
      column?.removeAttribute('data-edges-new');
      column?.setAttribute('data-at-top', '');
      column?.setAttribute('data-at-bottom', '');
    };
  }, []);
  return (
    <div ref={railRef} aria-hidden="true" data-testid="scroll-rail" className={inner ? 'scroll-rail scroll-rail-inner' : 'scroll-rail'}>
      <div data-testid="scroll-thumb" onMouseDown={gripThumb} />
    </div>
  );
}
