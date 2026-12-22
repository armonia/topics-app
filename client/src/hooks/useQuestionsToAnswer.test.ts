/**
 * An answer given while the agent works waits in the queue: the question leaves
 * the deck and the bell at once, and comes back if the message never leaves.
 * @covers OPENQ-09
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createElement, useEffect } from 'react';
import { mount } from '../test/reactHarness';
import { answerOpenQuestion, openQuestionAnswerText } from '../lib/openQuestionAnswer';
import { __setQueueStorage, claimBatch, enqueueTurn, getQueue, releaseClaim, removeTurn, requeueFront } from '../state/chatQueue';
import type { OpenQuestion } from '../types';
import { useQuestionsToAnswer } from './useQuestionsToAnswer';

const SK = 'topic:to-answer';
const q = (id: string, question: string): OpenQuestion => ({ id: `${id}-0000-4000-8000-000000000000`, topicId: 't1', question, options: [], createdAt: '2026-12-22T10:00:00.000Z' });
const first = q('aaaaaaaa', 'What on the 29th?');
const second = q('bbbbbbbb', 'Which room?');
const asked = [first, second].map((question) => ({ question, sessionKey: SK }));

let shown: string[] = [];
let view: ReturnType<typeof mount>;
const read = () => { view.rerender(); return shown; };

beforeEach(() => {
  const map = new Map<string, string>();
  __setQueueStorage({ getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); }, removeItem: (k) => { map.delete(k); } });
  const Probe = (): null => {
    const left = useQuestionsToAnswer(asked);
    useEffect(() => { shown = left.map((a) => a.question.id); });
    return null;
  };
  view = mount(createElement(Probe));
});
afterEach(() => { view.unmount(); __setQueueStorage(null); });

describe('questions whose answer waits in the queue', () => {
  test('hidden while queued and while the queue is sending, no gap in between', () => {
    expect(read()).toEqual([first.id, second.id]);
    enqueueTurn(SK, openQuestionAnswerText(first, 'theory'));
    expect(read()).toEqual([second.id]);
    const batch = claimBatch(SK, 'me');
    expect(getQueue(SK)).toEqual([]);
    expect(read()).toEqual([second.id]);
    // The send failed: back in the queue, still hidden.
    requeueFront(SK, batch);
    releaseClaim(SK, 'me');
    expect(read()).toEqual([second.id]);
  });

  test('back on the deck when the person takes the message out of the queue', () => {
    const item = enqueueTurn(SK, openQuestionAnswerText(first, 'theory'))!;
    expect(read()).toEqual([second.id]);
    removeTurn(SK, item.id);
    expect(read()).toEqual([first.id, second.id]);
  });
});

describe('answerOpenQuestion', () => {
  test('sends the answer and nothing else: no request of its own closes the question', async () => {
    const real = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: unknown) => { calls.push(String(url)); return new Response('{}'); }) as unknown as typeof fetch;
    try {
      const sent: string[] = [];
      expect(await answerOpenQuestion(first, SK, 'theory', async (_sk, text) => { sent.push(text); return true; })).toBe(true);
      expect(await answerOpenQuestion(first, SK, 'theory', async () => false)).toBe(false);
      expect(sent).toEqual([openQuestionAnswerText(first, 'theory')]);
      expect(calls).toEqual([]);
    } finally { globalThis.fetch = real; }
  });
});
