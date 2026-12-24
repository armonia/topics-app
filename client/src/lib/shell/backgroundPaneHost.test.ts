/** @covers NATDEL-06 */
import { describe, expect, test } from 'bun:test';
import { createBackgroundPaneHosts } from './backgroundPaneHost';
import { nativeViewHolders, releaseNativeViewHolder, retainNativeView } from './nativeBrowserViews';

function setup(max?: number, onCall?: (cmd: string) => void) {
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const sockets: Array<{ id: string; stopped: boolean; sent: string[]; runOp: (t: string, a: unknown) => Promise<unknown> }> = [];
  const hosts = createBackgroundPaneHosts({
    invoke: async (cmd, args) => {
      calls.push([cmd, args]);
      onCall?.(cmd);
      return cmd === 'browser_eval_js' ? 'https://example.com/next' : { reused: false };
    },
    windowLabel: () => 'main',
    startSocket: (id, runOp) => {
      const socket = { id, stopped: false, sent: [] as string[], runOp };
      sockets.push(socket);
      return { stop: () => { socket.stopped = true; }, takeControl: () => {}, sendText: (t) => { socket.sent.push(t); } };
    },
    runOp: async (_id, tool, _args, pageUrl) => ({ result: { tool, pageUrl } }),
    max,
  });
  const names = () => calls.map(([c]) => c);
  return { hosts, calls, names, sockets };
}

const settle = () => new Promise((r) => setTimeout(r, 5));

describe('background pane host', () => {
  test('opens off-screen, holds it visible, then registers', async () => {
    const { hosts, calls, names, sockets } = setup();
    await hosts.host('task-a', 'https://example.com/');
    expect(calls[0]![1]).toMatchObject({ x: -100000, url: 'https://example.com/', isolate: true });
    expect(names()).toContain('browser_background_hold');
    expect(calls.at(-1)).toEqual(['browser_set_visible', { id: 'task-a', visible: true }]);
    expect(sockets.length).toBe(1);
    expect(await sockets[0]!.runOp('browser_eval', {})).toEqual({ result: { tool: 'browser_eval', pageUrl: 'https://example.com/next' } });
    hosts.release('task-a');
  });

  test('a pane that mounts takes over, and closing it leaves the page alive', async () => {
    const { hosts, names, sockets } = setup();
    await hosts.host('task-b', 'https://example.com/');
    retainNativeView('task-b');
    expect(sockets[0]!.stopped).toBe(true);
    releaseNativeViewHolder('task-b');
    await settle();
    expect(sockets.length).toBe(2);
    expect(sockets[1]!.stopped).toBe(false);
    expect(names()).not.toContain('browser_close');
    hosts.release('task-b');
  });

  test('release says so, ends the hold and closes the view nobody else holds', async () => {
    const { hosts, names, sockets } = setup();
    await hosts.host('task-c', '');
    hosts.release('task-c');
    expect(sockets[0]!.sent).toEqual([JSON.stringify({ type: 'release_native_executor' })]);
    expect(names()).toContain('browser_close');
    expect(nativeViewHolders('task-c')).toBe(0);
  });

  test('the least recently used page goes when there are too many', async () => {
    const { hosts } = setup(1);
    await hosts.host('task-d', '');
    await hosts.host('task-e', '');
    expect(hosts.hosted()).toEqual(['task-e']);
    hosts.release('task-e');
  });

  test('a release while the page is being parked leaves no hold and no executor', async () => {
    let releaseOn = '';
    const ctx = setup(undefined, (cmd) => { if (cmd === releaseOn) ctx.hosts.release('task-f'); });
    await ctx.hosts.host('task-f', '');
    ctx.calls.length = 0;
    releaseOn = 'browser_set_bounds';
    // Asked again for a page it already hosts.
    await ctx.hosts.host('task-f', '');
    expect(ctx.calls.filter(([c, a]) => c === 'browser_background_hold' && a?.hold === true)).toEqual([]);
    expect(ctx.sockets.length).toBe(1);
    expect(ctx.hosts.hosted()).toEqual([]);
  });

  test('a pane that mounts while the page is being parked keeps its bounds', async () => {
    const ctx = setup(undefined, (cmd) => { if (cmd === 'browser_open') retainNativeView('task-g'); });
    await ctx.hosts.host('task-g', '');
    expect(ctx.names()).toEqual(['browser_open']);
    expect(ctx.sockets.length).toBe(0);
    releaseNativeViewHolder('task-g');
    ctx.hosts.release('task-g');
  });
});
