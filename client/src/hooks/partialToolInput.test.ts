/**
 * A call whose arguments are still being written redraws its turn a few times
 * a second, not at every piece, and ends on the complete arguments. Driven
 * through the REAL hook and the real store, where each publish is one redraw
 * of the open chat.
 *
 * @covers CHAT-PERF-03
 */
import { afterAll, describe, expect, jest, test } from 'bun:test';
import * as React from 'react';
import { mount } from '../test/reactHarness';
import { getSessionMessagesFromStore, subscribeSession, updateMessages } from '../state/messageStore';
import type { ToolCall, WSMessage } from '../types';
import { PARTIAL_INPUT_MS } from './partialToolInput';
import { useChat } from './useChat';

const g = globalThis as unknown as Record<string, unknown>;
const found = { window: g.window, requestAnimationFrame: g.requestAnimationFrame, cancelAnimationFrame: g.cancelAnimationFrame };
afterAll(() => {
  for (const [k, v] of Object.entries(found)) { if (v === undefined) delete g[k]; else g[k] = v; }
});
const w = (g.window as Record<string, unknown> | undefined) ?? {};
w.localStorage ??= { length: 0, key: () => null, getItem: () => null, setItem: () => {}, removeItem: () => {}, clear: () => {} };
w.addEventListener ??= () => {};
w.removeEventListener ??= () => {};
w.dispatchEvent ??= () => true;
g.window = w;
g.requestAnimationFrame ??= () => 1;
g.cancelAnimationFrame ??= () => {};

function open(sessionKey: string) {
  const box: { current: ReturnType<typeof useChat> | null } = { current: null };
  function Probe(): null {
    const live = useChat();
    React.useEffect(() => { box.current = live; });
    return null;
  }
  const harness = mount(React.createElement(Probe));
  const ws = (frame: Record<string, unknown>) => box.current!.onWSMessage({ sessionKey, ...frame } as unknown as WSMessage);
  ws({ type: 'stream:start', messageId: 'm1' });
  let redraws = 0;
  const off = subscribeSession(sessionKey, () => { redraws++; });
  return {
    ws,
    call: (toolCall: Record<string, unknown>) => ws({ type: 'stream:tool_call', messageId: 'm1', toolCall: { id: 't1', name: 'Edit', ...toolCall } }),
    end: () => ws({ type: 'stream:end', messageId: 'm1' }),
    calls: () => getSessionMessagesFromStore(sessionKey).at(-1)?.toolCalls ?? [],
    redraws: () => redraws,
    close: () => { off(); harness.unmount(); },
  };
}

/** The bubble as a history read brings it, with these calls. */
function replaceCalls(sessionKey: string, toolCalls: ToolCall[]): void {
  updateMessages((prev) => ({
    ...prev,
    [sessionKey]: (prev[sessionKey] ?? []).map((m) => ({ ...m, toolCalls, blocks: toolCalls.map((toolCall) => ({ kind: 'tool' as const, toolCall })) })),
  }));
}

describe('partial tool arguments', () => {
  test('ninety pieces in a burst redraw the chat a handful of times, and the last word is the complete call', () => {
    jest.useFakeTimers();
    const chat = open('topic:partial-burst');
    try {
      chat.call({ status: 'pending', args: {} });
      for (let i = 1; i <= 90; i++) chat.call({ status: 'pending', inputStreaming: true, args: { text: 'x'.repeat(i) } });
      expect(chat.redraws()).toBe(2);

      jest.advanceTimersByTime(PARTIAL_INPUT_MS);
      expect(chat.calls()[0]?.args).toEqual({ text: 'x'.repeat(90) });
      expect(chat.redraws()).toBe(3);

      chat.call({ status: 'pending', inputStreaming: true, args: { text: 'stale' } });
      chat.call({ status: 'running', inputStreaming: false, args: { text: 'whole' } });
      jest.advanceTimersByTime(PARTIAL_INPUT_MS * 3);
      expect(chat.calls()[0]).toMatchObject({ status: 'running', args: { text: 'whole' } });
      expect(chat.redraws()).toBe(4);
    } finally { chat.close(); jest.useRealTimers(); }
  });

  test('a turn that ends with arguments still waiting shows the last of them, and nothing stays armed', () => {
    for (const close of [{ type: 'stream:end' }, { type: 'stream:end', reason: 'user_abort', stopped: true }, { type: 'stream:error', error: 'gone' }]) {
      jest.useFakeTimers();
      const chat = open(`topic:partial-${close.type}-${'reason' in close}`);
      try {
        for (const n of [1, 2, 3]) chat.call({ status: 'running', inputStreaming: true, args: { n } });
        expect(chat.calls()[0]?.args).toEqual({ n: 1 });
        chat.ws(close);
        jest.advanceTimersByTime(PARTIAL_INPUT_MS);
        expect(chat.calls()[0]?.args).toEqual({ n: 3 });
        const settled = chat.redraws();
        jest.advanceTimersByTime(PARTIAL_INPUT_MS * 10);
        expect(chat.redraws()).toBe(settled);
      } finally { chat.close(); jest.useRealTimers(); }
    }
  });

  test('two calls written together each keep their own arguments', () => {
    jest.useFakeTimers();
    const chat = open('topic:partial-two');
    try {
      for (const id of ['a', 'b']) for (const n of [1, 2]) chat.call({ id, status: 'pending', inputStreaming: true, args: { n: `${id}${n}` } });
      jest.advanceTimersByTime(PARTIAL_INPUT_MS);
      expect(chat.calls().map((c) => c.args)).toEqual([{ n: 'a2' }, { n: 'b2' }]);
    } finally { chat.close(); jest.useRealTimers(); }
  });

  // A history read in flight replaces the bubble with what the server held a moment before.
  for (const [what, rows] of [['without the row', []], ['with its first empty form', [{ id: 't1', name: 'Edit', status: 'pending', args: {} }]]] as const) {
    test(`a bubble replaced ${what} shows the arguments at the next draw`, () => {
      jest.useFakeTimers();
      const key = `topic:partial-history-${rows.length}`;
      const chat = open(key);
      try {
        chat.call({ status: 'pending', inputStreaming: true, args: { n: 1 } });
        replaceCalls(key, rows as unknown as ToolCall[]);
        for (const n of [2, 3]) chat.call({ status: 'pending', inputStreaming: true, args: { n } });
        jest.advanceTimersByTime(PARTIAL_INPUT_MS);
        expect(chat.calls().map((c) => c.args)).toEqual([{ n: 3 }]);
      } finally { chat.close(); jest.useRealTimers(); }
    });
  }

  test('held arguments never bring back a row in a turn that is over, nor undo a call that ran', () => {
    jest.useFakeTimers();
    const over = open('topic:partial-over');
    const ran = open('topic:partial-ran');
    try {
      for (const chat of [over, ran]) for (const n of [1, 2]) chat.call({ status: 'pending', inputStreaming: true, args: { n } });
      over.end();
      replaceCalls('topic:partial-over', []);
      replaceCalls('topic:partial-ran', [{ id: 't1', name: 'Edit', status: 'success', args: { n: 'whole' } } as unknown as ToolCall]);
      jest.advanceTimersByTime(PARTIAL_INPUT_MS * 2);
      expect(over.calls()).toEqual([]);
      expect(ran.calls()[0]?.args).toEqual({ n: 'whole' });
    } finally { over.close(); ran.close(); jest.useRealTimers(); }
  });
});
