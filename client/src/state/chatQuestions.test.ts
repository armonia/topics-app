/**
 * The count behind the questions' chip: none, one, many, stopped, mixed, and
 * the sum a closed project says for the chats inside it.
 * @covers OPENQ-11
 */
import { describe, expect, test } from 'bun:test';
import type { AttentionSnapshot } from '../../../shared/attention';
import type { Topic } from '../types';
import { projectChatIds, spaceChatIds } from './attentionRollups';
import { DEFAULT_SPACE_ID, type Pane } from './pane/types';
import { beyondQuestions, questionsByChat, sumQuestions } from './chatQuestions';

const ask = (topicId: string) => ({ question: { topicId } });
const waits = (subject: string, over: Partial<AttentionSnapshot> = {}): [string, AttentionSnapshot] => [subject, {
  subject, state: 'needs-you', reason: 'question', outcome: null, detail: null, since: '', epoch: 1, seenEpoch: 0,
  lit: true, unread: 0, turnUnseen: false, lastTurnAt: null, background: [], ...over,
}];
const live = (id: string) => id !== 'archived';
const topic = (id: string, over: Partial<Topic> = {}) => ({ id, name: id, archived: false, projectPath: '/p', ...over }) as Topic;

describe('questionsByChat', () => {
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

describe('closed containers', () => {
  const topics = { a: topic('a'), b: topic('b'), old: topic('old', { archived: true }), other: topic('other', { projectPath: '/q' }), solo: topic('solo', { projectPath: null as never }) };

  test('a closed project adds its children up and leads with the chat whose agent is stopped', () => {
    const by = questionsByChat([ask('a'), ask('a'), ask('other')], new Map([waits('topic:b')]), live, []);
    expect(sumQuestions(by, projectChatIds('/p', topics))).toEqual({ open: 2, blocking: 1, chats: ['b', 'a'] });
  });

  test('a closed group counts its chats and those of its projects, each once', () => {
    const panes = {
      p1: { id: 'p1', type: 'project', projectPath: '/p' }, c1: { id: 'c1', type: 'chat', topicId: 'a' }, c2: { id: 'c2', type: 'chat', topicId: 'solo' },
    } as unknown as Record<string, Pane>;
    expect(spaceChatIds(DEFAULT_SPACE_ID, panes, {}, topics).sort()).toEqual(['a', 'b', 'solo']);
  });
});

test('the number beside the chip does not repeat the question, and keeps the messages', () => {
  expect(beyondQuestions(1, { open: 0, blocking: 1 })).toBe(0);
  expect(beyondQuestions(3, { open: 0, blocking: 1 })).toBe(3);
  expect(beyondQuestions(1, { open: 2, blocking: 0 })).toBe(1);
});
