/**
 * A LOADER NOBODY CAN SEE IS NOT ON THE CLOCK. The window being awake is not
 * enough: a sidebar row scrolled away, or a tab under another one, kept in the
 * DOM, would ask for a frame 60 times a second to draw for nobody.
 *
 * The real component runs its real effect; only the browser around it is fake.
 * The harness has no DOM, so the canvas is handed to the component's own ref and
 * the size is changed once, which is what makes the effect run again with it.
 *
 * @covers IDLE-01
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mount, type Harness } from '../../test/reactHarness';
import { SparkLoader } from './StreamingIndicator';
import { sharedLoaderClock, type LoaderActivity } from './squareLoader';

const FAKED = ['window', 'getComputedStyle', 'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout'] as const;
const scope = globalThis as unknown as Record<string, unknown>;
const saved = new Map<string, PropertyDescriptor | undefined>();

let report: (visible: boolean) => void;
let observed: unknown[];
let pending: ((ms: number) => void) | null;
/** The clock's sleep between two steps: here it ends at the next frame. */
let sleeping: (() => void) | null;
let harness: Harness | null;

beforeEach(() => {
  observed = [];
  pending = null;
  sleeping = null;
  harness = null;
  const fakes: Record<(typeof FAKED)[number], unknown> = {
    window: { devicePixelRatio: 2, matchMedia: () => ({ matches: false }), addEventListener: () => {}, removeEventListener: () => {} },
    getComputedStyle: () => ({ color: 'red' }),
    IntersectionObserver: class {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) { report = (visible) => cb([{ isIntersecting: visible }]); }
      observe(el: unknown): void { observed.push(el); }
      disconnect(): void { observed = []; }
    },
    requestAnimationFrame: (cb: (ms: number) => void) => { pending = cb; return 1; },
    cancelAnimationFrame: () => { pending = null; },
    setTimeout: (cb: () => void) => { sleeping = cb; return 1; },
    clearTimeout: () => { sleeping = null; },
  };
  for (const name of FAKED) {
    saved.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: fakes[name] });
  }
});

afterEach(() => {
  harness?.unmount();
  for (const [name, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete scope[name];
  }
});

function mountLoader() {
  const draws = { count: 0 };
  const canvas = {
    className: '', width: 0, height: 0,
    getContext: () => ({ clearRect: () => { draws.count++; }, beginPath: () => {}, roundRect: () => {}, fill: () => {}, fillStyle: '', globalAlpha: 1 }),
  };
  let size = 12;
  let activity: LoaderActivity = 'think';
  const Host = () => <SparkLoader size={size} activity={activity} />;
  const h = mount(<Host />);
  harness = h;
  const ref = h.last().hosts.find((n) => n.type === 'canvas')!.props.ref as { current: unknown };
  ref.current = canvas;
  size = 16;
  h.rerender();
  let ms = 1000;
  return {
    canvas, draws,
    ask: (next: LoaderActivity) => { activity = next; h.rerender(); },
    play: (frames: number) => { for (let i = 0; i < frames; i++) { ms += 17; const up = sleeping; sleeping = null; up?.(); const cb = pending; pending = null; cb?.(ms); } },
  };
}

test('off screen the loader leaves the clock, and no frame is asked for', () => {
  const { canvas, draws, play } = mountLoader();
  expect(observed).toEqual([canvas]);
  // Not on the clock before the browser says it is on screen.
  expect(sharedLoaderClock().size()).toBe(0);
  report(true);
  expect(sharedLoaderClock().size()).toBe(1);
  play(10);
  expect(draws.count).toBeGreaterThan(0);

  report(false);
  expect(sharedLoaderClock().size()).toBe(0);
  expect(pending).toBeNull();
  const before = draws.count;
  play(10);
  expect(draws.count).toBe(before);
});

test('back on screen it starts again, on the action of now', () => {
  const { canvas, draws, ask, play } = mountLoader();
  report(true);
  play(80);
  report(false);
  ask('done');
  play(10);
  // The green of `done` sits on the canvas only once the shape is played.
  expect(canvas.className).not.toContain('text-green-500');
  const before = draws.count;
  report(true);
  expect(pending).not.toBeNull();
  play(80);
  expect(draws.count).toBeGreaterThan(before);
  expect(canvas.className).toContain('text-green-500');
});

test('an unmounted loader leaves the clock too', () => {
  mountLoader();
  report(true);
  harness?.unmount();
  expect(sharedLoaderClock().size()).toBe(0);
  expect(observed).toEqual([]);
});
