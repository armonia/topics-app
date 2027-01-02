/**
 * What the pointer is resting on, read from the DOM only when it rests: is the
 * text cut, does the hint add anything, which line should scroll.
 * Used by `components/Shared/TooltipDelegate.tsx`, the one place that draws
 * hints for the whole app.
 */

/** The single-line classes that end in «…». `getComputedStyle` has the last word. */
const LINE = '.truncate, .truncate-tight, .text-ellipsis, .path-elide-left';
const CLAMP = '[class*="line-clamp-"]';

/** A thing you point at as a whole: resting anywhere on it reads its text. */
export const ROW =
  'button, a, label, li, tr, [role="button"], [role="treeitem"], [role="tab"], [role="option"], [role="row"], ' +
  '[role^="menuitem"], [data-tab-state], [draggable="true"]';

/**
 * A row with a name of its own (a sidebar row, a tab, a tile): everything in it
 * speaks for that name, the chips and the commands at its end included.
 */
export const NAMED_ROW = '.row-card';

/** Inside a tall card only the line near the pointer answers, not a title 200px away. */
const REACH_PX = 24;

/** A text box taller than its own box by less than this is a line-height remainder, not a cut. */
const DESCENDER_PX = 6;

/** Past this, a clamped text with no hint of its own is a document, not a label. */
const MAX_BORROWED_CHARS = 400;

export function isCut(el: Element): boolean {
  const wide = el.scrollWidth > el.clientWidth;
  const tall = el.scrollHeight > el.clientHeight + DESCENDER_PX;
  if (!wide && !tall) return false;
  const style = getComputedStyle(el);
  return (wide && style.overflowX !== 'visible') || (tall && style.overflowY !== 'visible');
}

const normal = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/** Whether any part of the way up to `root` hides this text: cut, transparent, screen-reader only. */
function hiddenWithin(from: Element, root: Element, readable: Element | null): boolean {
  for (let el: Element | null = from; el; el = el.parentElement) {
    if (el !== readable && isCut(el)) return true;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return true;
    if (el === root) return false;
  }
  return false;
}

/** The text a person can read in `root`. `readable` is a cut line that has just been scrolled to its end. */
export function visibleText(root: Element, readable: Element | null = null): string {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let out = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !node.nodeValue?.trim() || hiddenWithin(parent, root, readable)) continue;
    out += ` ${node.nodeValue}`;
  }
  return normal(out);
}

/** A hint whose words are all on screen already repeats them, and only gets in the way. */
export function addsNothing(hint: string, el: Element, readable: Element | null = null): boolean {
  const words = normal(hint);
  // Text split over several nodes («{n} file») joins with spaces that are not on screen.
  const compact = (s: string) => s.replace(/ /g, '');
  return compact(visibleText(el, readable)).includes(compact(words));
}

/** The cut line that answers for the pointer: the one under it, else the nearest in its row. */
export function cutLineAt(target: Element, y: number): HTMLElement | null {
  const direct = target.closest<HTMLElement>(`${LINE}, ${CLAMP}`);
  if (direct && isCut(direct)) return direct;
  const row = target.closest(NAMED_ROW) ?? target.closest(ROW);
  if (!row) return null;
  for (const line of row.querySelectorAll<HTMLElement>(LINE)) {
    if (inSideControl(line, row)) continue;
    const box = line.getBoundingClientRect();
    if (y < box.top - REACH_PX || y > box.bottom + REACH_PX) continue;
    if (isCut(line)) return line;
  }
  return null;
}

/**
 * The lines that slide with this one: a name and what is written under it are
 * one text to the eye, and one of the two moving alone read as a fault.
 * Measured from the line and not from the pointer, so any point of the row
 * starts the same set.
 */
export function linesWith(line: HTMLElement): HTMLElement[] {
  const row = line.closest(NAMED_ROW) ?? line.closest(ROW);
  if (!row) return [line];
  const middle = (el: Element) => { const b = el.getBoundingClientRect(); return (b.top + b.bottom) / 2; };
  const at = middle(line);
  return [...row.querySelectorAll<HTMLElement>(LINE)].filter((other) => other === line
    || (!inSideControl(other, row) && Math.abs(middle(other) - at) <= REACH_PX && isCut(other) && canScroll(other)));
}

/** Whether the line belongs to a chip or button at the side of the row, not to the button that fills it. */
function inSideControl(line: Element, row: Element): boolean {
  if (line.matches('[data-row-name]')) return false;
  const control = line.closest(ROW);
  return !!control && control !== row && control.clientWidth < row.clientWidth / 2;
}

/**
 * Only a plain line of text can scroll: a clamped paragraph has nowhere to go
 * sideways, and an icon or a chip inside the line would travel with the words.
 */
export function canScroll(line: Element): boolean {
  if (line.scrollWidth <= line.clientWidth || line.querySelector('svg, img, button, input, canvas')) return false;
  const style = getComputedStyle(line);
  return style.overflowX === 'hidden' && style.whiteSpace.startsWith('nowrap');
}

/** The hint of a text that is cut and has none written: its own words. */
export function borrowedHint(line: Element | null, target: Element): string {
  if (!line || (line.matches(CLAMP) && !line.contains(target))) return '';
  // The left-to-right mark of `.path-elide-left` is not a word.
  const text = (line.textContent ?? '').replace(/\u200e/g, '').trim();
  return text.length <= MAX_BORROWED_CHARS ? text : '';
}

/**
 * A disabled form control dispatches no mouse events: the `mouseover` arrives
 * with its CONTAINER as target, and walking up from there misses the button the
 * pointer is on. Those are the hints that matter most, they say why the button
 * is off. The hit test makes the engine bring style and layout up to date, and
 * with something always moving on screen every element the pointer crossed paid
 * for that: it runs only when the target is the parent of such a control. One further
 * down answers for its own parent, and counting it kept every large box in.
 */
export function disabledTitleUnder(e: Pick<MouseEvent, 'target' | 'clientX' | 'clientY'>): Element | null {
  const target = e.target as Element;
  if (!target.querySelector(':scope > :disabled[title]')) return null;
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  if (!hit || hit === target) return null;
  const el = hit.closest('[title]');
  return el?.matches(':disabled') ? el : null;
}
