import { copyWithStills } from '../../lib/exitGhost';

/**
 * Keeps what the reader was looking at painted while a jump gets to its place.
 *
 * A far jump leaves the drawn rows behind: for a few frames the list has none
 * in view, then rows at guessed heights, then the right ones. The copy of the
 * last view lies over it until the destination is drawn and at rest, so the eye
 * goes from one page to the other in one frame. A picture, not a second list:
 * inert, without ids, never hit by the pointer.
 */
export function coverJump(scroller: HTMLElement): () => void {
  const list = scroller.querySelector<HTMLElement>('[data-testid="virtuoso-item-list"]');
  const host = scroller.parentElement;
  if (!list || !host || scroller.clientHeight === 0) return () => {};
  const view = scroller.getBoundingClientRect();
  const cover = document.createElement('div');
  cover.dataset.jumpCover = '';
  cover.setAttribute('aria-hidden', 'true');
  cover.inert = true;
  cover.className = 'absolute z-1 overflow-hidden bg-surface pointer-events-none';
  Object.assign(cover.style, {
    left: `${scroller.offsetLeft}px`,
    top: `${scroller.offsetTop}px`,
    width: `${scroller.clientWidth}px`,
    height: `${scroller.clientHeight}px`,
    maskImage: scroller.style.maskImage,
    webkitMaskImage: scroller.style.webkitMaskImage,
  });
  const copy = list.cloneNode(false) as HTMLElement;
  const box = list.getBoundingClientRect();
  let first = Infinity;
  // Only the rows in view: the ones drawn beyond the edges are never seen.
  for (const row of Array.from(list.children)) {
    const r = row.getBoundingClientRect();
    if (r.bottom <= view.top || r.top >= view.bottom) continue;
    first = Math.min(first, r.top);
    copy.appendChild(copyWithStills(row, new Map()));
  }
  if (first === Infinity) return () => {};
  for (const el of [copy, ...Array.from(copy.querySelectorAll('[id], [data-testid], [data-message-id], [data-index]'))]) {
    for (const name of ['id', 'data-testid', 'data-message-id', 'data-index']) el.removeAttribute(name);
  }
  Object.assign(copy.style, { position: 'absolute', margin: '0', padding: '0', left: `${box.left - view.left}px`, top: `${first - view.top}px`, width: `${box.width}px` });
  cover.appendChild(copy);
  host.appendChild(cover);
  return () => cover.remove();
}
