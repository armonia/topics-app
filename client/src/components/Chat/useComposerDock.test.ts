/**
 * @covers MEMGROW-03
 * THE DESCENT DOES NOT KEEP THE DRAFT'S GREETING, NOR ITS COMPOSER.
 *
 * On a draft's first send the composer slides down and the greeting fades,
 * both with a `forwards` fill. In WebKit a finished animation that still fills
 * stays in the document timeline for good, with the element it holds: a draft
 * promoted in place kept its greeting after the greeting left, and a pane
 * closed in the middle of a descent kept its composer. Mounted through
 * `test/reactHarness`; the elements are fakes with the slice the hook touches.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../../test/reactHarness';
import { useComposerDock } from './useComposerDock';

const g = globalThis as Record<string, unknown>;
const saved = { ResizeObserver: g.ResizeObserver, KeyframeEffect: g.KeyframeEffect, raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame };

class FakeEffect {
  constructor(readonly target: unknown) {}
}

class FakeAnimation {
  playState = 'running';
  startTime: number | null = null;
  readonly effect: FakeEffect;
  readonly finished = Promise.resolve();
  constructor(target: unknown) { this.effect = new FakeEffect(target); }
  pause(): void { this.playState = 'paused'; }
  cancel(): void { this.playState = 'idle'; }
}

const box = (height: number) => ({ width: 600, height, top: 0, left: 0, right: 600, bottom: height, x: 0, y: 0 });
let slides: FakeAnimation[] = [];
let fades: FakeAnimation[] = [];
const face = { isConnected: true, animate: () => { const a = new FakeAnimation(face); fades.push(a); return a; } };
const area = { getBoundingClientRect: () => box(300), animate: () => { const a = new FakeAnimation(area); slides.push(a); return a; } };
const refs = {
  paneRootRef: { current: { getBoundingClientRect: () => box(800), style: { setProperty() {} } } },
  inputAreaRef: { current: area },
  greetingRef: { current: { firstElementChild: face, getBoundingClientRect: () => box(200) } },
  textareaRef: { current: { focus() {} } },
  arrivedFrom: { current: null },
};

let props = { topicId: 'draft-a', messageCount: 0 };
let dock: ReturnType<typeof useComposerDock> | null = null;
function Pane({ onDock }: { onDock: (value: ReturnType<typeof useComposerDock>) => void }) {
  onDock(useComposerDock({ ...(refs as unknown as Parameters<typeof useComposerDock>[0]), topicId: props.topicId, isFocused: false, historyProbed: true, knownEmpty: false, loading: false, messageCount: props.messageCount }));
  return null;
}
const pane = () => createElement(Pane, { onDock: (value) => { dock = value; } });

beforeEach(() => {
  slides = [];
  fades = [];
  face.isConnected = true;
  g.ResizeObserver = class { observe() {} disconnect() {} };
  g.KeyframeEffect = FakeEffect;
  g.requestAnimationFrame = () => 0;
  g.cancelAnimationFrame = () => {};
});
afterEach(() => {
  g.ResizeObserver = saved.ResizeObserver;
  g.KeyframeEffect = saved.KeyframeEffect;
  g.requestAnimationFrame = saved.raf;
  g.cancelAnimationFrame = saved.caf;
});

describe('useComposerDock descent', () => {
  test('a draft promoted in place lets the greeting fade go once the greeting has left', async () => {
    props = { topicId: 'draft-a', messageCount: 0 };
    const h = mount(pane());
    dock?.startDescent();
    expect(fades).toHaveLength(1);
    props = { topicId: 'chat-a', messageCount: 1 };
    h.rerender();
    dock?.settleDescent();
    face.isConnected = false;
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(dock?.showGreeting).toBe(false);
    expect(fades[0].playState).toBe('idle');
    h.unmount();
  });

  test('a pane closed in the middle of a descent lets both animations go', () => {
    props = { topicId: 'draft-b', messageCount: 0 };
    const h = mount(pane());
    dock?.startDescent();
    expect(slides).toHaveLength(1);
    h.unmount();
    expect(slides[0].playState).toBe('idle');
    expect(fades[0].playState).toBe('idle');
  });
});
