import { afterEach, describe, expect, test } from 'bun:test';
import { createElement, useEffect } from 'react';
import { mount } from '../test/reactHarness';
import { openQuestionApi } from '../lib/api';
import type { ChatMessage, OpenQuestion, ToolCall, WSMessage } from '../types';
import { useOpenQuestions } from './useOpenQuestions';
import { loadAllOpenQuestions, readAllOpenQuestions, setChatOpenQuestions } from '../state/openQuestionsAll';
import { toolUpdatePatch, withToolUpdate, type ToolUpdateEvent } from './toolUpdatePatch';
import { patchToolCallInMessages } from './heldToolFacts';
import { dispatchLifecycle } from '../lib/wsFrameBus';
import { findDeckAsk, findPendingAsk } from '../state/pendingAsk';

/**
 * A QUESTION WITHDRAWN ON THE SERVER LEAVES THE SCREEN WITHOUT A RELOAD.
 *
 * Card 553cbd7d. A question whose asking turn was gone got its answer as a
 * message (`answerRelay` queued, then sent), and the agent then withdrew the
 * questions it had pinned. The server ended with the row closed and no open
 * question, yet the chat still showed one until a reload.
 *
 * The chat row closes on its frames. The pinned box did not: its first read
 * (`GET /topics/:id/open-questions`, and the bell's `GET /open-questions`)
 * was answered with the list as it was BEFORE the withdrawal, and when that
 * answer landed after the `open-questions:updated` frame it overwrote the empty
 * list with the stale one. Nothing reads it again until the chat is reopened.
 *
 * @covers OPENQ-08
 */

type Handler = (msg: WSMessage) => void;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const pinned: OpenQuestion = {
  id: 'oq1', topicId: 't1', question: 'Which road?', options: [{ label: 'A' }, { label: 'B' }], createdAt: '2026-12-20T10:00:00.000Z',
};

const originalList = openQuestionApi.list;
const originalListAll = openQuestionApi.listAll;
afterEach(() => {
  openQuestionApi.list = originalList;
  openQuestionApi.listAll = originalListAll;
});

function socket() {
  const handlers = new Set<Handler>();
  return {
    onMessage: (h: Handler) => { handlers.add(h); return () => { handlers.delete(h); }; },
    emit: (msg: WSMessage) => { for (const h of handlers) h(msg); },
  };
}

/** One microtask round, so a resolved GET reaches its `.then`. */
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('the pinned box follows the frame, not a slower read', () => {
  test('a withdrawal frame that beats the first GET keeps the box empty', async () => {
    const read = deferred<{ questions: OpenQuestion[] }>();
    openQuestionApi.list = () => read.promise;
    const ws = socket();
    const box: { questions: OpenQuestion[] } = { questions: [] };
    const Probe = (): null => {
      const { questions } = useOpenQuestions('t1', ws.onMessage);
      useEffect(() => { box.questions = questions; });
      return null;
    };
    const h = mount(createElement(Probe));

    // The agent withdraws the question while the chat's first read is on the wire.
    ws.emit({ type: 'open-questions:updated', topicId: 't1', questions: [] } as WSMessage);
    expect(box.questions).toEqual([]);
    // The read answers with the list it saw before the withdrawal.
    read.resolve({ questions: [pinned] });
    await settle();
    h.rerender();
    expect(box.questions).toEqual([]);
    h.unmount();
  });

  test('without a frame the first GET still fills the box', async () => {
    openQuestionApi.list = async () => ({ questions: [pinned] });
    const ws = socket();
    const box: { questions: OpenQuestion[] } = { questions: [] };
    const Probe = (): null => {
      const { questions } = useOpenQuestions('t1', ws.onMessage);
      useEffect(() => { box.questions = questions; });
      return null;
    };
    const h = mount(createElement(Probe));
    await settle();
    h.rerender();
    expect(box.questions.map((q) => q.id)).toEqual(['oq1']);
    h.unmount();
  });

  test('the bell store keeps the frame of a chat over an older read of every chat', async () => {
    const read = deferred<{ questions: OpenQuestion[] }>();
    openQuestionApi.listAll = () => read.promise;
    const other: OpenQuestion = { ...pinned, id: 'oq2', topicId: 't2' };
    loadAllOpenQuestions();
    setChatOpenQuestions('t1', []);
    read.resolve({ questions: [pinned, other] });
    await settle();
    // The chat that had a frame keeps it; the other chat comes from the read.
    expect(readAllOpenQuestions().map((q) => q.id)).toEqual(['oq2']);
    setChatOpenQuestions('t2', []);
  });
});

