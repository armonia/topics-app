/**
 * A CLOSED SURFACE IS SILENT, EVEN WHEN ITS PAGE STAYS ALIVE.
 *
 * THE FAULT (06/12). The topic browser window's X does not destroy its pages:
 * it parks them (mode 'hidden'), on purpose, so history and forms survive. The
 * native view is only hidden, and WebKit keeps playing audio from a hidden
 * view. An .mp3 opened by an agent kept playing after the person closed the
 * window, with no control left on screen to stop it; only `close_browser_pane`
 * (which destroys the view) silenced it.
 *
 * WHAT THIS FILE ASSERTS. The REAL hook runs against a recording `tauriInvoke`:
 * a pane told it is `silenced` sends the page a script that pauses its media,
 * and a pane merely hidden (tab switch, topic switch) does not, because a
 * background tab playing music is what a browser does.
 *
 * FALSIFICATION (seen red): drop the silencing effect in `useTauriBrowser.ts`
 * and the first case fails on the missing pause; drop its release branch and
 * the reopening case fails on the missing release; drop `loading`/`url` from
 * its deps and the navigation case fails on the missing re-send. The guard itself (a track
 * that starts after the close) is asserted in `lib/shell/paneMedia.test.ts`.
 *
 * @covers CHAT-BROWSER-04
 * @covers CHAT-BROWSER-05
 */
import { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll, mock } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../test/reactHarness';
import * as tauriShell from '../lib/shell/tauri';
import * as devTypes from '../components/Browser/browserDevTypes';
import * as paneContextModel from '../components/Browser/paneContextModel';
import * as browserNavUrl from '../lib/browserNavUrl';

// `bun test` does not resolve the client's `@/` alias; see useTauriBrowser.park.test.ts.
mock.module('@/components/Browser/browserDevTypes', () => devTypes);
mock.module('@/components/Browser/paneContextModel', () => paneContextModel);
mock.module('@/lib/browserNavUrl', () => browserNavUrl);

const { useTauriBrowser } = await import('./useTauriBrowser');

interface Invocation { cmd: string; args: Record<string, unknown> }
let invocations: Invocation[] = [];

const realTauri = {
  tauriInvoke: tauriShell.tauriInvoke,
  currentWindowLabel: tauriShell.currentWindowLabel,
  releaseNativeFocus: tauriShell.releaseNativeFocus,
};

beforeAll(() => {
  mock.module('../lib/shell/tauri', () => ({
    ...realTauri,
    currentWindowLabel: () => 'main',
    releaseNativeFocus: () => {},
    tauriInvoke: (cmd: string, args: Record<string, unknown> = {}) => {
      invocations.push({ cmd, args });
      return Promise.resolve('');
    },
  }));
});

afterAll(() => {
  mock.module('../lib/shell/tauri', () => realTauri);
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
  return {
    ...extra,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true; },
    setTimeout: (fn: () => void, ms?: number) => setTimeout(fn, ms),
    clearTimeout: (h: number) => clearTimeout(h),
    setInterval: () => 0,
    clearInterval: () => {},
  };
}

beforeEach(() => {
  invocations = [];
  for (const k of DOM_KEYS) savedGlobals[k] = g[k];
  g.window = eventTarget({ location: { protocol: 'http:', host: '127.0.0.1:3333', href: 'http://127.0.0.1:3333/' } });
  g.document = eventTarget({ hidden: false, visibilityState: 'visible', querySelector: () => null });
  g.WebSocket = SilentSocket;
  g.requestAnimationFrame = (fn: (t: number) => void) => { fn(0); return 1; };
});

afterEach(() => {
  for (const k of DOM_KEYS) {
    if (savedGlobals[k] === undefined) delete g[k]; else g[k] = savedGlobals[k];
  }
});

async function settle(): Promise<void> {
  for (let i = 0; i < 40; i++) await Promise.resolve();
}

/** Scripts sent to the page that pause its media. */
function mediaPauses(): Invocation[] {
  return invocations.filter((i) => (i.cmd === 'browser_eval_js' || i.cmd === 'browser_exec_js')
    && String(i.args.js ?? '').includes('.pause()'));
}

