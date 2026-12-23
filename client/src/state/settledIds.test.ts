/**
 * A streamed chunk must not make the chat read its settled rows again.
 *
 * The waiting line (`useChatCardIds`) and the sub-agents strip
 * (`useSubagentResultIds`) look for ids in the transcript, and they are awake for
 * every flush of the reply. Real socket frames through the real `useChat`; what
 * is counted is how many times a SETTLED row's tools or blocks are read.
 *
 * @covers STREAMB-02
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as React from 'react';
import { chat, mountBoth, restoreGlobals, setUp, tearDown } from '../test/chatPaneHarness';
import { mount } from '../test/reactHarness';
import { useSubagentResultIds } from '../components/Chat/subagentResult';
import type { ChatMessage } from '../types';
import { useChatCardIds } from './chatCards';
import { getSessionMessagesFromStore, updateMessages } from './messageStore';

beforeEach(setUp);
afterEach(tearDown);
afterAll(restoreGlobals);

let reads = 0;
function counted(row: ChatMessage): ChatMessage {
  const { toolCalls, blocks } = row;
  Object.defineProperty(row, 'toolCalls', { enumerable: true, get: () => { reads++; return toolCalls; } });
  Object.defineProperty(row, 'blocks', { enumerable: true, get: () => { reads++; return blocks; } });
  return row;
}

const TS = '2026-12-01T09:00:00.000Z';
const createCard = (taskId: string) => ({
  id: `call-${taskId}`, name: 'mcp__topics__create_task', args: { title: 'x' }, status: 'success', result: `created task ${taskId} [todo]: x`,
});
const plain = (i: number): ChatMessage => ({
  id: `row-${i}`, role: 'assistant', content: '', timestamp: TS,
  toolCalls: [{ id: `tc-${i}`, name: 'Bash', args: { command: 'ls' }, status: 'success', result: 'ok' }],
} as unknown as ChatMessage);
const opener = (i: number, taskId: string): ChatMessage => ({ ...plain(i), toolCalls: [createCard(taskId)] } as unknown as ChatMessage);
const result = (i: number, agentId: string): ChatMessage => ({
  ...plain(i), role: 'user', toolCalls: undefined,
  blocks: [{ kind: 'subagent-result', results: [{ agentId, name: 'scout', turn: 1, status: 'completed', partial: false, text: 'done' }] }],
} as unknown as ChatMessage);

function openChat(settled: ChatMessage[]) {
  const app = mountBoth();
  updateMessages((prev) => ({ ...prev, [chat.sk]: settled }));
  const seen = { cards: new Set() as ReadonlySet<string>, agents: new Set() as ReadonlySet<string> };
  const readers = mount(React.createElement(function Readers(): null {
    seen.cards = useChatCardIds(chat.sk);
    seen.agents = useSubagentResultIds(chat.sk);
    return null;
  }));
  const frame = (f: Record<string, unknown>) => app.ws({ sessionKey: chat.sk, topicId: chat.topic.id, ...f });
  frame({ type: 'stream:start', messageId: 'live' });
  frame({ type: 'stream:content_chunk', content: 'tick' });
  return { frame, seen, close: () => { readers.unmount(); app.unmount(); } };
}

const readsPerBurst = (rows: number): number => {
  const { frame, close } = openChat(Array.from({ length: rows }, (_, i) => counted(plain(i))));
  reads = 0;
  for (let k = 0; k < 10; k++) frame({ type: 'stream:content_chunk', content: 'tick' });
  expect(getSessionMessagesFromStore(chat.sk).at(-1)?.content).toBe('tick'.repeat(11));
  close();
  return reads;
};

describe('the readers of a transcript while a reply streams', () => {
  test('ten chunks read no settled row, in a short chat and in a long one', () => {
    expect(readsPerBurst(6)).toBe(0);
    expect(readsPerBurst(500)).toBe(0);
  });

  test('the cards and the results of the settled rows are still known during the stream', () => {
    const { frame, seen, close } = openChat([opener(0, 'aaaaaa-1'), result(1, 'child-1'), plain(2)]);
    frame({ type: 'stream:content_chunk', content: 'tick' });
    expect([...seen.cards]).toEqual(['aaaaaa-1']);
    expect([...seen.agents]).toEqual(['child-1']);
    close();
  });

  test('a card opened by the turn in flight is known as soon as its tool answers', () => {
    const { frame, seen, close } = openChat([opener(0, 'aaaaaa-1'), plain(1)]);
    frame({ type: 'stream:tool_call', toolCall: { id: 'T', name: 'mcp__topics__create_task', args: { title: 'x' }, status: 'running' } });
    expect([...seen.cards]).toEqual(['aaaaaa-1']);
    frame({ type: 'stream:tool_result', toolCallId: 'T', status: 'success', result: 'created task bbbbbb-2 [todo]: x' });
    expect([...seen.cards]).toEqual(['aaaaaa-1', 'bbbbbb-2']);
    close();
  });

  test('a settled row that changes above the live one is read again', () => {
    const { frame, seen, close } = openChat([plain(0), plain(1)]);
    updateMessages((prev) => ({ ...prev, [chat.sk]: prev[chat.sk]!.map((m, i) => (i === 0 ? opener(0, 'cccccc-3') : m)) }));
    frame({ type: 'stream:content_chunk', content: 'tick' });
    expect([...seen.cards]).toEqual(['cccccc-3']);
    close();
  });
});
