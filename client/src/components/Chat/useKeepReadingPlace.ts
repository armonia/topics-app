import { useEffect, useLayoutEffect, useRef } from 'react';
import { scrollParent } from '../../hooks/useLoadOnReach';

/**
 * Keeps the text under the reader still when a block above the top of the
 * transcript changes height because its wording was swapped (a translation
 * landing, «Original»). The list turns scroll anchoring off on its scroller, and
 * WebKit has none at all, so nothing else does.
 *
 * Only inside the message the reader is on: a message wholly above the screen is
 * the list's own business, and correcting it here too would move it twice.
 * A change of `content` (the model writing) is not a swap and is left alone.
 */
export function useKeepReadingPlace(el: HTMLElement | null, content: string, shown: string): void {
  const last = useRef({ content, height: 0 });
  // The height before the next swap, also after the pane was resized.
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      last.current.height = el.offsetHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  useLayoutEffect(() => {
    if (!el) return;
    const before = last.current;
    last.current = { content, height: el.offsetHeight };
    const grown = last.current.height - before.height;
    if (before.content !== content || before.height === 0 || grown === 0) return;
    const scroller = scrollParent(el);
    const item = el.closest('[data-item-index]');
    // A scroller that anchors by itself must not be corrected twice. WebKit answers nothing here.
    if (!scroller || !item || getComputedStyle(scroller).overflowAnchor === 'auto') return;
    const top = scroller.getBoundingClientRect().top;
    if (el.getBoundingClientRect().top < top && item.getBoundingClientRect().bottom > top) scroller.scrollTop += grown;
  }, [el, content, shown]);
}
