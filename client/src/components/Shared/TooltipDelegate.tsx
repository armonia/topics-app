/**
 * THE HINTS OF THE WHOLE APP, drawn in one place.
 *
 * Every `title=` in the client comes through here, so the rules live here and
 * not in the hundreds of places that write one:
 *  - a hint shows only when it says something that is not already on screen;
 *  - a line that is cut slides to its end instead, and the hint waits for it:
 *    two things never move at once;
 *  - the first hint waits, the neighbours of a hint on screen do not;
 *  - it stands right beside its element, never on it, on the side that hides
 *    the least (`lib/tipPlacement.ts`), and never takes the mouse;
 *  - a press, a key, a scroll, a drag or a menu sends it away until the pointer
 *    leaves.
 *
 * THE NATIVE TOOLTIP. While the pointer is on an element its `title` moves to
 * `data-tip`, so the system has nothing to show, and it goes back on the way
 * out: many screen readers read it. React writes the prop again at any render
 * (the status bar does it at every frame), so an observer keeps it off. That
 * observer must not set React state: the render it causes writes `title` again
 * and the two chase each other.
 *
 * NOT TOUCHED. `<iframe>` content and `<option>` have no box to anchor to: a
 * native tooltip there is better than none.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Z_NOTICE } from '../../lib/popoverStyles';
import { createPortal } from 'react-dom';
import { SAY_HINT } from '../../lib/sayHint';
import { useExitGhost } from '../../lib/exitGhost';
import { toFixed } from '../../lib/fixedFrame';
import { addsNothing, borrowedHint, canScroll, cutLineAt, linesWith, NAMED_ROW, ROW } from '../../lib/hoverText';
import { lastPointerWasTouch, watchPointerType } from '../../lib/lastPointer';
import { prefersReducedMotion } from '../../lib/reducedMotion';
import { startTextScrolls } from '../../lib/textScroll';
import { coverCost, lineBox, placeTip, type Spot } from '../../lib/tipPlacement';

/** A pointer resting this long on a cut line starts it. */
const SCROLL_AFTER_MS = 500;
/** The first hint: later than any crossing of a toolbar. */
const OPEN_AFTER_MS = 600;
/** For this long after a hint closes, the next one is immediate, like in the native bars. */
const WARM_MS = 400;
/** A pointer that slips off for a moment keeps the hint. */
const CLOSE_AFTER_MS = 120;
/** A hand that trembles is a hand at rest. */
const REST_PX = 4;

const NAVIGATION_KEYS = new Set(['Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End']);

/** Where the native tooltip stays the only sensible choice. */
function outOfReach(el: Element): boolean {
  const tag = el.tagName;
  return tag === 'IFRAME' || tag === 'OPTION' || tag === 'OPTGROUP';
}

/**
 * A disabled form control dispatches no mouse events: the `mouseover` arrives
 * with its CONTAINER as target, and walking up from there misses the button the
 * pointer is on. Those are the hints that matter most, they say why the button
 * is off. The hit test runs only when no title was found on the way up.
 */
function disabledTitleUnder(e: MouseEvent): Element | null {
  const hit = document.elementFromPoint(e.clientX, e.clientY);
  if (!hit || hit === e.target) return null;
  const el = hit.closest('[title]');
  return el && !outOfReach(el) && el.matches(':disabled') ? el : null;
}

/** An element whose own menu is open: a hint would sit on the menu. */
const menuIsOpen = (el: Element) => el.matches('[aria-haspopup][aria-expanded="true"]');

/** The one thing the pointer, or the keyboard focus, is resting on. */
interface Rest {
  titled: Element | null;
  /** The row around the target, or the target itself: leaving it ends the rest. */
  region: Element;
  target: Element;
  x: number;
  y: number;
  /** Reached with the keyboard: the mouse, wherever it lies, has no say. */
  focused: boolean;
  /** Sent away by a gesture: nothing shows until the pointer leaves. */
  muted: boolean;
}

interface Shown { text: string; anchor: Element; x: number; y: number; /** The answer to a key, not a rest: read aloud. */ said?: boolean }

