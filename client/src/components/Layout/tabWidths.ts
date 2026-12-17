/**
 * The widths of the tabs in a pane's tab bar, apart from the bar so a test can
 * read them without mounting it.
 */
import type { CSSProperties } from 'react';

/** The width of a tab, in px. Fixed on purpose: tabs that resize with their
 *  own content make the tab under the pointer move while you are aiming at it. */
export const TAB_W = 150;
/** ...and the width of a BROWSER tab at rest, which carries a page title plus
 *  a favicon and a menu. See the note at the call site for why it is wider. */
export const TAB_W_BROWSER = 200;
/** ...and the width of the ACTIVE browser tab, the one that is showing the
 *  address. The extra 100px are the address bar this pane no longer draws. */
export const TAB_W_BROWSER_ACTIVE = 300;
/** A project's board tab: the label plus its three per-column numbers (LAYOUT-USAB-10). */
export const TAB_W_KANBAN = 200;
/** A project tab: the label plus its git, processes, files and budget indicators (LAYOUT-USAB-04). */
export const TAB_W_PROJECT = 260;
/** The tab in front drawn as the window's title: as wide as its name (a
 *  browser keeps its 300, for the address), never wider than the row (25/11, the owner: "the tab in the top bar should be bigger,
 *  now it is tiny"). */
export function titleTabStyle(type: string): CSSProperties {
  // LAYOUT-USAB-02: a title tab is as wide as its name (one line), capped at
  // the row, so a free bar never wraps the name onto a second line. Shrinking
  // truncates at the end and the tooltip keeps the whole title.
  if (type !== 'browser') return { width: 'max-content', minWidth: 0, maxWidth: '100%', flexShrink: 1 };
  // `width` and not `minWidth`: the width is the bar's content, so the bar
  // asks the row for it, and in a cell narrower than that the bar (min-w-0)
  // gets less, the 100% cap becomes definite and the tab shrinks and
  // truncates like a strip's tab. A floor would keep it wide inside a strip
  // that scrolls, with its close and its menu scrolled out of reach.
  return { width: TAB_W_BROWSER_ACTIVE, minWidth: 0, maxWidth: '100%', flexShrink: 1 };
}
