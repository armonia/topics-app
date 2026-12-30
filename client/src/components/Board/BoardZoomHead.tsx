/**
 * The slider where the bar has no room for its five names: it stands still
 * under the bar, over the columns, and the cards go behind it and the bar alike
 * (`.board-zoom-head`, index.css). Its height is written on the board's area
 * before the paint, and what scrolls gives that room back inside its scroll.
 */
import { useLayoutEffect, useRef } from 'react';
import type { BoardZoomControl } from './useBoardZoom';
import { ZoomSlider } from './ZoomSlider';

export function BoardZoomHead(control: BoardZoomControl) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const head = ref.current;
    const area = head?.parentElement;
    if (!head || !area) return;
    const measure = () => area.style.setProperty('--zoom-head-h', `${head.offsetHeight}px`);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(head);
    return () => { observer.disconnect(); area.style.removeProperty('--zoom-head-h'); };
  }, []);
  return <div ref={ref} data-testid="board-zoom-head" className="board-zoom-head flex justify-center px-2 pt-1.5 sm:px-3"><ZoomSlider {...control} /></div>;
}
