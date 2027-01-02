/**
 * A PAGE THAT COMES BACK IS WOKEN AND RESIZED.
 *
 * THE REPORT (31/12, macOS desktop): after a tab switch the page stays black until the window is resized. The fault
 * did not reproduce on a probe, so what is pinned here is the cure the person already applies by hand, sent by the
 * pane itself, and above all that it can never bring back a view that must not be on screen.
 *
 * WHAT IS ASSERTED. Only what the shell receives, in order: shown, woken, resized, back at its place.
 *
 * @covers NATIVERETURN-01
 */
import { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll, mock, jest } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../test/reactHarness';
import * as tauriShell from '../lib/shell/tauri';
import * as occlusionModule from '../lib/shell/browserOcclusion';
import type { OverlayRect } from '../lib/shell/browserOcclusion';
import * as devTypes from '../components/Browser/browserDevTypes';
import * as paneContextModel from '../components/Browser/paneContextModel';
import * as browserNavUrl from '../lib/browserNavUrl';
import type { NativeBrowserHandle } from '../components/Browser/browserDevTypes';
import { noteWindowFocusEvent } from '../lib/shell/windowFocus';
import { __flushPaneAttachTraceForTests, __setPaneAttachTraceSendForTests, type TraceEvent } from '../lib/paneAttachTrace';

let lines: TraceEvent[] = [];
const returns = () => lines.filter((l) => l.event === 'browser page return');

// `bun test` does not resolve the `@/` alias of the client tsconfig, and the
// hook reaches three of its own modules through it. Registering them under the
// exact specifiers is what lets the REAL hook be driven here instead of the
// bench degrading into an assertion on its source text — same reason, and the
// same shape, as `useRemoteBrowser.leak.test.ts`. It has to happen before the
// hook is loaded, so the import below is dynamic.
mock.module('@/components/Browser/browserDevTypes', () => devTypes);
mock.module('@/components/Browser/paneContextModel', () => paneContextModel);
mock.module('@/lib/browserNavUrl', () => browserNavUrl);

const { useTauriBrowser } = await import('./useTauriBrowser');

/** The slot the pane occupies while its cell has a box. */
const SHOWN = { x: 120, y: 64, width: 400, height: 300 };
const NO_BOX = { x: 0, y: 0, width: 0, height: 0 };
/** An overlay over {@link SHOWN}: it freezes the pane. */
const OVER: OverlayRect = { left: 130, top: 80, right: 300, bottom: 200 };

interface Invocation { cmd: string; args: Record<string, unknown> }

let invocations: Invocation[] = [];
/** While true the page does not answer the wake-up until the test says so. */
let asleep = false;
let answerWake: (() => void) | null = null;

const realTauri = {
  tauriInvoke: tauriShell.tauriInvoke,
  currentWindowLabel: tauriShell.currentWindowLabel,
  releaseNativeFocus: tauriShell.releaseNativeFocus,
};
// Enumerated rather than spread (`{ ...occlusionModule }`): a namespace spread
// makes the module OPAQUE to knip, which then counts every export as used and
// stops seeing the dead ones. That is the blind spot `check:deadcode-blindspots`
// refuses, and it is the shape `realTauri` uses ten lines above. The price is
// that a new export has to be added here too; if it is not, the mock leaves it
// out and the test that uses it fails loudly, which is the right way to find out.
const realOcclusion = {
  OVERLAY_SELECTOR: occlusionModule.OVERLAY_SELECTOR,
  overlayPaints: occlusionModule.overlayPaints,
  slotIntersectsRects: occlusionModule.slotIntersectsRects,
  decideFreeze: occlusionModule.decideFreeze,
  liveSlotRect: occlusionModule.liveSlotRect,
  currentOverlays: occlusionModule.currentOverlays,
  onOcclusionChange: occlusionModule.onOcclusionChange,
  stopObserver: occlusionModule.stopObserver,
};

/** The overlay feed, driven by the test instead of by a MutationObserver. */
let overlays: readonly OverlayRect[] = [];
let occlusionListeners = new Set<(rects: OverlayRect[]) => void>();

function emitOverlays(rects: readonly OverlayRect[]): void {
  overlays = rects;
  for (const fn of [...occlusionListeners]) fn([...rects]);
}

