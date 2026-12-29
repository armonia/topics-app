/**
 * A looping animation off screen is paused; a one-shot is left alone.
 * @covers MOTION-05
 */
import { describe, expect, it } from 'bun:test';
import { pauseOffScreenAnimations, type OffScreenEnv } from './pauseOffScreen';

class FakeElement {
  isConnected = true;
  attrs = new Set<string>();
  constructor(readonly iterations: string) {}
  setAttribute(name: string) { this.attrs.add(name); }
  removeAttribute(name: string) { this.attrs.delete(name); }
}

function setup(running: FakeElement[] = []) {
  const observed = new Set<unknown>();
  let notify: IntersectionObserverCallback = () => {};
  const listeners = new Map<string, (event: unknown) => void>();
  const env: OffScreenEnv = {
    observer: (callback) => {
      notify = callback;
      return { observe: (el) => { observed.add(el); }, unobserve: (el) => { observed.delete(el); }, disconnect: () => observed.clear() };
    },
    iterations: (el) => (el as unknown as FakeElement).iterations,
  };
  const doc = {
    addEventListener: (type: string, fn: (event: unknown) => void) => { listeners.set(type, fn); },
    removeEventListener: (type: string) => { listeners.delete(type); },
    getAnimations: () => running.map((target) => ({ effect: { target, pseudoElement: null } })),
  };
  const stop = pauseOffScreenAnimations(doc as unknown as Document, env);
  return {
    stop,
    observed,
    start: (target: FakeElement) => listeners.get('animationstart')?.({ target, pseudoElement: '' }),
    see: (target: FakeElement, isIntersecting: boolean) =>
      notify([{ target, isIntersecting } as unknown as IntersectionObserverEntry], {} as IntersectionObserver),
  };
}

describe('pauseOffScreenAnimations', () => {
  it('marks a looping element while it is off screen and clears it when it is back', () => {
    const watcher = setup();
    const el = new FakeElement('infinite');
    watcher.start(el);
    watcher.see(el, false);
    expect(el.attrs.has('data-off-screen')).toBe(true);
    watcher.see(el, true);
    expect(el.attrs.has('data-off-screen')).toBe(false);
  });

  it('does not watch a one-shot animation', () => {
    const watcher = setup();
    watcher.start(new FakeElement('1'));
    expect(watcher.observed.size).toBe(0);
  });

  it('picks up the loops already running, drops a removed element and cleans up on stop', () => {
    const early = new FakeElement('1, infinite');
    const gone = new FakeElement('infinite');
    const watcher = setup([early, gone]);
    expect(watcher.observed.size).toBe(2);
    gone.isConnected = false;
    watcher.see(gone, false);
    expect(watcher.observed.has(gone)).toBe(false);
    expect(gone.attrs.size).toBe(0);
    watcher.see(early, false);
    watcher.stop();
    expect(early.attrs.size).toBe(0);
  });

  // No entry ever comes for an element removed while it was already off screen:
  // its intersection does not change.
  it('lets go of elements removed while off screen, at the next round of the observer', () => {
    const watcher = setup();
    const rows = Array.from({ length: 100 }, () => new FakeElement('infinite'));
    for (const row of rows) {
      watcher.start(row);
      watcher.see(row, false);
    }
    for (const row of rows) row.isConnected = false;
    const next = new FakeElement('infinite');
    watcher.start(next);
    watcher.see(next, true);
    expect([...watcher.observed]).toEqual([next]);
    expect(rows.filter((row) => row.attrs.size > 0)).toEqual([]);
  });
});
