/**
 * The shared scripts store: an unchanged answer publishes nothing, and the
 * poll stays relaxed while ANY consumer still holds the WS channel.
 *
 * Both were measured in the app: after a few tab switches the poll ran every
 * 3.0 s instead of 15 s (the first project window to unmount cleared a global
 * `wsConnected` for everybody), and each poll re-rendered every mounted
 * project sidebar and its file tree with an identical list.
 *
 * @covers PROCESS-01, PROC-PANEL-01
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { __scriptsStoreForTests as store } from './useScripts';
import type { ScriptProcessInfo } from '../lib/api';

const REAL_FETCH = globalThis.fetch;
let answer: ScriptProcessInfo[];
let fetches: number;
/** The path of every request, in order. */
let asked: string[];
const cleanups: Array<() => void> = [];

const script = (over: Partial<ScriptProcessInfo> = {}): ScriptProcessInfo => ({
  processId: 'p1',
  scriptName: 'dev',
  command: 'bun run dev',
  projectPath: '/p',
  status: 'running',
  pid: 42,
  startedAt: '2026-09-30T10:00:00.000Z',
  ports: [5173],
  ...over,
});

beforeEach(() => {
  answer = [script()];
  fetches = 0;
  asked = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetches++;
    asked.push(new URL(String(input), 'http://x').pathname + new URL(String(input), 'http://x').search);
    // A fresh array and fresh objects on every answer, like the real JSON.
    return new Response(JSON.stringify({ scripts: answer }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  globalThis.fetch = REAL_FETCH;
});

/**
 * One fetch that has fully landed. `fetchScripts` returns at once while another
 * is in flight (the first subscriber starts one), so the queue is drained
 * before and after.
 */
async function poll(): Promise<void> {
  const drain = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };
  await drain();
  await store.fetchScripts();
  await drain();
}

/** Subscribe a counting listener; unsubscribed in afterEach. */
function listen(): { readonly calls: number } {
  let calls = 0;
  const unsub = store.subscribe(() => { calls++; });
  cleanups.push(unsub);
  return { get calls() { return calls; } };
}

describe('publishing', () => {
  test('an identical poll answer keeps the snapshot and notifies nobody', async () => {
    const l = listen();
    await poll();
    const first = store.getSnapshot();
    const callsAfterFirst = l.calls;

    await poll();
    await poll();

    expect(fetches).toBeGreaterThanOrEqual(3);
    expect(store.getSnapshot()).toBe(first);
    expect(l.calls).toBe(callsAfterFirst);
  });

  test('a change in ANY rendered field publishes: watchers, exitCode, completedAt, ports', async () => {
    const l = listen();
    await poll();
    const variants: Partial<ScriptProcessInfo>[] = [
      { watchers: [{ label: 'agent', since: '2026-09-30T10:01:00.000Z' }] },
      { status: 'done', exitCode: 0, completedAt: '2026-09-30T10:02:00.000Z' },
      { status: 'done', exitCode: 1, completedAt: '2026-09-30T10:02:00.000Z' },
      { ports: [5173, 5174] },
    ];
    for (const v of variants) {
      const before = store.getSnapshot();
      const calls = l.calls;
      answer = [script(v)];
      await poll();
      expect(store.getSnapshot()).not.toBe(before);
      expect(l.calls).toBe(calls + 1);
    }
  });

  test('a WS push equal to what is shown publishes nothing either', async () => {
    const l = listen();
    await poll();
    const shown = store.getSnapshot();
    const calls = l.calls;
    store.handleWSUpdate(JSON.parse(JSON.stringify(shown)));
    expect(store.getSnapshot()).toBe(shown);
    expect(l.calls).toBe(calls);
  });
});

describe('poll interval', () => {
  test('one consumer leaving the WS channel does not drop the others to the 3 s poll', () => {
    listen();
    store.markVisible(true);
    cleanups.push(() => store.markVisible(false));
    // Two project sidebars hold the channel.
    store.setWSConnected(true);
    store.setWSConnected(true);
    expect(store.pollIntervalMs()).toBe(300_000);

    // One unmounts: the other is still connected.
    store.setWSConnected(false);
    expect(store.pollIntervalMs()).toBe(300_000);

    // The last one leaves: now nobody gets pushes, and the poll tightens.
    store.setWSConnected(false);
    expect(store.pollIntervalMs()).toBe(3_000);
  });

  test('on the WS channel only a consumer that draws ports keeps the 15 s poll: the frame does not carry them', () => {
    listen();
    store.setWSConnected(true);
    cleanups.push(() => store.setWSConnected(false));
    expect(store.pollIntervalMs()).toBe(300_000);

    store.markPorts(true);
    expect(store.pollIntervalMs()).toBe(15_000);

    store.markPorts(false);
    expect(store.pollIntervalMs()).toBe(300_000);
  });
});

describe('what the poll costs the server', () => {
  test('ports are asked for only while a consumer that draws them is mounted', async () => {
    listen();
    await poll();
    expect(asked.at(-1)).toBe('/api/scripts');

    // The Processes panel opens: it gets its ports at once, and so does every poll after.
    asked = [];
    store.markPorts(true);
    await poll();
    expect(asked[0]).toBe('/api/scripts?ports=1');
    expect(asked.at(-1)).toBe('/api/scripts?ports=1');

    // It closes: back to the sidebars' poll, which costs no lsof.
    store.markPorts(false);
    await poll();
    expect(asked.at(-1)).toBe('/api/scripts');
  });

  test('with the panel open, only a command that was not running before is asked its port', async () => {
    answer = [script(), script({ processId: 'agent', ports: [] })];
    listen();
    store.markPorts(true);
    cleanups.push(() => store.markPorts(false));
    await poll();
    asked = [];
    const frame = (...rows: ScriptProcessInfo[]) => rows.map((r) => ({ ...r, ports: [] }));
    const portsOf = (id: string) => store.getSnapshot().find((s) => s.processId === id)?.ports;

    // Agents at work: frames come all the time, and a plain command never has a port.
    for (let i = 0; i < 5; i++) store.handleWSUpdate(frame(script({ output: [String(i)] } as Partial<ScriptProcessInfo>), script({ processId: 'agent' })));
    store.handleWSUpdate(frame(script(), script({ processId: 'agent', status: 'done', exitCode: 0 })));
    await new Promise((r) => setTimeout(r, 5));
    expect(asked).toEqual([]);
    expect(portsOf('p1')).toEqual([5173]);

    // A server starts: its port is read at once, one time.
    answer = [script(), script({ processId: 'new', ports: [8080] })];
    store.handleWSUpdate(frame(script(), script({ processId: 'new' })));
    store.handleWSUpdate(frame(script(), script({ processId: 'new' })));
    await poll();
    expect(portsOf('new')).toEqual([8080]);
    expect(asked.filter((a) => a === '/api/scripts?ports=1').length).toBeLessThanOrEqual(2);
  });

  test('a command that starts while a read is in flight is read after it', async () => {
    listen();
    store.markPorts(true);
    cleanups.push(() => store.markPorts(false));
    await poll();
    const reading = store.fetchScripts();
    answer = [script(), script({ processId: 'late', ports: [9090] })];
    asked = [];
    store.handleWSUpdate([script({ ports: [] }), script({ processId: 'late', ports: [] })]);
    await reading;
    await new Promise((r) => setTimeout(r, 5));
    expect(asked).toEqual(['/api/scripts?ports=1']);
    expect(store.getSnapshot().find((s) => s.processId === 'late')?.ports).toEqual([9090]);
  });

  test('a hidden page arms no poll, and coming back fetches at once', async () => {
    let visible = false;
    let armed = 0;
    let onChange: () => void = () => {};
    store.setVisibility({
      isVisible: () => visible,
      subscribe: (listener) => { onChange = listener; return () => {}; },
      setInterval: () => { armed++; return armed; },
      clearInterval: () => {},
    });
    cleanups.push(() => store.setVisibility(null));
    listen();
    await poll();
    expect(armed).toBe(0);

    const before = fetches;
    visible = true;
    onChange();
    await poll();
    // The refresh on return, then the poll's own; and the poll is armed.
    expect(fetches).toBeGreaterThanOrEqual(before + 2);
    expect(armed).toBe(1);
  });
});
