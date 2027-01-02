/**
 * The count behind the questions' chip: none, one, many, stopped, mixed, and
 * the sum a closed project says for the chats inside it.
 * @covers OPENQ-11
 */
import { describe, expect, test } from 'bun:test';
import type { AttentionSnapshot } from '../../../shared/attention';
import type { Topic } from '../types';
import { projectChatIds } from './attentionRollups';
import { beyondQuestions, questionsByChat, sumQuestions } from './chatQuestions';

const ask = (topicId: string) => ({ question: { topicId } });
const waits = (subject: string, over: Partial<AttentionSnapshot> = {}): [string, AttentionSnapshot] => [subject, {
  subject, state: 'needs-you', reason: 'question', outcome: null, detail: null, since: '', epoch: 1, seenEpoch: 0,
  lit: true, unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
}];
const live = (id: string) => id !== 'archived';
const topic = (id: string, over: Partial<Topic> = {}) => ({ id, name: id, archived: false, projectPath: '/p', ...over }) as Topic;

describe('questionsByChat', () => {
  test('a chat that waits for the person by name asks one thing, unless a question of its own says it', () => {
    const by = questionsByChat([ask('a'), ask('a')], new Map([waits('topic:s')]), live, [], ['a', 's', 'named', 'archived']);
    expect([...by]).toEqual([['s', { open: 0, blocking: 1 }], ['a', { open: 2, blocking: 0 }], ['named', { open: 1, blocking: 0 }]]);
  });

  test('no question: no chat', () => {
    expect(questionsByChat([], new Map(), live, []).size).toBe(0);
  });

  test('one, and twelve', () => {
    const by = questionsByChat([ask('a'), ...Array.from({ length: 12 }, () => ask('b'))], new Map(), live, []);
    expect(by.get('a')).toEqual({ open: 1, blocking: 0 });
    expect(by.get('b')).toEqual({ open: 12, blocking: 0 });
  });

  test('only the one that stops the agent; a permission, a plan and a review are not questions', () => {
    const rows = new Map([waits('topic:a'), waits('topic:b', { reason: 'permission' }), waits('topic:c', { reason: 'plan' }), waits('task:k', { reason: 'review' })]);
    expect([...questionsByChat([], rows, live, [{ id: 'k', assignedTopicId: 'd' }])]).toEqual([['a', { open: 0, blocking: 1 }]]);
  });

  test('mixed in one chat, and an archived chat never counts', () => {
    const by = questionsByChat([ask('a'), ask('a'), ask('archived')], new Map([waits('topic:a'), waits('topic:archived')]), live, []);
    expect([...by]).toEqual([['a', { open: 2, blocking: 1 }]]);
  });

  test('the agent of a card is stopped on the card: its chat says it', () => {
    const by = questionsByChat([], new Map([waits('task:k')]), live, [{ id: 'k', assignedTopicId: 'worker' }]);
    expect(by.get('worker')).toEqual({ open: 0, blocking: 1 });
  });
});

/** @covers KANBAN-ASK-WORKING-01 */
test('a question asked on a card while its agent goes on is one, not one more for the card it lights', () => {
  const pinned = { question: { topicId: 'worker', taskId: 'k', question: 'Warm or cool?' } };
  const cards = [{ id: 'k', assignedTopicId: 'worker' }];
  const lit = new Map([waits('task:k', { detail: 'Warm or cool?' })]);
  expect(questionsByChat([pinned], lit, live, cards).get('worker')).toEqual({ open: 1, blocking: 0 });
  // The same card stopped on something else has both.
  const stopped = new Map([waits('task:k', { detail: 'May I delete it?' })]);
  expect(questionsByChat([pinned], stopped, live, cards).get('worker')).toEqual({ open: 1, blocking: 1 });
});

describe('a project out of sight', () => {
  const topics = { a: topic('a'), b: topic('b'), old: topic('old', { archived: true }), other: topic('other', { projectPath: '/q' }), solo: topic('solo', { projectPath: null as never }) };

  test('its tab adds its children up and leads with the chat whose agent is stopped', () => {
    const by = questionsByChat([ask('a'), ask('a'), ask('other')], new Map([waits('topic:b')]), live, []);
    expect(sumQuestions(by, projectChatIds('/p', topics))).toEqual({ open: 2, blocking: 1, chats: ['b', 'a'] });
  });
});

test('the number beside the chip does not repeat the question, and keeps the messages', () => {
  expect(beyondQuestions(1, { open: 0, blocking: 1 })).toBe(0);
  expect(beyondQuestions(3, { open: 0, blocking: 1 })).toBe(3);
  expect(beyondQuestions(1, { open: 2, blocking: 0 })).toBe(1);
});
