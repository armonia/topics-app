import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';

/**
 * ONE WAY TO TAKE AN EDGE, for the mouse, the finger and the pen.
 *
 * Every edge that resizes something (the column, a project's panel, a split) is
 * an element carrying `data-edge-grip` and one `pointerdown` handler. The mouse
 * presses that element. A finger cannot aim at a line, and it must not lose the
 * rows and the scroll beside it either, so it goes through `watchFingerGrips`:
 * a touch near an edge is only a candidate, everything under it still gets the
 * tap and the scroll, and the edge takes the finger once it moves ACROSS it.
 */

export type GripAxis = 'x' | 'y';

/** The band a finger can take an edge from: 44, half on each side of the line. */
export const GRIP_REACH_PX = 44;
/** How far a finger goes before its direction says whose gesture it is. */
const DECIDE_PX = 8;
/** From the border of the screen the system has a gesture of its own («back»): there the first movement decides. */
const SCREEN_EDGE_PX = 28;

/** The pointer the last edge was taken with. Kept after the release: whoever ends the drag still asks. */
let holder: number | null = null;

/**
 * Is this event the pointer that holds the edge? A mouse left resting on the page sends movements of its own when
 * the page moves under it, with no button down: a drag that listened to them took it for the finger letting go, and
 * stopped halfway. A second finger is the same.
 */
export function holdsEdge(e: PointerEvent): boolean {
  return e.pointerId === holder;
}

/** The press on an edge. `start` runs here: on a mouse's press, or once a finger has crossed the line. */
export function takeEdge(e: ReactPointerEvent<HTMLElement>, start: (e: ReactPointerEvent<HTMLElement>) => void): void {
  // Refused on a pointer that is already gone: the drag then lives on the window's events alone.
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* not an active pointer */ }
  holder = e.pointerId;
  // Its mark is lit for as long as it is held.
  const edge = e.currentTarget;
  const release = (up: PointerEvent) => {
    if (!holdsEdge(up)) return;
    edge.removeAttribute('data-held');
    window.removeEventListener('pointerup', release);
    window.removeEventListener('pointercancel', release);
  };
  edge.setAttribute('data-held', '');
  window.addEventListener('pointerup', release);
  window.addEventListener('pointercancel', release);
  start(e);
}

/** The props of an edge whose handler comes from outside. One that reads refs writes them out, with `takeEdge`. */
export function edgeGrip(axis: GripAxis, start: ((e: ReactPointerEvent<HTMLElement>) => void) | undefined) {
  if (!start) return {};
  return {
    'data-edge-grip': axis,
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => takeEdge(e, start),
    // Not on `pointerdown`: refusing that one leaves the text selection free to start.
    onMouseDown: (e: ReactMouseEvent) => e.preventDefault(),
  };
}

/** The 44 a finger can use around a line, pushed back inside the screen when the line is on its border. */
export function gripBand(center: number, screen: number): [number, number] {
  const from = Math.min(Math.max(0, center - GRIP_REACH_PX / 2), Math.max(0, screen - GRIP_REACH_PX));
  return [from, from + GRIP_REACH_PX];
}

/** Whose gesture is it: the edge's, somebody else's, or too early to say. */
export function gripVerdict(axis: GripAxis, dx: number, dy: number, slop: number): 'take' | 'leave' | 'wait' {
  const across = Math.abs(axis === 'x' ? dx : dy);
  const along = Math.abs(axis === 'x' ? dy : dx);
  if (Math.max(across, along) < Math.max(1, slop)) return 'wait';
  return across > along ? 'take' : 'leave';
}

function gripAt(x: number, y: number): HTMLElement | null {
  let best: HTMLElement | null = null;
  let distance = Infinity;
  for (const grip of document.querySelectorAll<HTMLElement>('[data-edge-grip]')) {
    const box = grip.getBoundingClientRect();
    const vertical = grip.dataset.edgeGrip === 'x';
    const along = vertical ? y : x;
    if (along < (vertical ? box.top : box.left) || along > (vertical ? box.bottom : box.right)) continue;
    const center = vertical ? (box.left + box.right) / 2 : (box.top + box.bottom) / 2;
    const across = vertical ? x : y;
    const [from, to] = gripBand(center, vertical ? window.innerWidth : window.innerHeight);
    if (across < from || across > to || Math.abs(across - center) >= distance) continue;
    // Under a menu or a dialog the edge is not there to be taken. A 1px line answers on its whole pixel.
    const top = vertical ? document.elementFromPoint(center, y) : document.elementFromPoint(x, center);
    if (!top || (top !== grip && !grip.contains(top))) continue;
    best = grip;
    distance = Math.abs(across - center);
  }
  return best;
}

/** Listens for fingers near an edge, once for the whole app. Returns its own undo. */
export function watchFingerGrips(): () => void {
  let held: { id: number; x: number; y: number; grip: HTMLElement; axis: GripAxis; slop: number; taken: boolean } | null = null;
  let handing = false;

  const down = (e: PointerEvent) => {
    if (e.pointerType === 'mouse' || handing) return;
    if (!e.isPrimary) return;
    const grip = gripAt(e.clientX, e.clientY);
    held = grip && {
      id: e.pointerId, x: e.clientX, y: e.clientY, grip, axis: grip.dataset.edgeGrip as GripAxis,
      slop: e.clientX < SCREEN_EDGE_PX || e.clientX > window.innerWidth - SCREEN_EDGE_PX ? 1 : DECIDE_PX, taken: false,
    };
    // On the line itself the finger waits like everywhere else: the press alone takes nothing.
    if (e.target instanceof Element && e.target.closest('[data-edge-grip]')) e.stopPropagation();
  };

  const decide = (x: number, y: number) => {
    if (!held || held.taken) return;
    const verdict = gripVerdict(held.axis, x - held.x, y - held.y, held.slop);
    if (verdict === 'leave') held = null;
    if (verdict !== 'take' || !held) return;
    held.taken = true;
    handing = true;
    held.grip.dispatchEvent(new PointerEvent('pointerdown', {
      bubbles: true, cancelable: true, pointerId: held.id, pointerType: 'touch', isPrimary: true, button: 0, buttons: 1, clientX: held.x, clientY: held.y,
    }));
    handing = false;
  };

  const move = (e: PointerEvent) => { if (held?.id === e.pointerId) decide(e.clientX, e.clientY); };
  // The scroll belongs to the page until this says otherwise, and only a listener that is not passive can say it.
  const touch = (e: TouchEvent) => {
    if (held && !held.taken && e.touches.length === 1) decide(e.touches[0].clientX, e.touches[0].clientY);
    if (held?.taken && e.cancelable) e.preventDefault();
  };
  const up = (e: PointerEvent) => { if (held?.id === e.pointerId) held = null; };

  window.addEventListener('pointerdown', down, true);
  window.addEventListener('pointermove', move, true);
  window.addEventListener('touchmove', touch, { capture: true, passive: false });
  window.addEventListener('pointerup', up);
  window.addEventListener('pointercancel', up);
  return () => {
    window.removeEventListener('pointerdown', down, true);
    window.removeEventListener('pointermove', move, true);
    window.removeEventListener('touchmove', touch, true);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', up);
  };
}
