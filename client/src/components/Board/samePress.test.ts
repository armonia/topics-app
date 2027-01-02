/**
 * A press on the board acts on what it came down on. The mouse that a moved column leaves beside its button is drawn by
 * `tests/e2e/board-decide-on-card.spec.ts`; here also the finger, whose click goes to what is under it when it lifts.
 *
 * @covers KANBAN-REVIEW-DECIDE-01
 */
import { describe, expect, test } from 'bun:test';
import { samePress } from './samePress';

/** An element whose nearest command is `own`, or itself. */
const on = (own?: unknown) => {
  const element = { closest: () => own ?? element };
  return element as unknown as EventTarget;
};

function click(press: ReturnType<typeof samePress>, target: EventTarget, detail = 1): boolean {
  let passed = true;
  press.onClickCapture({ target, detail, preventDefault: () => {}, stopPropagation: () => { passed = false; } });
  return passed;
}

describe('a press on the board', () => {
  const card = on();
  const [approve, other] = [on(), on()];

  test('acts on the command it came down on, whichever part of it is touched', () => {
    const press = samePress();
    press.onPointerDownCapture({ target: on(approve) });
    expect(click(press, on(approve))).toBe(true);
  });

  test('on a command, then released on the card: the card does not open', () => {
    const press = samePress();
    press.onPointerDownCapture({ target: approve });
    expect(click(press, card)).toBe(false);
  });

  test('on a command, then a click that lands on the one of another card: nothing is answered there', () => {
    const press = samePress();
    press.onPointerDownCapture({ target: approve });
    expect(click(press, other)).toBe(false);
  });

  test('on the card, then a click that lands on a command: nothing is answered', () => {
    const press = samePress();
    press.onPointerDownCapture({ target: card });
    expect(click(press, approve)).toBe(false);
  });

  test('on a switch, then released on its own label: it still switches', () => {
    const press = samePress();
    const [toggle, stranger] = [on(), on()];
    const label = { tagName: 'LABEL', contains: (inner: unknown) => inner === toggle };
    press.onPointerDownCapture({ target: toggle });
    expect(click(press, on(label))).toBe(true);
    press.onPointerDownCapture({ target: stranger });
    expect(click(press, on(label))).toBe(false);
  });

  test('a key pressed while the finger is down does not make it forget what it came down on', () => {
    const press = samePress();
    press.onPointerDownCapture({ target: approve });
    expect(click(press, other, 0)).toBe(true);
    expect(click(press, other)).toBe(false);
  });

  test('a key, a second click of a label and a click after a scroll are left alone', () => {
    const press = samePress();
    press.onPointerDownCapture({ target: card });
    expect(click(press, approve, 0)).toBe(true);
    const label = on();
    press.onPointerDownCapture({ target: label });
    expect([click(press, label), click(press, on())]).toEqual([true, true]);
    press.onPointerDownCapture({ target: card });
    press.onPointerCancelCapture();
    expect(click(press, approve)).toBe(true);
  });
});
