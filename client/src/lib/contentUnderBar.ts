/**
 * IS ANYTHING BEHIND THE TITLE? (CHROME-UNDER-02)
 *
 * With the tabs at the side the window's title has no fill at rest, and what
 * scrolls passes right under it: bare letters over moving text cannot be read.
 * The card that owns the bar carries `data-content-under` while the pane in
 * front is scrolled, and index.css draws the veil of the title row only then.
 * Its value is the ground of the page below, so the veil has the same colour;
 * `data-line-under` says that a still line (the chat's, a table's head) starts right where the bar ends,
 * and the veil then stops there instead of fading past it.
 *
 * One listener for the whole app and one attribute, no state: a scroll that
 * changes nothing costs one attribute read.
 */

/** What scrolls under a bar: the panes' scrollers and the chat's list. */
const SCROLLERS = '.under-chrome-scroll, [data-testid="chat-message-list"]';
/** What stands still right where the bar ends: the chat's line, the head of a table or of a column. */
const LINES = '[data-testid="my-prompt-line"], [data-line-at-bar], .under-chrome-aside';
const UNDER = 'data-content-under';
const LINE_UNDER = 'data-line-under';

/** The card whose own bar is over this element. */
function barCard(el: Element): Element | null {
  for (let card = el.closest('[data-split-card]'); card; card = card.parentElement?.closest('[data-split-card]') ?? null) {
    if (card.querySelector(':scope > .pane-chrome-bar')) return card;
  }
  return null;
}

/** How much of a scroller lies behind the bar (and its still head): what is left is what the person sees. */
export function roomUnderBar(el: Element): number {
  return Number.parseFloat(getComputedStyle(el).getPropertyValue('--chat-gutter')) || 0;
}

/** Scrolled, and its room is the bar's: under a banner or on a phone it is 0. */
function isUnder(el: HTMLElement): boolean {
  return el.clientHeight > 0 && el.scrollTop > 1
    && roomUnderBar(el) > 0;
}

/** Reads again the card over `el`: a pane was shown, hidden or moved, or the chat's line came or went. */
export function syncContentUnder(el: Element): void {
  const card = barCard(el);
  if (!card) return;
  const under = Array.from(card.querySelectorAll<HTMLElement>(SCROLLERS))
    .find((scroller) => isUnder(scroller) && barCard(scroller) === card)
    // A terminal has no scroller of the page: its strip says it has rows up there.
    ?? Array.from(card.querySelectorAll<HTMLElement>('[data-rows-under-bar]')).find((rows) => rows.offsetHeight > 0 && barCard(rows) === card);
  if (under) card.setAttribute(UNDER, under.closest('.bg-app-bg, .bg-surface, [data-pane-shell]')?.matches('.bg-app-bg') ? 'app' : 'surface');
  else card.removeAttribute(UNDER);
  card.toggleAttribute(LINE_UNDER, Array.from(card.querySelectorAll(LINES))
    .some((line) => line.getClientRects().length > 0 && barCard(line) === card));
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
