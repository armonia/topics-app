/**
 * @covers MEMGROW-03
 * A CARD THAT FLEW DOES NOT KEEP ITS BOARD.
 *
 * Between columns a copy of the card flies with a `both` fill. In WebKit a
 * finished animation that still fills stays in the document timeline for good,
 * with the copy and the handlers that close over the REAL card: every card
 * moved by an agent kept its column, and once the board was closed the whole
 * board, alive and detached (heap probe: `kanban-column-body-review>div`, and
 * the `?>div` roots of about eight hundred elements). The DOM here is a fake
 * with the slice `vola` touches.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { resetReducedMotionCache } from '../../lib/reducedMotion';
import { vola } from './useBoardMotion';

const g = globalThis as Record<string, unknown>;
const saved = { document: g.document, window: g.window };

interface FakeFlight { onfinish: (() => void) | null; oncancel: (() => void) | null; cancels: number; cancel(): void; finish(): void }

function flight(): FakeFlight {
  return {
    onfinish: null,
    oncancel: null,
    cancels: 0,
    cancel() { this.cancels += 1; this.oncancel?.(); },
    finish() { this.onfinish?.(); },
  };
}

let currentFlight: FakeFlight;
let ghostRemoved = false;

beforeEach(() => {
  currentFlight = flight();
  ghostRemoved = false;
  resetReducedMotionCache();
  const probe = { setAttribute() {}, style: {}, isConnected: true, getBoundingClientRect: () => ({ left: 0, top: 0, bottom: 800 }) };
  g.document = { createElement: () => probe, body: { appendChild() {} } };
  g.window = { addEventListener() {}, removeEventListener() {} };
});
afterEach(() => {
  g.document = saved.document;
  g.window = saved.window;
  resetReducedMotionCache();
});

function card() {
  const ghost = {
    removeAttribute() {},
    setAttribute() {},
    querySelectorAll: () => [],
    classList: { add() {} },
    style: {} as Record<string, string>,
    animate: () => currentFlight,
    remove() { ghostRemoved = true; },
  };
  return {
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 200, height: 80 }),
    cloneNode: () => ghost,
    classList: { add() {}, remove() {} },
  };
}

describe('vola', () => {
  test('releases the flight once the ghost has landed', () => {
    vola(card() as unknown as HTMLElement, { id: 'c1', kind: 'flight', dx: 40, dy: 12, scale: 1 });
    currentFlight.finish();
    expect(ghostRemoved).toBe(true);
    expect(currentFlight.cancels).toBe(1);
  });
});