beforeAll(() => {
  mock.module('../lib/shell/tauri', () => ({
    ...realTauri,
    currentWindowLabel: () => 'main',
    releaseNativeFocus: () => {},
    tauriInvoke: (cmd: string, args: Record<string, unknown> = {}) => {
      invocations.push({ cmd, args });
      if (cmd === 'browser_eval_js' && args.js === '1' && asleep) return new Promise((resolve) => { answerWake = () => resolve(''); });
      return Promise.resolve('');
    },
  }));
  // The real decision (`decideFreeze`, `liveSlotRect`) is kept: what is replaced
  // is only the source of overlay events, which in production is a body-wide
  // MutationObserver and here is the test.
  mock.module('../lib/shell/browserOcclusion', () => ({
    ...realOcclusion,
    currentOverlays: () => overlays,
    onOcclusionChange: (fn: (rects: OverlayRect[]) => void) => {
      occlusionListeners.add(fn);
      fn([...overlays]);
      return () => { occlusionListeners.delete(fn); };
    },
  }));
});

afterAll(() => {
  mock.module('../lib/shell/tauri', () => realTauri);
  mock.module('../lib/shell/browserOcclusion', () => realOcclusion);
});

const g = globalThis as unknown as Record<string, unknown>;
const savedGlobals: Record<string, unknown> = {};
const DOM_KEYS = ['window', 'document', 'WebSocket', 'requestAnimationFrame'] as const;

class SilentSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = SilentSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {}
  send(): void {}
  close(): void { this.readyState = SilentSocket.CLOSED; }
}

function eventTarget(extra: Record<string, unknown> = {}): Record<string, unknown> {
  const heard = new Map<string, Set<() => void>>();
  return {
    ...extra,
    addEventListener(type: string, fn: () => void) { heard.set(type, (heard.get(type) ?? new Set()).add(fn)); },
    removeEventListener(type: string, fn: () => void) { heard.get(type)?.delete(fn); },
    /** What the system or the shell says, to whoever listens. */
    say(type: string) { for (const fn of [...heard.get(type) ?? []]) fn(); },
    dispatchEvent() { return true; },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (h: number) => clearTimeout(h),
    setInterval: () => 0,
    clearInterval: () => {},
  };
}

beforeEach(() => {
  invocations = [];
  asleep = false;
  answerWake = null;
  jest.useFakeTimers();
  lines = [];
  __setPaneAttachTraceSendForTests(async (events) => { lines.push(...events); return true; });
  overlays = [];
  occlusionListeners = new Set();
  for (const k of DOM_KEYS) savedGlobals[k] = g[k];
  g.window = eventTarget({ location: { protocol: 'http:', host: '127.0.0.1:3333', href: 'http://127.0.0.1:3333/' } });
  // `querySelector` answers null for everything: there is no slot element and no
  // `.floating-splits`, which is exactly the shape `liveSlotRect` handles by
  // falling back to the cached rect — the fallback this change closes.
  g.document = eventTarget({ hidden: false, visibilityState: 'visible', querySelector: () => null });
  g.WebSocket = SilentSocket;
  g.requestAnimationFrame = (fn: (t: number) => void) => { fn(0); return 1; };
});

afterEach(() => {
  noteWindowFocusEvent(true);
  __setPaneAttachTraceSendForTests(null);
  jest.useRealTimers();
  for (const k of DOM_KEYS) {
    if (savedGlobals[k] === undefined) delete g[k]; else g[k] = savedGlobals[k];
  }
  delete g.__topicsWindowUnseen;
});

const say = (to: 'window' | 'document', type: string) => (g[to] as { say(type: string): void }).say(type);
function documentHidden(hidden: boolean): void {
  Object.assign(g.document as object, { hidden, visibilityState: hidden ? 'hidden' : 'visible' });
  say('document', 'visibilitychange');
}
function windowUnseen(unseen: boolean): void {
  g.__topicsWindowUnseen = unseen;
  say('window', 'topics:window-unseen');
}

/** Let every queued microtask (the IPC promises) settle. */
async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

/** Advance the clock a step at a time, so promises settle between two timers. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 50) {
    jest.advanceTimersByTime(Math.min(50, left));
    await settle();
  }
}

/** What the shell received about where the page is and whether it is awake, one word each. */
function steps(): string[] {
  return invocations.flatMap((i) => {
    if (i.cmd === 'browser_set_visible') return [i.args.visible ? 'shown' : 'hidden'];
    if (i.cmd === 'browser_eval_js' && i.args.js === '1') return ['woken'];
    if (i.cmd !== 'browser_set_bounds') return [];
    if ((i.args.x as number) < 0) return ['parked'];
    return [i.args.height === SHOWN.height ? 'placed' : `short ${SHOWN.height - (i.args.height as number)}`];
  });
}

/** A pane on screen, with the tab gestures the layout would make. */
async function openPane() {
  const seen: NativeBrowserHandle[] = [];
  let visible = true;
  const harness = mount(createElement(function Probe(): null {
    seen.push(useTauriBrowser('ctx-return', 'https://example.com/', visible));
    return null;
  }));
  await settle();
  const handle = () => seen[seen.length - 1]!;
  handle().setBounds(SHOWN);
  // Past the return of the page that has just been opened: each test starts from a page at rest.
  await pass(20_000);
  const leave = async () => {
    handle().setBounds(NO_BOX);
    visible = false;
    harness.rerender();
    await settle();
  };
  const comeBack = async () => {
    invocations = [];
    handle().setBounds(SHOWN);
    visible = true;
    harness.rerender();
    await settle();
  };
  return { handle, harness, leave, comeBack };
}

