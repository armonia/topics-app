import { useSyncExternalStore } from 'react';

/**
 * THE ONE MEASURE OF THE ON-SCREEN KEYBOARD, for every device that draws one.
 *
 * It publishes how much of the page the keyboard leaves in view, as CSS
 * variables on <html> (`--visible-top`, `--visible-bottom`, `--visible-h`) and
 * as one boolean for React. Every surface that touches the bottom of the screen
 * reads these; nobody measures `visualViewport` on their own.
 *
 * NOTHING IS REMEMBERED. The full height is read every time from
 * `documentElement.clientHeight`, the only height the keyboard never moves:
 * on an iPhone and an iPad `innerHeight` shrinks with it once Safari has
 * scrolled the page to the field (812 -> 409, measured 27/12). The measure used
 * to keep the full height in a ref, refreshed by a listener that lived only
 * under 768px. An iPhone turned on its side is 874 wide: the ref took 402, the
 * listener went away, and back upright 409 visible points out of «402» read as
 * no keyboard. The field stayed under the keys until the next reload. On a
 * tablet, always wider than 768, the listener was never there.
 */
export interface VisibleArea {
  open: boolean;
  /** Layout points scrolled away above what is seen. */
  top: number;
  /** Layout points covered below what is seen. */
  bottom: number;
  /** What is left between the two. */
  height: number;
}

/**
 * Below this the difference is rounding or a scrollbar. A hardware keyboard
 * covers nothing and reserves nothing; the bar iOS shows with one (68 points on
 * an iPhone, 66 on an iPad) does cover the field, so it counts.
 */
const MIN_COVERED_PX = 40;
/** Under this scale the page is not zoomed: iOS reports 1.0001 after a rotation. */
const ZOOMED = 1.01;
/** A phone on its side: 126 points left, header included. What is not the field gives way (`.yields-to-keyboard`). */
const TIGHT_PX = 240;

export function readVisibleArea(
  layoutHeight: number,
  viewport: { height: number; offsetTop: number; scale: number } | null,
): VisibleArea {
  const closed = { open: false, top: 0, bottom: 0, height: layoutHeight };
  if (!viewport) return closed;
  // Fingers zooming in shrink the visual viewport and its scale makes up for it
  // exactly, so a zoom covers nothing.
  const covered = Math.round(layoutHeight - viewport.height * viewport.scale);
  if (covered < MIN_COVERED_PX) return closed;
  // Zoomed in, `offsetTop` is where the fingers are looking: the app stays put.
  const top = viewport.scale > ZOOMED ? 0 : Math.min(covered, Math.max(0, Math.round(viewport.offsetTop)));
  return { open: true, top, bottom: covered - top, height: layoutHeight - covered };
}

let area: VisibleArea = { open: false, top: 0, bottom: 0, height: 0 };
const listeners = new Set<() => void>();

function publish(next: VisibleArea): void {
  const was = area;
  area = next;
  const root = document.documentElement;
  if (next.open) {
    root.style.setProperty('--visible-top', `${next.top}px`);
    root.style.setProperty('--visible-bottom', `${next.bottom}px`);
    root.style.setProperty('--visible-h', `${next.height}px`);
    root.dataset.keyboard = 'open';
    root.toggleAttribute('data-keyboard-tight', next.height < TIGHT_PX);
  } else if (was.open) {
    for (const name of ['--visible-top', '--visible-bottom', '--visible-h']) root.style.removeProperty(name);
    delete root.dataset.keyboard;
    root.removeAttribute('data-keyboard-tight');
    // Whatever Safari scrolled to show the field goes back at once: the page's
    // smooth scrolling would slide it for a second. Only on closing, never while
    // the keyboard is up, where it fights the scroll that shows the field.
    if (window.scrollY !== 0) window.scrollTo({ top: 0, behavior: 'instant' });
  }
  if (next.open !== was.open || next.height !== was.height) followFocused();
  if (next.open !== was.open) for (const listener of listeners) listener();
}

function measure(): void {
  const next = readVisibleArea(document.documentElement.clientHeight, window.visualViewport);
  if (next.open === area.open && next.top === area.top && next.bottom === area.bottom && next.height === area.height) return;
  publish(next);
}

/** Where the caret's line ends inside a textarea, from the top of its text. A textarea does not say: the same text is laid out in a twin. */
function caretLineEnd(field: HTMLTextAreaElement): number {
  const style = getComputedStyle(field);
  const twin = document.createElement('div');
  for (const name of ['font', 'letter-spacing', 'line-height', 'padding', 'word-break', 'tab-size']) twin.style.setProperty(name, style.getPropertyValue(name));
  twin.style.cssText += `;position:fixed;top:0;left:0;visibility:hidden;box-sizing:border-box;width:${field.clientWidth}px;white-space:pre-wrap;overflow-wrap:break-word`;
  twin.textContent = field.value.slice(0, field.selectionEnd) + '\u200b';
  document.body.appendChild(twin);
  const end = twin.offsetHeight;
  twin.remove();
  return end;
}

/**
 * The focused field, whole and with the caret's line in view, after its surface
 * has become shorter. Only the scrollers around it move, never the page.
 */
function revealFocused(): void {
  const field = document.activeElement;
  if (!area.open || !(field instanceof HTMLElement)) return;
  if (!(field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement || field.isContentEditable)) return;
  if (field instanceof HTMLTextAreaElement && field.scrollHeight > field.clientHeight) {
    field.scrollTop = Math.max(field.scrollTop, caretLineEnd(field) - field.clientHeight);
  }
  for (let box = field.parentElement; box && box !== document.body; box = box.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(box).overflowY)) continue;
    const around = box.getBoundingClientRect();
    const at = field.getBoundingClientRect();
    const under = at.bottom - Math.min(around.bottom, visibleBottom());
    if (under > 0) box.scrollTop += Math.min(under, Math.max(0, at.top - around.top));
  }
}

/** A field changes height a few frames after the room does (its own surface measures itself first): it is followed while it holds the focus. */
let followed: ResizeObserver | null = null;
function followFocused(): void {
  followed?.disconnect();
  followed = null;
  const field = document.activeElement;
  if (!area.open || !(field instanceof HTMLElement) || field === document.body) return;
  followed = new ResizeObserver(revealFocused);
  followed.observe(field);
}

/** Installed once, before the app mounts, so its variables are written before any other listener reads a box. */
export function installOnScreenKeyboard(): void {
  const viewport = window.visualViewport;
  if (!viewport) return;
  viewport.addEventListener('resize', measure);
  viewport.addEventListener('scroll', measure);
  window.addEventListener('resize', measure);
  window.addEventListener('orientationchange', measure);
  // iOS takes the keyboard away with no event when the app goes to the
  // background, and brings it back the same way.
  window.addEventListener('pageshow', measure);
  document.addEventListener('visibilitychange', measure);
  document.addEventListener('focusin', () => { measure(); followFocused(); });
  document.addEventListener('focusout', measure);
  measure();
}

export function onScreenKeyboardUp(): boolean {
  return area.open;
}

/** The last visible line in client coordinates, where `getBoundingClientRect` answers: the keyboard's top edge, or the window's. */
export function visibleBottom(): number {
  const viewport = window.visualViewport;
  if (!area.open || !viewport) return window.innerHeight;
  return Math.min(window.innerHeight, viewport.pageTop - window.scrollY + viewport.height);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** True while the keyboard is on the screen. The sizes are in the CSS variables: following them in React would redraw at every frame. */
export function useOnScreenKeyboard(): boolean {
  return useSyncExternalStore(subscribe, onScreenKeyboardUp, () => false);
}