describe('the whole sequence of card 553cbd7d, row and box together', () => {
  test('an answered question of a gone asker closes in the chat and in the pinned box', async () => {
    const read = deferred<{ questions: OpenQuestion[] }>();
    openQuestionApi.list = () => read.promise;
    const ws = socket();
    const asking: ToolCall = {
      id: 'toolu_ask', name: 'mcp__topics__ask_user_question', args: {}, status: 'waiting_for_input', askerGone: true,
      userInputSchema: { kind: 'questions', questions: [{ question: 'Which road?', header: 'Road', options: [{ label: 'A' }, { label: 'B' }] }] },
    };
    let messages: ChatMessage[] = [{
      id: 'm1', role: 'assistant', content: '', timestamp: '2026-12-20T10:00:00.000Z',
      toolCalls: [asking], blocks: [{ kind: 'tool', toolCall: asking }],
    }];
    expect(findDeckAsk(messages)?.toolCallId).toBe('toolu_ask');

    const box: { questions: OpenQuestion[] } = { questions: [] };
    const Probe = (): null => {
      const { questions } = useOpenQuestions('t1', ws.onMessage);
      useEffect(() => { box.questions = questions; });
      return null;
    };
    const h = mount(createElement(Probe));

    // The frames in the order the answer route and the relay send them.
    const answer = { kind: 'questions' as const, answers: { 'Which road?': 'A' }, submittedAt: '2026-12-20T10:01:00.000Z' };
    const frames: ToolUpdateEvent[] = [
      { toolCallId: 'toolu_ask', status: 'success', userResponse: answer, answerRelay: 'queued' },
      { toolCallId: 'toolu_ask', status: 'running', userResponse: answer },
      { toolCallId: 'toolu_ask', answerRelay: 'sent' },
    ];
    for (const f of frames) {
      const patch = toolUpdatePatch(f);
      if (patch) messages = patchToolCallInMessages(messages, 'toolu_ask', (tc) => withToolUpdate(tc, patch));
    }
    ws.emit({ type: 'open-questions:updated', topicId: 't1', questions: [] } as WSMessage);
    read.resolve({ questions: [pinned] });
    await settle();
    h.rerender();

    const row = messages[0].toolCalls![0];
    expect(row.status).toBe('success');
    expect(row.answerRelay).toBe('sent');
    expect(findPendingAsk(messages)).toBeNull();
    expect(findDeckAsk(messages)).toBeNull();
    expect(box.questions).toEqual([]);
    h.unmount();
  });
});

describe('a withdrawal lost with the socket is read again on the re-open', () => {
  test('the pinned box and the bell drop the question after a reconnect', async () => {
    let server: OpenQuestion[] = [pinned];
    openQuestionApi.list = (async () => ({ questions: server })) as typeof openQuestionApi.list;
    openQuestionApi.listAll = (async () => ({ questions: server })) as typeof openQuestionApi.listAll;
    const ws = socket();
    const box = { questions: [] as OpenQuestion[] };
    const Probe = () => {
      const { questions } = useOpenQuestions('t1', ws.onMessage);
      useEffect(() => { box.questions = questions; });
      return null;
    };
    const h = mount(createElement(Probe));
    loadAllOpenQuestions();
    await settle();
    h.rerender();
    expect(box.questions).toHaveLength(1);
    expect(readAllOpenQuestions()).toHaveLength(1);

    // The agent withdraws while the socket is down: no frame arrives.
    server = [];
    dispatchLifecycle('open');
    dispatchLifecycle('open');
    await settle();
    h.rerender();
    expect(box.questions).toEqual([]);
    h.unmount();
  });
});
