/** @covers NATDEL-06 */
import { describe, expect, test } from 'bun:test';
import { createBackgroundPaneHosts, navigateHostedPage, pageText, type HostedPage, type HostedPageSeat } from './backgroundPaneHost';
import { beginNativeViewMove, nativeViewHolders, releaseNativeViewHolder, retainNativeView, takeNativeViewMove } from './nativeBrowserViews';
import { getUnattendedBrowserViews, hasAttendedBrowserView, liveBrowserViews } from './nativeBrowserRoster';

function setup(onCall?: (cmd: string) => void) {
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const sockets: Array<{ page: HostedPage; stopped: boolean; sent: string[]; seat: HostedPageSeat }> = [];
  const lost: string[] = [];
  const hosts = createBackgroundPaneHosts({
    invoke: async (cmd, args) => {
      calls.push([cmd, args]);
      onCall?.(cmd);
      return cmd === 'browser_eval_js' ? 'https://example.com/next' : { reused: false };
    },
    windowLabel: () => 'main',
    startSocket: (page, seat) => {
      const socket = { page, seat, stopped: false, sent: [] as string[] };
      sockets.push(socket);
      return { stop: () => { socket.stopped = true; }, takeControl: () => {}, sendText: (t) => { socket.sent.push(t); } };
    },
    runOp: async (_id, tool, _args, pageUrl) => ({ result: { tool, pageUrl } }),
    onLost: (id) => { lost.push(id); },
  });
  const names = () => calls.map(([c]) => c);
  /** Every hold asked of the shell, in order. */
  const holds = () => calls.filter(([c]) => c === 'browser_background_hold').map(([, a]) => a?.hold);
  return { hosts, calls, names, sockets, holds, lost };
}

const settle = () => new Promise((r) => setTimeout(r, 5));
const card = (contextId: string, url = 'https://example.com/'): HostedPage => ({ contextId, url, card: {} });

