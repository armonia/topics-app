/**
 * Calls `onChange` whenever what a scroller hides above or below can have
 * changed: it scrolled, it was resized, or its content grew, shrank or was
 * replaced. A `scroll` listener alone misses the last three: an accordion that
 * closes brings the end of a list into view without a scroll event.
 */
export function trackScrollEdges(scroller: HTMLElement, onChange: () => void): () => void {
  scroller.addEventListener('scroll', onChange, { passive: true });
  const sizes = new ResizeObserver(onChange);
  const watch = () => {
    sizes.disconnect();
    sizes.observe(scroller);
    for (const child of scroller.children) sizes.observe(child);
  };
  watch();
  const children = new MutationObserver(watch);
  children.observe(scroller, { childList: true });
  return () => {
    scroller.removeEventListener('scroll', onChange);
    sizes.disconnect();
    children.disconnect();
  };
}
