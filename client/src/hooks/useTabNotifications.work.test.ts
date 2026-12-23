/**
 * THE BELL COPIES NO TOPIC LIST PER QUESTION.
 *
 * With an open question in 50 chats, a topic change listed every topic of the
 * window 50 times to find the chats by id: the first allocation of an idle page.
 * How often the whole map is listed must not depend on how many questions wait.
 *
 * @covers ATTN-COST-01
 */
import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../test/reactHarness';
import { TopicsProvider } from '../contexts/TopicsContext';
import { setChatOpenQuestions } from '../state/openQuestionsAll';
import type { Topic } from '../types';
import { TabNotificationProvider } from './useTabNotifications';

const listed = Object.values;
const asked = Array.from({ length: 50 }, (_, i) => `t${i * 20}`);
afterEach(() => { Object.values = listed; for (const id of asked) setChatOpenQuestions(id, []); });

const NO_TERMINALS: never[] = [];

function listings(): number {
  const topics: Record<string, Topic> = {};
  for (let i = 0; i < 2_000; i++) topics[`t${i}`] = { id: `t${i}`, name: `t${i}`, sessionKey: `topic:t${i}`, archived: false } as Topic;
  let n = 0;
  Object.values = ((o: object) => { if (o === topics) n++; return listed(o); }) as typeof Object.values;
  const h = mount(createElement(TopicsProvider, { topics, terminalSessions: NO_TERMINALS, children: createElement(TabNotificationProvider, null, null) }));
  Object.values = listed;
  h.unmount();
  return n;
}

test('fifty open questions list the topics no more often than none', () => {
  const none = listings();
  for (const topicId of asked) setChatOpenQuestions(topicId, [{ id: `q-${topicId}`, topicId, question: '?', options: [], createdAt: '2026-12-23T07:00:00.000Z' }]);
  expect(listings()).toBe(none);
});