/** Scripts that lift the guard pausing media started after the close. */
function guardReleases(): Invocation[] {
  return invocations.filter((i) => i.cmd === 'browser_eval_js' && String(i.args.js ?? '').includes('removeEventListener'));
}

/** Mount the real hook on an audio file, then move it to `next` visibility/silence. */
async function openThen(next: { isVisible: boolean; silenced: boolean }): Promise<() => void> {
  let props = { isVisible: true, silenced: false };
  function Probe(): null {
    useTauriBrowser('ctx-audio', 'http://127.0.0.1:3333/api/media?path=song.mp3', props.isVisible, undefined, props.isVisible, props.silenced);
    return null;
  }
  const harness = mount(createElement(Probe));
  await settle();
  invocations = [];
  props = next;
  harness.rerender();
  await settle();
  return () => harness.unmount();
}

describe('useTauriBrowser: una superficie chiusa non suona', () => {
  test('a silenced pane pauses the media of its page', async () => {
    const unmount = await openThen({ isVisible: false, silenced: true });
    const pauses = mediaPauses();
    // One per load edge of the page: at least the one sent at the close.
    expect(pauses.length).toBeGreaterThanOrEqual(1);
    expect(pauses.every((p) => p.args.id === 'ctx-audio')).toBe(true);
    // A later resume of a heavy-pane pause must not replay what the person stopped.
    expect(String(pauses[0].args.js)).toContain('__topicsPausedMedia=[]');
    unmount();
  });

  test('a pane that is only hidden keeps playing, like a background tab', async () => {
    const unmount = await openThen({ isVisible: false, silenced: false });
    expect(mediaPauses()).toEqual([]);
    expect(guardReleases()).toEqual([]);
    unmount();
  });

  test('reopening the window lifts the guard on later tracks, once', async () => {
    let props = { isVisible: true, silenced: false };
    function Probe(): null {
      useTauriBrowser('ctx-audio', 'http://127.0.0.1:3333/api/media?path=song.mp3', props.isVisible, undefined, props.isVisible, props.silenced);
      return null;
    }
    const harness = mount(createElement(Probe));
    await settle();
    props = { isVisible: false, silenced: true };
    harness.rerender();
    await settle();
    invocations = [];
    props = { isVisible: true, silenced: false };
    harness.rerender();
    await settle();
    harness.rerender();
    await settle();
    expect(guardReleases()).toHaveLength(1);
    expect(mediaPauses()).toEqual([]);
    harness.unmount();
  });

  test('a page navigated while the window is closed gets the guard again', async () => {
    let props = { isVisible: true, silenced: false };
    const seen: Array<ReturnType<typeof useTauriBrowser>> = [];
    function Probe(): null {
      seen.push(useTauriBrowser('ctx-audio', 'http://127.0.0.1:3333/api/media?path=song.mp3', props.isVisible, undefined, props.isVisible, props.silenced));
      return null;
    }
    const harness = mount(createElement(Probe));
    await settle();
    props = { isVisible: false, silenced: true };
    harness.rerender();
    await settle();
    invocations = [];
    // An agent sends the parked page to the next track: a new document, with no guard in it.
    await seen[seen.length - 1].navigate('http://127.0.0.1:3333/api/media?path=next.mp3');
    await settle();
    const stops = mediaPauses().filter((p) => String(p.args.js).includes("addEventListener('play'"));
    expect(stops.length).toBeGreaterThanOrEqual(1);
    harness.unmount();
  });

  test('closing a tab destroys its native view, it does not only hide it', async () => {
    function Probe(): null {
      useTauriBrowser('ctx-closed-tab', 'http://127.0.0.1:3333/api/media?path=song.mp3', true, undefined, true, false);
      return null;
    }
    const harness = mount(createElement(Probe));
    await settle();
    invocations = [];
    harness.unmount();
    // The close is deferred by a short grace so a remount can cancel it.
    await new Promise((r) => setTimeout(r, 600));
    await settle();
    const closes = invocations.filter((i) => i.cmd === 'browser_close' && i.args.id === 'ctx-closed-tab');
    expect(closes.length).toBe(1);
  });
});
