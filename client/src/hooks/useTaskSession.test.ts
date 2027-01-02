/** @covers ARCHIVE-BOOT-01 */
import { afterEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../test/reactHarness';
import { TopicsProvider } from '../contexts/TopicsContext';
import { __resetSessionPeersForTest } from '../state/sessionPeers';
import type { Topic } from '../types';
import { useTaskSessionResolver, type TaskSessionResolver } from './useTaskSession';

afterEach(() => { __resetSessionPeersForTest(); });

test('the chat of a card is over only when the server says so, not when this window does not hold it', () => {
  __resetSessionPeersForTest({ 't:closed': { name: 'Worker', archived: true, topicId: 'closed' }, 't:deleted': null });
  let resolve: TaskSessionResolver = () => 'never';
  const keep = (next: TaskSessionResolver) => { resolve = next; };
  function Probe(): null { keep(useTaskSessionResolver()); return null; }
  const topics = { live: { id: 'live', sessionKey: 'topic:live', name: 'Live' } } as unknown as Record<string, Topic>;
  const h = mount(createElement(TopicsProvider, { topics, terminalSessions: [], children: createElement(Probe) }));
  expect(['live', 'closed', 'deleted', 'not-asked-yet', null].map((id) => resolve(id))).toEqual(['alive', 'alive', 'gone', 'unknown', 'never']);
  h.unmount();
});