/** Takes `title` off for as long as the pointer is there. Returns how to give it back. */
function holdTitle(el: Element, onMenu: () => void): () => void {
  let text = el.getAttribute('title') ?? '';
  // Without `title` an icon button has no name left for a screen reader.
  const named = el.matches('[aria-label], [aria-labelledby]') || !!el.querySelector('[alt], [aria-label]') || !!el.textContent?.trim();
  const spare = named ? 'aria-description' : 'aria-label';
  const lends = !el.hasAttribute(spare) && !el.hasAttribute('aria-describedby');
  const take = () => {
    text = el.getAttribute('title') || text;
    el.setAttribute('data-tip', text);
    if (lends) el.setAttribute(spare, text);
    el.removeAttribute('title');
  };
  take();
  const observer = new MutationObserver(() => {
    if (el.getAttribute('title')) take();
    if (menuIsOpen(el)) onMenu();
  });
  observer.observe(el, { attributes: true, attributeFilter: ['title', 'aria-expanded'] });
  return () => {
    observer.disconnect();
    if (!el.getAttribute('title')) el.setAttribute('title', text);
    el.removeAttribute('data-tip');
    if (lends) el.removeAttribute(spare);
  };
}

export function TooltipDelegate() {
  const [shown, setShown] = useState<Shown | null>(null);
  const [pos, setPos] = useState<Spot | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  // It settles in on the shared `popover-enter` and fades out as an inert copy
  // (lib/exitGhost), like every floating surface, instead of popping.
  useExitGhost(tipRef, shown !== null);

  useEffect(() => {
    let rest: Rest | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let giveBack: (() => void) | null = null;
    let scrollBack: (() => void) | null = null;
    let visible = false;
    let warmUntil = 0;
    let keyboard = false;
    /** Where the last press was, until the pointer rests elsewhere. */
    let pressed: { x: number; y: number } | null = null;

    /** The lines on their way to the end, or there. */
    let sliding: HTMLElement[] = [];
    /** All of them are there. */
    let arrived = false;
    /** Where the region was when something started to show on it. */
    let stood = { left: 0, top: 0 };

    const hint = (el: Element | null) => el?.getAttribute('data-tip') ?? el?.getAttribute('title') ?? '';

    const hide = () => {
      clearTimeout(timer);
      scrollBack?.();
      scrollBack = null;
      sliding = [];
      arrived = false;
      if (visible) setShown(null);
      visible = false;
    };

    const returnTitle = () => { giveBack?.(); giveBack = null; };

    const release = () => {
      if (visible) warmUntil = performance.now() + WARM_MS;
      hide();
      returnTitle();
      document.removeEventListener('pointermove', onMove, true);
      rest = null;
    };

    const dismiss = () => {
      if (!rest) return;
      hide();
      returnTitle();
      warmUntil = 0;
      rest.muted = true;
      // Back on the element, the title would wake the native tooltip at the
      // next movement: `onMove` takes it off again.
      document.addEventListener('pointermove', onMove, true);
    };

    const take = () => {
      if (rest?.titled?.hasAttribute('title') && !giveBack) giveBack = holdTitle(rest.titled, dismiss);
    };

    const show = (at: Rest, line: HTMLElement | null, read: boolean) => {
      document.removeEventListener('pointermove', onMove, true);
      const written = hint(at.titled).trim();
      const useful = !!written && !!at.titled && !menuIsOpen(at.titled) && !addsNothing(written, at.titled, read ? line : null);
      const text = useful ? written : read ? '' : borrowedHint(line, at.target);
      const anchor = useful ? at.titled : line;
      if (!text || !anchor || !anchor.isConnected) return;
      visible = true;
      stood = at.region.getBoundingClientRect();
      setPos(null);
      setShown({ text, anchor, x: at.x, y: at.y });
    };

    /**
     * The cut line that answers here, unless the pointer is on a smaller thing with a hint of its own. In a named
     * row the text slides from any point, chips and commands included, and their hint waits for its end.
     */
    const lineFor = (at: Pick<Rest, 'titled' | 'target' | 'y'>) => {
      const line = cutLineAt(at.target, at.y);
      if (!line || !at.titled || at.titled.contains(line) || line.contains(at.titled)) return line;
      return at.titled.closest(NAMED_ROW)?.contains(line) ? line : null;
    };

    const arm = (at: Rest) => {
      clearTimeout(timer);
      const warm = performance.now() < warmUntil;
      const slides = (line: HTMLElement | null): line is HTMLElement => !!line && !prefersReducedMotion() && canScroll(line);
      if (warm) {
        const line = lineFor(at);
        if (!slides(line)) { show(at, line, false); return; }
      }
      document.addEventListener('pointermove', onMove, true);
      timer = setTimeout(() => {
        const line = lineFor(at);
        if (slides(line)) {
          document.removeEventListener('pointermove', onMove, true);
          sliding = linesWith(line);
          stood = at.region.getBoundingClientRect();
          scrollBack = startTextScrolls(sliding, () => {
            arrived = true;
            if (rest === at && !at.muted) show(at, line, true);
          });
        } else {
          timer = setTimeout(() => show(at, line, false), OPEN_AFTER_MS - SCROLL_AFTER_MS);
        }
      }, SCROLL_AFTER_MS);
    };

    /** Listening only while a hint is due (to wait for the hand to stop) or sent away. */
    function onMove(e: PointerEvent) {
      if (!rest || rest.focused) return;
      if (rest.muted) { if (rest.region.contains(e.target as Node)) take(); return; }
      if (Math.hypot(e.clientX - rest.x, e.clientY - rest.y) < REST_PX) return;
      rest.x = e.clientX;
      rest.y = e.clientY;
      arm(rest);
    }

    const settleOn = (next: Rest) => {
      release();
      rest = next;
    };

    watchPointerType();
    const onOver = (e: MouseEvent) => {
      const t = e.target;
      // A finger has no hover: this `mouseover` is what a tap leaves behind,
      // and on iOS it sticks (measured on the phone search sheet, 14/11).
      if (!(t instanceof Element) || lastPointerWasTouch()) return;
      // The DS writes `data-tip` itself, on controls that show only an icon.
      let titled = t.closest('[title], [data-tip]') ?? disabledTitleUnder(e);
      if (titled && outOfReach(titled)) titled = null;
      const row = t.closest(NAMED_ROW) ?? t.closest(ROW);
      const region = titled?.contains(row) ? titled : row ?? titled ?? t;
      const next: Rest = { titled, region, target: t, x: e.clientX, y: e.clientY, focused: false, muted: false };
      const same = rest && !rest.focused && rest.region === region ? rest : null;
      if (same?.muted) {
        if (same.titled !== titled) settleOn({ ...next, muted: true });
        take();
        return;
      }
      const line = same && sliding.length > 0 ? lineFor(next) : null;
      if (same && line && sliding.includes(line)) {
        // From the letters to the rest of their row: the same lines go on.
        clearTimeout(timer);
        if (same.titled === titled) return;
        returnTitle();
        Object.assign(same, next);
        take();
        // The text has been read: what the pointer is on now has its say.
        if (arrived) {
          if (visible) setShown(null);
          visible = false;
          timer = setTimeout(() => show(same, line, true), OPEN_AFTER_MS);
        }
        return;
      }
      if (same && same.titled === titled) {
        // Back within the grace period, or on another child of the same row.
        if (visible) { clearTimeout(timer); return; }
        // A node redrawn under a still pointer enters again: the wait goes on.
        const moved = Math.hypot(next.x - same.x, next.y - same.y) >= REST_PX;
        same.target = t;
        if (moved) { Object.assign(same, next); arm(same); }
        return;
      }
      // What a press opened, come under a pointer that has not moved: nobody went to it, so it says nothing until one does.
      if (pressed && Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) < REST_PX) {
        settleOn({ ...next, muted: true });
        take();
        return;
      }
      pressed = null;
      settleOn(next);
      take();
      // With a button held down the pointer is dragging something.
      if (e.buttons === 0) arm(next);
    };

    const onOut = (e: MouseEvent) => {
      const t = e.target;
      if (!rest || rest.focused || !(t instanceof Element)) return;
      if (e.relatedTarget instanceof Node && rest.region.contains(e.relatedTarget)) return;
      // The second half is the disabled control: leaving it is only ever
      // reported by an ancestor being left.
      if (!rest.region.contains(t) && !t.contains(rest.region)) return;
      clearTimeout(timer);
      if (!visible && !scrollBack) release();
      else timer = setTimeout(release, CLOSE_AFTER_MS);
    };

    const onKey = (e: KeyboardEvent) => {
      // Held down: the first press has done it, and what it said stays.
      if (e.repeat) return;
      keyboard = NAVIGATION_KEYS.has(e.key);
      dismiss();
    };
    const onPress = (e: PointerEvent) => { keyboard = false; pressed = { x: e.clientX, y: e.clientY }; dismiss(); };

    /** Said at once, by whoever got a key it does not take (`lib/sayHint.ts`); the next key or press sends it away. */
    const onSay = (e: CustomEvent<{ anchor: Element; text: string }>) => {
      const { anchor, text } = e.detail;
      const box = anchor.getBoundingClientRect();
      const at = { x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 };
      settleOn({ titled: null, region: anchor, target: anchor, ...at, focused: true, muted: false });
      visible = true;
      stood = box;
      setPos(null);
      setShown({ text, anchor, ...at, said: true });
    };

    // The keyboard path leaves `title` alone: no native tooltip comes with the
    // focus, and this is the moment the screen reader reads it.
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target;
      if (!keyboard || !(el instanceof HTMLElement) || !el.matches(':focus-visible')) return;
      if (el.matches('input, textarea, [contenteditable="true"]')) return;
      const box = el.getBoundingClientRect();
      const next: Rest = {
        titled: el.matches('[title], [data-tip]') ? el : null,
        region: el,
        target: el,
        x: (box.left + box.right) / 2,
        y: (box.top + box.bottom) / 2,
        focused: true,
        muted: false,
      };
      settleOn(next);
      arm(next);
    };
    const onFocusOut = (e: FocusEvent) => { if (rest && rest.region === e.target) release(); };

    // Only a scroll that carries the element away: not a chat streaming next to
    // it, nor a list that opens and scrolls by nothing. Before anything shows it
    // only starts the wait again: a Tab scrolls its control into view.
    const onScroll = (e: Event) => {
      if (!rest || rest.muted || !(e.target instanceof Node) || !e.target.contains(rest.region)) return;
      if (!visible && sliding.length === 0) { arm(rest); return; }
      const now = rest.region.getBoundingClientRect();
      if (Math.hypot(now.left - stood.left, now.top - stood.top) >= 1) dismiss();
    };

    // Captured on the window, the blur of every element comes by too.
    const onWindowBlur = (e: Event) => { if (e.target === window) dismiss(); };

    const listeners: [EventTarget, string, (e: never) => void][] = [
      [document, 'mouseover', onOver],
      [document, 'mouseout', onOut],
      [document, 'pointerdown', onPress],
      [document, 'contextmenu', dismiss],
      [document, 'dragstart', dismiss],
      [document, SAY_HINT, onSay],
      [document, 'focusin', onFocusIn],
      [document, 'focusout', onFocusOut],
      [window, 'keydown', onKey],
      [window, 'scroll', onScroll],
      [window, 'blur', onWindowBlur],
    ];
    for (const [on, type, fn] of listeners) on.addEventListener(type, fn as EventListener, { capture: true, passive: true });
    return () => {
      release();
      for (const [on, type, fn] of listeners) on.removeEventListener(type, fn as EventListener, true);
    };
  }, []);

  // Placed once the hint has a real size, before the first paint.
  useLayoutEffect(() => {
    const tip = tipRef.current;
    if (!shown || !tip) return;
    const { width, height } = tip.getBoundingClientRect();
    setPos(toFixed(placeTip({
      anchor: shown.anchor.getBoundingClientRect(),
      line: lineBox(shown.anchor),
      tip: { width, height },
      pointer: { x: shown.x, y: shown.y },
      view: { width: window.innerWidth, height: window.innerHeight },
      cost: coverCost(shown.anchor),
    })));
  }, [shown]);

  if (!shown) return null;

  return createPortal(
    <div
      ref={tipRef}
      role="tooltip"
      data-testid="app-tooltip"
      // `bg-elevated` and not `bg-app-panel`: that token is dark in the light
      // theme too, and under `text-app-text` it reads as an empty black box.
      className="pointer-events-none fixed max-w-70 rounded-lg border border-app-border bg-elevated px-2.5 py-1.5 text-mini leading-snug text-app-text shadow-lg popover-enter"
      style={{
        zIndex: Z_NOTICE,
        top: pos?.top ?? -9999,
        left: pos?.left ?? -9999,
        visibility: pos ? 'visible' : 'hidden',
      }}
    >
      {/* The clamp has a box of its own: on the padded one a ninth line shows in the padding. */}
      <div role={shown.said ? 'status' : undefined} className="line-clamp-8 whitespace-pre-line [overflow-wrap:anywhere]">{shown.text}</div>
    </div>,
    document.body,
  );
}
