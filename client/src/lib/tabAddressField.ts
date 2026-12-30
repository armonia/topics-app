/**
 * THE ADDRESS WRITTEN ON A TAB, WHILE IT IS EDITED (TABSHEET-01): how wide the
 * tab becomes, and what the text written there means. Pure, so both are tested
 * without a screen; the drawing is `components/Shared/TabAddressField`.
 */
import { displayUrl, prettyUrl, toNavigableUrl } from './browserNavUrl';

/** The width of a tab being edited, where there is room. */
const FIELD_WIDTH = 640;
/** Under this to its right, the tab grows to the left instead. */
const FIELD_MIN = 420;

export interface Span { left: number; right: number }

/**
 * The tab widens OVER its neighbours, to the right, so the text stays where it
 * was. Only when the row has less than `FIELD_MIN` from the tab's left edge
 * does it grow to the left, up to the row's own left edge: the column before
 * the row is never covered. A row narrower than that (a cell of a split) hands
 * over to `area`, everything the rows of the window cover together.
 */
export function fieldSpan(tab: Span, row: Span, area: Span): { left: number; width: number } {
  const bounds = row.right - row.left < FIELD_MIN
    ? { left: Math.min(area.left, row.left), right: Math.max(area.right, row.right) }
    : row;
  const own = tab.right - tab.left;
  const wanted = Math.max(FIELD_WIDTH, own);
  const room = bounds.right - tab.left;
  if (room >= FIELD_MIN) return { left: tab.left, width: Math.max(own, Math.min(wanted, room)) };
  const width = Math.min(wanted, bounds.right - bounds.left);
  return { left: bounds.right - width, width };
}

/** The gap between two tabs of a strip. */
const TAB_GAP = 6;

/**
 * No neighbour is left cut in two: half a name at the end of the field reads as
 * a mistake. The field ends before the tab it would cut, if it keeps its least
 * width, or else covers it whole; and on the left it covers it whole.
 */
export function clearOfNeighbours(span: { left: number; width: number }, neighbours: readonly Span[], row: Span): { left: number; width: number } {
  let { left } = span;
  let right = left + span.width;
  const cutBy = (edge: number) => neighbours.find((n) => n.left < edge - 0.5 && n.right > edge + 0.5);
  const after = cutBy(right);
  if (after) right = after.left - TAB_GAP - left >= FIELD_MIN ? after.left - TAB_GAP : Math.max(right, Math.min(after.right, row.right));
  const before = cutBy(left);
  if (before) left = Math.max(before.left, row.left);
  return { left, width: right - left };
}

/**
 * Where the text goes. The address is written short, so the text left as it was
 * is the page's own address, whole; and when only what follows the host was
 * edited, the host keeps the scheme and the `www.` that were not shown.
 */
export function fieldTarget(text: string, current: string): string {
  const typed = text.trim();
  if (typed === prettyUrl(current)) return current;
  try {
    const { origin, protocol } = new URL(displayUrl(current));
    const host = prettyUrl(origin);
    const rest = typed.slice(host.length);
    if (/^https?:$/.test(protocol) && typed.startsWith(host) && /^([/?#]|$)/.test(rest)) return `${origin}${rest}`;
  } catch { /* no page yet: the text stands alone */ }
  return toNavigableUrl(typed);
}

/**
 * A page already seen, or open, goes before the web search when a word of its name or of its address begins with what
 * is typed: it is the one Enter opens. Anything looser keeps the search first, or Enter would open a stranger's page.
 */
export function seenPagesFirst<Row extends { kind: string; name?: string; url?: string }>(rows: readonly Row[], typed: string): Row[] {
  const text = typed.trim().toLowerCase();
  const begins = (words: string | undefined): boolean => {
    const all = (words ?? '').toLowerCase();
    for (let at = all.indexOf(text); at >= 0; at = all.indexOf(text, at + 1)) if (at === 0 || !/[\p{L}\p{N}]/u.test(all[at - 1]!)) return true;
    return false;
  };
  const known = (row: Row): boolean => row.kind !== 'web' && (begins(row.name) || begins(row.url));
  if (!text || rows[0]?.kind !== 'web' || !rows.some(known)) return [...rows];
  return [...rows.filter(known), ...rows.filter((row) => row.kind === 'web'), ...rows.filter((row) => row.kind !== 'web' && !known(row))];
}
