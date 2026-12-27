/**
 * IS ANYTHING BEHIND THE TITLE? (CHROME-UNDER-02)
 *
 * With the tabs at the side the window's title has no fill at rest, and what
 * scrolls passes right under it: bare letters over moving text cannot be read.
 * The card that owns the bar carries `data-content-under` while the pane in
 * front is scrolled, and index.css gives the title its glass only then.
 *
 * One listener for the whole app and one attribute, no state: a scroll that
 * changes nothing costs one attribute read.
 */

/** What scrolls under a bar: the panes' scrollers and the chat's list. */
const SCROLLERS = '.under-chrome-scroll, [data-testid="chat-message-list"]';
const UNDER = 'data-content-under';

/** The card whose own bar is over this element. */
function barCard(el: Element): Element | null {
  for (let card = el.closest('[data-split-card]'); card; card = card.parentElement?.closest('[data-split-card]') ?? null) {
    if (card.querySelector(':scope > .pane-chrome-bar')) return card;
  }
  return null;
}

/** Scrolled, and its room is the bar's: under a banner or on a phone it is 0. */
function isUnder(el: HTMLElement): boolean {
  return el.clientHeight > 0 && el.scrollTop > 1
    && Number.parseFloat(getComputedStyle(el).getPropertyValue('--chat-gutter')) > 0;
}

/** Reads again the card over `el`: a pane was shown, hidden or moved. */
export function syncContentUnder(el: Element): void {
  const card = barCard(el);
  if (!card) return;
  const under = Array.from(card.querySelectorAll<HTMLElement>(SCROLLERS))
    .some((scroller) => isUnder(scroller) && barCard(scroller) === card);
  card.toggleAttribute(UNDER, under);
}

function onScroll(e: Event): void {
  const el = e.target;
  if (!(el instanceof HTMLElement) || !el.matches(SCROLLERS)) return;
  if (el.scrollTop > 1 && barCard(el)?.hasAttribute(UNDER)) return;
  syncContentUnder(el);
}

export function watchContentUnder(): () => void {
  document.addEventListener('scroll', onScroll, { capture: true, passive: true });
  return () => document.removeEventListener('scroll', onScroll, { capture: true });
}
