/**
 * WHERE THE ADDRESS FIELD STANDS (TABSHEET-01), read from what is on screen: the
 * address of the tab if it shows, else its name. Not repeated from the styles,
 * because the tab of a strip, a title, the topic window's and the phone's write
 * their words in different sizes, and the text must not move when it becomes a
 * field.
 */
import { fixedFrame } from './fixedFrame';
import { visibleBottom } from './onScreenKeyboard';
import { POPOVER_MARGIN } from './popoverStyles';
import { clearOfNeighbours, fieldSpan, type Span } from './tabAddressField';

/** Kept free at the end of the field for the dots. */
const DOTS_ROOM = 32;

interface Box { left: number; top: number; width: number; height: number }

export interface FieldPlacement {
  /** The tab at rest, and the tab being edited: both in the fixed frame. */
  rest: { left: number; width: number };
  span: { left: number; width: number };
  top: number;
  height: number;
  listMax: number;
  /** On a phone the suggestions take the whole screen's width, under a field that stays where the title was. */
  onPhone: boolean;
  /** From the tab's left edge and from the top of the surface. */
  icon: Box | null;
  name: (Box & { text: string }) | null;
  text: Box;
  font: { family: string; size: number; line: number; spacing: string };
}

const shown = (el: Element | null | undefined): DOMRect | null => {
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 && r.height > 0 ? r : null;
};

/** The row a tab may widen over, without the room kept before it for the column's button. */
function rowOf(tab: HTMLElement): Span & { top: number; height: number } {
  const strip = tab.closest<HTMLElement>('[data-testid="topic-browser-strip"]');
  if (strip) {
    // Over the window's other pages, never over the window's own buttons.
    const bar = strip.parentElement ?? strip;
    const after = shown(bar.querySelector('[data-testid="topic-browser-open-as-tab"]'));
    const t = tab.getBoundingClientRect();
    return {
      left: strip.getBoundingClientRect().left,
      right: (after?.left ?? bar.getBoundingClientRect().right) - 4,
      top: t.top,
      height: t.height,
    };
  }
  const row = tab.closest<HTMLElement>('[data-testid="cell-title-row"], [data-testid="phone-title-row"]')
    ?? tab.closest<HTMLElement>('[data-testid="panel-tab-bar"]')?.parentElement
    ?? tab;
  const r = row.getBoundingClientRect();
  return {
    // The same air on both sides: grown to the left it stops where the first tab does.
    left: r.left + Math.max(row === tab ? 0 : 6, Number.parseFloat(getComputedStyle(row).paddingLeft) || 0),
    right: r.right - (row === tab ? 0 : 6),
    top: r.top,
    height: r.height,
  };
}

/** Everything the rows of the window cover together: what a narrow cell borrows from. */
function areaOf(row: Span): Span {
  let { left, right } = row;
  for (const el of document.querySelectorAll('[data-testid="panel-tab-bar"], [data-testid="cell-title-row"]')) {
    const r = shown(el);
    if (!r) continue;
    left = Math.min(left, r.left);
    right = Math.max(right, r.right);
  }
  return { left, right };
}

/** The other tabs of its strip, as drawn. */
function neighboursOf(tab: HTMLElement): Span[] {
  const strip = tab.closest('[data-testid="topic-browser-strip"], [data-testid="panel-tab-bar"]');
  if (!strip) return [];
  return Array.from(strip.querySelectorAll('[role="tab"], [data-testid="topic-browser-tab"]')).filter((el) => el !== tab && !tab.contains(el) && !el.contains(tab)).flatMap((el) => shown(el) ?? []);
}

export function placeField(tab: HTMLElement): FieldPlacement {
  const tabRect = tab.getBoundingClientRect();
  const frame = fixedFrame();
  const row = rowOf(tab);
  const onPhone = tab.closest('[data-testid="phone-title-row"]') !== null;
  const inWindow = tab.closest('[data-testid="topic-browser-strip"]') !== null;
  const span = onPhone
    ? { left: tabRect.left, width: Math.max(tabRect.width, row.right - tabRect.left) }
    : clearOfNeighbours(fieldSpan(tabRect, row, inWindow ? row : areaOf(row)), neighboursOf(tab), row);
  const top = onPhone ? row.top : tabRect.top;
  const height = onPhone ? row.height : tabRect.height;

  const label = tab.querySelector<HTMLElement>(
    '[data-testid="pane-tab-label"], [data-testid="mobile-pane-title-text"], [data-testid="topic-browser-tab-label"]',
  );
  const address = tab.querySelector<HTMLElement>('[data-testid="pane-tab-address"]');
  // An address with no room falls to a second line that `.tab-words` hides.
  const words = shown(address?.parentElement);
  const written = shown(address);
  const addressShows = !!written && !!words && written.top < words.bottom - 1 && written.left < words.right - 1;
  const at = (addressShows ? written : shown(label))
    ?? new DOMRect(tabRect.left + 8, tabRect.top, tabRect.width, tabRect.height);
  const style = getComputedStyle((addressShows ? address : label) ?? tab);
  const line = Math.min(Number.parseFloat(style.lineHeight) || at.height, height);
  // From the tab's own edge: the text moves only if its tab does.
  const inside = (r: DOMRect, h = r.height): Box => ({
    left: r.left - tabRect.left,
    top: r.top + (r.height - h) / 2 - top,
    width: r.width,
    height: h,
  });
  const text = inside(at, line);
  const nameRect = addressShows ? shown(label) : null;
  const iconRect = shown(tab.querySelector('[data-testid="browser-tab-icon"], [data-tab-icon]'));
  return {
    rest: { left: tabRect.left - frame.left, width: tabRect.width },
    span: { left: span.left - frame.left, width: span.width },
    top: top - frame.top,
    height,
    onPhone,
    listMax: Math.max(120, visibleBottom() - top - height - POPOVER_MARGIN),
    icon: iconRect ? inside(iconRect) : null,
    name: nameRect ? { ...inside(nameRect), text: label?.textContent ?? '' } : null,
    text: { ...text, width: Math.max(40, span.width - text.left - DOTS_ROOM) },
    font: { family: style.fontFamily, size: Number.parseFloat(style.fontSize) || 13, line, spacing: style.letterSpacing },
  };
}
