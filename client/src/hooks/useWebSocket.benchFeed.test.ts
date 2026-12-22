/**
 * The streaming bench delivers its bursts inside the page. The number is only
 * worth something if those frames take the client's real way in, so the real
 * `useWebSocket` receives them here, on a socket the hook opened itself.
 *
 * @covers STREAMB-03
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as React from 'react';
import { mount } from '../test/reactHarness';
import type { WSMessage } from '../types';
import { installFeed, type BurstFeed } from '../../../tests/e2e/helpers/bench-streaming-feed';
import { useWebSocket } from './useWebSocket';

const g = globalThis as unknown as Record<string, unknown>;
const NAMES = ['window', 'document', 'WebSocket', 'setInterval'] as const;
const saved = new Map<string, unknown>();
let sockets: PageSocket[] = [];

/** A socket as the page has it: `onmessage` is a listener of its `message` event. */
class PageSocket extends EventTarget {
  static readonly OPEN = 1;
  readonly OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  constructor(readonly url: string) { super(); sockets.push(this); }
  set onmessage(fn: (e: Event) => void) { this.addEventListener('message', fn); }
  send(): void {}
  close(): void {}
  open(): void { this.readyState = 1; this.onopen?.(); }
}

beforeEach(() => {
  sockets = [];
  for (const name of NAMES) saved.set(name, g[name]);
  const target = { addEventListener: () => {}, removeEventListener: () => {} };
  g.window = { ...target, location: { protocol: 'http:', host: '127.0.0.1:3333' }, WebSocket: PageSocket };
  g.document = { ...target, hidden: false, hasFocus: () => true };
  g.setInterval = () => 0;
  installFeed();
  g.WebSocket = window.WebSocket;
});

afterEach(() => {
  for (const [name, value] of saved) { if (value === undefined) delete g[name]; else g[name] = value; }
});

const burst = (over: Partial<BurstFeed>): BurstFeed =>
  ({ mode: 'text', sessionKey: 'topic:a', topicId: 'a', toolCallId: 'T', token: 'tick', first: 1, count: 3, ...over });

/** Runs one burst; a `task` entry marks that the page got its turn back after a frame. */
async function deliver(o: BurstFeed): Promise<{ frames: WSMessage[]; order: string[] }> {
  const frames: WSMessage[] = [];
  const order: string[] = [];
  const app = mount(React.createElement(function App(): null {
    const { onMessage } = useWebSocket();
    React.useEffect(() => onMessage((m: WSMessage) => {
      frames.push(m);
      order.push('frame');
      queueMicrotask(() => order.push('task'));
    }), [onMessage]);
    return null;
  }));
  sockets[0]!.open();
  window.__benchFeed!(o);
  while (frames.length < o.count) await new Promise((r) => setTimeout(r, 1));
  app.unmount();
  return { frames, order };
}

test('a text burst reaches the handlers through the real receive path, one frame per task', async () => {
  const { frames, order } = await deliver(burst({}));
  expect(frames).toEqual(Array(3).fill({ type: 'stream:content_chunk', sessionKey: 'topic:a', topicId: 'a', content: 'tick' }));
  expect(order).toEqual(['frame', 'task', 'frame', 'task', 'frame', 'task']);
});

test('a tool burst counts on from the previous one, marker on the last line', async () => {
  const { frames } = await deliver(burst({ mode: 'tool', first: 1001, count: 2 }));
  const outputs = frames.map((f) => (f as { partialResult?: string }).partialResult ?? '');
  expect(outputs[1]).toBe(
    '  1001 · resolved dependency and wrote the artefact\n  1002 · resolved dependency and wrote the artefact\n[k=001002]',
  );
  expect(frames[0]).toMatchObject({ type: 'stream:tool_update', toolCallId: 'T' });
});

test('a long tool output keeps its last 200 lines', async () => {
  const { frames } = await deliver(burst({ mode: 'tool', count: 205 }));
  const lines = (frames.at(-1) as { partialResult?: string }).partialResult!.split('\n');
  expect(lines).toHaveLength(201);
  expect(lines[0]).toStartWith('  6 · ');
  expect(lines.at(-1)).toBe('[k=000205]');
});

test('no open socket is an error, not a burst of nothing', () => {
  expect(() => window.__benchFeed!(burst({}))).toThrow('no open socket');
});
