import { useState, type MouseEvent, type PointerEvent } from 'react';

/** What a press on the board can act on: a command, or the card itself, which opens. */
const ACTS = 'button, a[href], input, textarea, select, summary, label, [role="button"], [role="menuitem"], [role="option"], [role="radio"], [role="switch"], [data-task-card]';

const actsOn = (target: EventTarget | null): Element | null => (target as Element | null)?.closest?.(ACTS) ?? null;

/**
 * A press acts on what it came down on, or on nothing.
 *
 * Cards come and go under the pointer. A mouse released beside the button it pressed clicks their nearest common
 * parent, the card, and the card's page opened instead of the answer. A finger is worse: its click goes to whatever is
 * under it when it lifts, which can be the answer of another card.
 */
export function samePress() {
  let down: Element | null | undefined;
  return {
    onPointerDownCapture: (event: Pick<PointerEvent, 'target'>) => { down = actsOn(event.target); },
    // A finger that scrolls: no click follows.
    onPointerCancelCapture: () => { down = undefined; },
    onClickCapture: (event: Pick<MouseEvent, 'target' | 'detail' | 'preventDefault' | 'stopPropagation'>) => {
      // `detail` 0: a key or the code clicked. A press still held meanwhile keeps what it came down on.
      if (event.detail === 0) return;
      const pressed = down;
      // One click per press: the second one of a label has nothing to match.
      down = undefined;
      const released = actsOn(event.target);
      if (pressed === undefined || released === pressed) return;
      // Pressed on a switch and released on its own label: the browser takes it for the switch.
      if (released?.tagName === 'LABEL' && released.contains(pressed)) return;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}

export const useSamePress = (): ReturnType<typeof samePress> => useState(samePress)[0];
