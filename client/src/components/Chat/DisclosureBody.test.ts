/**
 * @covers MEMGROW-03
 * A CLOSED FOLD LETS ITS ANIMATION GO.
 *
 * The close animation fills `both`, and WebKit keeps a finished animation that
 * still fills in the document timeline for good, with its target and the
 * closures of its listeners: every body closed by hand stayed in memory,
 * detached, with its whole subtree (heap probe, three hours of use). Mounted
 * through `test/reactHarness`; the track is a fake carrying the slice of the
 * Web Animations API the body uses.
 *
 * Out of reach here: the harness also runs the effects of a render that set
 * state while rendering, which React throws away, so it cannot tell a cancel
 * that lands too early from one that lands on time. These tests prove the
 * animation is released, not when.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement, useState } from 'react';
import { mount, type Harness } from '../../test/reactHarness';
import { DisclosureBody } from './DisclosureBody';

class FakeAnimation {
  playState = 'running';
  private readonly listeners: Array<() => void> = [];
  addEventListener(type: string, fn: () => void): void {
    if (type === 'finish') this.listeners.push(fn);
  }
  pause(): void { this.playState = 'paused'; }
  cancel(): void { this.playState = 'idle'; }
  // Fires even after a cancel: the harness may have cancelled it in a render
  // React would have thrown away (see the header), and the close it models ran
  // its course.
  finish(): void {
    if (this.playState !== 'idle') this.playState = 'finished';
    for (const fn of this.listeners) fn();
  }
}

const played: FakeAnimation[] = [];
const track = {
  firstElementChild: { style: { overflow: '' } },
  getAnimations: () => played.filter((a) => a.playState !== 'idle'),
  animate: () => {
    const a = new FakeAnimation();
    played.push(a);
    return a;
  },
};

let setOpen: (open: boolean) => void = () => {};
function Fold({ onSetter }: { onSetter: (set: (open: boolean) => void) => void }) {
  const [open, set] = useState(true);
  onSetter(set);
  return createElement(DisclosureBody, { open, children: 'tool output' });
}

const savedFrameRequest = globalThis.requestAnimationFrame;
beforeEach(() => {
  played.length = 0;
  globalThis.requestAnimationFrame = (() => 0) as unknown as typeof requestAnimationFrame;
});
afterEach(() => {
  globalThis.requestAnimationFrame = savedFrameRequest;
});

function mountWithTrack(): Harness {
  const h = mount(createElement(Fold, { onSetter: (set) => { setOpen = set; } }));
  const host = h.last().hosts.find((n) => n.props.className === 'grid');
  (host?.props.ref as { current: unknown }).current = track;
  return h;
}

describe('DisclosureBody close animation', () => {
  test('is released once the closed body has left the tree', () => {
    const h = mountWithTrack();
    setOpen(false);
    const close = played.at(-1);
    expect(close).toBeDefined();
    close?.finish();
    expect(h.last().hosts).toHaveLength(0);
    expect(close?.playState).toBe('idle');
    h.unmount();
  });

  test('is released when the fold unmounts in the middle of a close', () => {
    const h = mountWithTrack();
    setOpen(false);
    const close = played.at(-1);
    h.unmount();
    expect(close?.playState).toBe('idle');
  });
});
