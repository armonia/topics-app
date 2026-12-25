/**
 * @covers CLIENT-SILENT-ERR-01
 * A history answer that says 200 and carries no message list used to reach the
 * red line under the composer as the engine's own TypeError ("reading
 * 'length'"). Card 63aea046.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import * as React from 'react';
import { mount } from '../test/reactHarness';
import { useChat } from './useChat';
import { __setQueueStorage } from '../state/chatQueue';

const g = globalThis as unknown as Record<string, unknown>;
const found = { window: g.window, fetch: g.fetch };
afterAll(() => {
  for (const [k, v] of Object.entries(found)) {
    if (v === undefined) delete g[k];
    else g[k] = v;
  }
});
const stored = new Map<string, string>();
const w = (g.window as Record<string, unknown> | undefined) ?? {};
w.localStorage ??= {
  get length() { return stored.size; },
  key: (i: number) => [...stored.keys()][i] ?? null,
  getItem: (k: string) => stored.get(k) ?? null,
  setItem: (k: string, v: string) => { stored.set(k, v); },
  removeItem: (k: string) => { stored.delete(k); },
  clear: () => { stored.clear(); },
};
w.addEventListener ??= () => {};
w.removeEventListener ??= () => {};
w.dispatchEvent ??= () => true;
g.window = w;

describe('a history answer without a message list', () => {
  for (const [label, body, shown] of [
    ['an empty object', {}, 'Failed to load history'],
    ['an error envelope', { error: 'session not found' }, 'session not found'],
    ['a count and no rows', { total: 3 }, 'Failed to load history'],
  ] as const) {
    test(`${label} shows a sentence, not a TypeError`, async () => {
      __setQueueStorage(null);
      g.fetch = async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
      const box: { current: ReturnType<typeof useChat> | null } = { current: null };
      function Probe(): null {
        const live = useChat();
        React.useEffect(() => { box.current = live; });
        return null;
      }
      const harness = mount(React.createElement(Probe));
      const key = `topic:history-no-list-${label.replaceAll(' ', '-')}`;
      try {
        await box.current!.loadHistory(key);
        for (let i = 0; i < 4; i++) await new Promise<void>((r) => setTimeout(r, 0));
        expect(box.current!.error[key]).toBe(shown);
      } finally {
        harness.unmount();
      }
    });
  }
});