describe('background pane host', () => {
  test('opens off-screen, holds it visible, then registers', async () => {
    const { hosts, calls, names, sockets } = setup();
    await hosts.host(card('task-a'));
    expect(calls[0]![1]).toMatchObject({ x: -100000, url: 'https://example.com/', isolate: true });
    expect(names()).toContain('browser_background_hold');
    expect(calls.at(-1)).toEqual(['browser_set_visible', { id: 'task-a', visible: true }]);
    expect(sockets.length).toBe(1);
    expect(await sockets[0]!.seat.runOp('browser_eval', {})).toEqual({ result: { tool: 'browser_eval', pageUrl: 'https://example.com/next' } });
    hosts.release('task-a');
  });

  test('a pane that mounts takes over and ends the hold; closing it holds the same page again', async () => {
    const { hosts, names, sockets, holds } = setup();
    await hosts.host(card('task-b'));
    retainNativeView('task-b');
    expect(sockets[0]!.stopped).toBe(true);
    expect(holds()).toEqual([true, false]);
    releaseNativeViewHolder('task-b');
    await settle();
    expect(holds()).toEqual([true, false, true]);
    expect(sockets.length).toBe(2);
    expect(sockets[1]!.stopped).toBe(false);
    expect(names()).not.toContain('browser_close');
    hosts.release('task-b');
  });

  test('is claimed by the heartbeat but is not a page somebody can be using', async () => {
    const { hosts } = setup();
    await hosts.host(card('task-h'));
    expect(liveBrowserViews().has('task-h')).toBe(true);
    expect(getUnattendedBrowserViews().has('task-h')).toBe(true);
    expect(hasAttendedBrowserView()).toBe(false);
    retainNativeView('task-h');
    expect(hasAttendedBrowserView()).toBe(true);
    releaseNativeViewHolder('task-h');
    expect(hasAttendedBrowserView()).toBe(false);
    hosts.release('task-h');
    expect(getUnattendedBrowserViews().size).toBe(0);
  });

  test('release says so, ends the hold and closes the view nobody else holds', async () => {
    const { hosts, names, sockets, holds } = setup();
    await hosts.host(card('task-c', ''));
    hosts.release('task-c');
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ type: 'release_native_executor' })]);
    expect(holds()).toEqual([true, false]);
    expect(names()).toContain('browser_close');
    expect(nativeViewHolders('task-c')).toBe(0);
  });

  test('a page waiting for the next turn does not keep the app awake, and the turn finds the same page', async () => {
    const { hosts, calls, names, sockets, holds } = setup();
    await hosts.host(card('task-w'));
    hosts.rest('task-w');
    expect(holds()).toEqual([true, false]);
    expect(sockets[0]!.stopped).toBe(true);
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ type: 'release_native_executor' })]);
    expect(calls.at(-1)).toEqual(['browser_set_visible', { id: 'task-w', visible: false }]);
    // Opened and closed by a person meanwhile: still waiting, still asleep.
    retainNativeView('task-w');
    releaseNativeViewHolder('task-w');
    await settle();
    expect(holds().filter(Boolean)).toHaveLength(1);
    expect(sockets).toHaveLength(1);

    await hosts.host(card('task-w'));
    expect(holds().at(-1)).toBe(true);
    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.stopped).toBe(false);
    // The live view is kept (`browser_open` never navigates one).
    expect(names()).not.toContain('browser_close');
    expect(names()).not.toContain('browser_navigate');
    hosts.release('task-w');
  });

  test('a page on its way to the window of its chat is neither closed nor given up', async () => {
    const { hosts, names, sockets, holds } = setup();
    await hosts.host({ contextId: 'chat-m', url: 'https://example.com/' });
    beginNativeViewMove('chat-m');
    hosts.follow([]);
    expect(holds()).toEqual([true, false]);
    expect(names()).not.toContain('browser_close');
    // A plain drop: the server waits for the pane instead of going headless.
    expect(sockets[0]!.sent).toEqual([]);
    expect(sockets[0]!.stopped).toBe(true);
    expect(takeNativeViewMove('chat-m')).toBe(true);
  });

  test('follows the one list of pages off screen, cards and chats alike', async () => {
    const { hosts } = setup();
    const chat = { contextId: 'chat-1', url: 'https://example.com/' };
    hosts.follow([card('task-d'), chat]);
    expect(hosts.hosted()).toEqual(['task-d', 'chat-1']);
    await settle();
    hosts.follow([chat]);
    expect(hosts.hosted()).toEqual(['chat-1']);
    hosts.follow([]);
    expect(hosts.hosted()).toEqual([]);
  });

  test('a page another app already serves is let go', async () => {
    const { hosts, sockets, lost, holds } = setup();
    await hosts.host(card('task-e'));
    sockets[0]!.seat.onRejected();
    expect(lost).toEqual(['task-e']);
    expect(hosts.hosted()).toEqual([]);
    expect(holds().at(-1)).toBe(false);
  });

  test('a release while the page is being parked leaves no hold and no executor', async () => {
    let releaseOn = '';
    const ctx = setup((cmd) => { if (cmd === releaseOn) ctx.hosts.release('task-f'); });
    await ctx.hosts.host(card('task-f', ''));
    for (const step of ['browser_set_bounds', 'browser_background_hold']) {
      releaseOn = '';
      await ctx.hosts.host(card('task-f', ''));
      ctx.calls.length = 0;
      const before = ctx.sockets.length;
      releaseOn = step;
      // Asked again for a page it already hosts.
      await ctx.hosts.host(card('task-f', ''));
      expect(ctx.holds().at(-1)).toBe(false);
      expect(ctx.sockets.length).toBe(before);
      expect(ctx.hosts.hosted()).toEqual([]);
    }
  });

  test('a pane that mounts while the page is being parked keeps its bounds', async () => {
    const ctx = setup((cmd) => { if (cmd === 'browser_open') retainNativeView('task-g'); });
    await ctx.hosts.host(card('task-g', ''));
    expect(ctx.names()).not.toContain('browser_set_bounds');
    expect(ctx.holds()).not.toContain(true);
    expect(ctx.sockets.length).toBe(0);
    releaseNativeViewHolder('task-g');
    ctx.hosts.release('task-g');
  });

  test('reads the text of an eval, quoted or not', () => {
    expect([pageText('"https://a.test/"'), pageText('https://a.test/'), pageText(null)]).toEqual(['https://a.test/', 'https://a.test/', '']);
  });
});

describe('a navigation asked for by another device', () => {
  const run = async (action: 'navigate' | 'back', target?: string, fail = false) => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const told: Array<string | null> = [];
    await navigateHostedPage({
      invoke: async (cmd, args) => { calls.push([cmd, args]); if (fail) throw new Error('bad url'); },
      onNavigated: (url) => { told.push(url); },
    }, 'c', action, target);
    return { calls, told };
  };

  test('a file sent without an origin reaches the shell with one, and the new place is told', async () => {
    const had = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'http://127.0.0.1:13333', hostname: '127.0.0.1' } } });
    try {
      const { calls, told } = await run('navigate', '/api/media?path=%2FUsers%2Fme%2Fa.html');
      const url = 'http://127.0.0.1:13333/api/media?path=%2FUsers%2Fme%2Fa.html';
      expect(calls).toEqual([['browser_navigate', { id: 'c', url }]]);
      expect(told).toEqual([url]);
    } finally {
      if (had) Object.defineProperty(globalThis, 'window', had); else delete (globalThis as { window?: unknown }).window;
    }
  });

  test('a refused navigation is not told as done, and back carries no address', async () => {
    expect((await run('navigate', 'https://example.com/', true)).told).toEqual([]);
    expect(await run('back')).toEqual({ calls: [['browser_back', { id: 'c' }]], told: [null] });
    expect((await run('navigate')).calls).toEqual([]);
  });
});