describe('useTauriBrowser: a page that comes back', () => {
  test('is shown, woken, made shorter and put back at its place', async () => {
    const pane = await openPane();
    await pane.leave();
    await pane.comeBack();
    await pass(1_000);

    expect(steps()).toEqual(['placed', 'shown', 'woken', 'short 4', 'placed']);
    pane.harness.unmount();
  });

  test('is resized without an answer, again when it answers, and the slow return is written down', async () => {
    const pane = await openPane();
    await pane.leave();
    await pass(120_000);
    asleep = true;
    await pane.comeBack();
    await pass(350);
    expect(steps()).toEqual(['placed', 'shown', 'woken']);

    await pass(850);
    answerWake!();
    await settle();
    await pass(15_000);
    expect(steps().slice(3)).toEqual(['short 4', 'placed', 'short 4', 'placed']);

    await __flushPaneAttachTraceForTests();
    expect(returns().map((l) => [l.event, l.fields])).toEqual([
      ['browser page return', { contextId: 'ctx-return', answerMs: 1_200, waitedMs: 1_200, awayMin: 2, resizes: 2, movedPt: 0, resizedByHand: false }],
    ]);
    pane.harness.unmount();
  });

  test('that answers after twenty seconds is resized when it does', async () => {
    const pane = await openPane();
    await pane.leave();
    asleep = true;
    await pane.comeBack();
    await pass(20_000);
    expect(steps().slice(3)).toEqual(['short 4', 'placed', 'short 4', 'placed']);

    invocations = [];
    answerWake!();
    await settle();
    await pass(1_000);
    expect(steps()).toEqual(['short 4', 'placed']);
    await __flushPaneAttachTraceForTests();
    expect(returns().map((l) => [l.fields.answerMs, l.fields.resizes])).toEqual([[20_000, 3]]);
    pane.harness.unmount();
  });

  test('gets at most three resizes', async () => {
    const pane = await openPane();
    await pane.leave();
    asleep = true;
    await pane.comeBack();
    await pass(3_000);
    answerWake!();
    await settle();
    await pass(10_000);

    expect(steps().filter((s) => s === 'short 4')).toHaveLength(3);
    pane.harness.unmount();
  });

  test('whose slot moves after the resize is sent its new size by the move itself', async () => {
    const pane = await openPane();
    await pane.leave();
    await pane.comeBack();
    await pass(300);
    invocations = [];
    pane.handle().setBounds({ ...SHOWN, width: SHOWN.width + 200 });
    await pass(1_000);

    expect(invocations.filter((i) => i.cmd === 'browser_set_bounds').map((i) => i.args.width)).toEqual([SHOWN.width + 200]);
    pane.harness.unmount();
  });

  test('is still resized when it answers, if its slot moved before', async () => {
    const pane = await openPane();
    await pane.leave();
    asleep = true;
    await pane.comeBack();
    await pass(1_000);
    pane.handle().setBounds({ ...SHOWN, width: SHOWN.width + 200 });
    await pass(3_000);
    invocations = [];
    answerWake!();
    await settle();
    await pass(1_000);

    expect(steps()).toEqual(['short 4', 'placed']);
    pane.harness.unmount();
  });

  test('a live page taken over by a remount is resized once it has a place', async () => {
    const first = await openPane();
    await pass(20_000);
    const seen: NativeBrowserHandle[] = [];
    invocations = [];
    const remount = mount(createElement(function Probe(): null {
      seen.push(useTauriBrowser('ctx-return', 'https://example.com/', true));
      return null;
    }));
    await settle();
    expect(invocations.map((i) => i.cmd)).not.toContain('browser_open');
    expect(steps()).toEqual(['shown']);

    seen[seen.length - 1]!.setBounds(SHOWN);
    await settle();
    await pass(1_000);
    expect(steps()).toEqual(['shown', 'placed', 'woken', 'short 4', 'placed']);
    remount.unmount();
    first.harness.unmount();
  });

  describe('the line in the log', () => {
    /** Widths the slot takes after the return, each after a wait; then what was written. */
    async function written(...moves: [wait: number, width: number][]) {
      const pane = await openPane();
      await pane.leave();
      await __flushPaneAttachTraceForTests();
      lines = [];
      await pane.comeBack();
      for (const [wait, width] of moves) {
        await pass(wait);
        pane.handle().setBounds({ ...SHOWN, width });
      }
      await pass(16_000);
      await __flushPaneAttachTraceForTests();
      pane.harness.unmount();
      return returns().map((l) => [l.fields.movedPt, l.fields.resizedByHand]);
    }

    test('a quick return writes nothing, nor does a layout that settles at once', async () => {
      expect(await written()).toEqual([]);
      expect(await written([300, 600])).toEqual([]);
    });

    test('a slot that changes and stays is not a hand', async () => {
      expect(await written([2_000, 600])).toEqual([[200, false]]);
    });

    test('a slot made wider and put back is a hand, to within a few points', async () => {
      expect(await written([2_000, 500], [50, 600], [1_500, 500], [50, 410])).toEqual([[200, true]]);
    });

    test('a hand is told from the layout that settled before it', async () => {
      expect(await written([1_000, 600], [2_000, 700], [1_000, 600])).toEqual([[300, true]]);
    });

    test('a slot back where it was much later is not the gesture', async () => {
      expect(await written([2_000, 600], [8_000, 400])).toEqual([[200, false]]);
    });
  });

  test('nothing moves once the tab changed again', async () => {
    const pane = await openPane();
    await pane.leave();
    asleep = true;
    await pane.comeBack();
    await pane.leave();
    invocations = [];
    answerWake!();
    await pass(6_000);

    expect(steps()).toEqual([]);
    pane.harness.unmount();
  });

  test('a tab changed while the page is short leaves it parked', async () => {
    const pane = await openPane();
    await pane.leave();
    await pane.comeBack();
    expect(steps().at(-1)).toBe('short 4');
    await pane.leave();
    invocations = [];
    await pass(6_000);

    expect(steps()).toEqual([]);
    pane.harness.unmount();
  });

  test('the window coming back resizes the page on screen, never a parked one', async () => {
    const pane = await openPane();
    invocations = [];
    noteWindowFocusEvent(false);
    await pass(10_000);
    noteWindowFocusEvent(true);
    await settle();
    await pass(1_000);
    expect(steps()).toEqual(['woken', 'short 4', 'placed']);

    await pass(10_000);
    pane.handle().setBounds(NO_BOX);
    await settle();
    invocations = [];
    noteWindowFocusEvent(false);
    await pass(10_000);
    noteWindowFocusEvent(true);
    await pass(6_000);
    expect(steps()).toEqual([]);
    pane.harness.unmount();
  });

  for (const back of ['focus', 'sight'] as const) {
    test(`a window kept awake while nobody sees it keeps the return for the person, back by ${back}`, async () => {
      const pane = await openPane();
      noteWindowFocusEvent(false);
      documentHidden(true);
      await pass(60_000);
      // A turn starts: WebKit counts the covered window as visible, and the shell says it is not a moment later.
      documentHidden(false);
      await pass(250);
      windowUnseen(true);
      await pass(60_000);
      invocations = [];
      if (back === 'focus') noteWindowFocusEvent(true);
      windowUnseen(false);
      await pass(1_000);
      expect(steps()).toEqual(['woken', 'short 4', 'placed']);
      pane.harness.unmount();
    });
  }

  test('a screen locked with the window held awake is a leaving, and unlocked a return', async () => {
    const pane = await openPane();
    invocations = [];
    windowUnseen(true);
    await pass(60_000);
    expect(steps()).toEqual([]);
    windowUnseen(false);
    await pass(1_000);
    expect(steps()).toEqual(['woken', 'short 4', 'placed']);
    pane.harness.unmount();
  });

  test('a glance at another app moves nothing, unless it cut a return short', async () => {
    const pane = await openPane();
    invocations = [];
    noteWindowFocusEvent(false);
    await pass(2_000);
    noteWindowFocusEvent(true);
    await pass(1_000);
    expect(steps()).toEqual([]);

    await pane.leave();
    asleep = true;
    await pane.comeBack();
    noteWindowFocusEvent(false);
    asleep = false;
    await pass(1_000);
    invocations = [];
    noteWindowFocusEvent(true);
    await settle();
    await pass(1_000);
    expect(steps()).toEqual(['woken', 'short 4', 'placed']);
    pane.harness.unmount();
  });

  test('a page under a still is left alone, and resized when the still comes off', async () => {
    const pane = await openPane();
    emitOverlays([OVER]);
    await pass(500);
    invocations = [];
    noteWindowFocusEvent(false);
    await pass(10_000);
    noteWindowFocusEvent(true);
    await pass(1_000);
    expect(steps()).toEqual([]);

    emitOverlays([]);
    await settle();
    await pass(1_000);
    expect(steps()).toEqual(['placed', 'woken', 'short 4', 'placed']);
    pane.harness.unmount();
  });
});
