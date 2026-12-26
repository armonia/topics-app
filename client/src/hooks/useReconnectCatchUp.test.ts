/** @covers RUNTIME-20 */
import { afterEach, beforeEach, expect, jest, test } from 'bun:test';
import { createElement } from 'react';
import { dispatchLifecycle } from '../lib/wsFrameBus';
import { mount } from '../test/reactHarness';
import { useReconnectCatchUp } from './useReconnectCatchUp';

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

// One test: the bus counts the opens of the whole page, and there is one first.
test('the first open reads the list again and nothing else; a re-open catches up on everything', () => {
  const done: string[] = [];
  const openPanelsRef = { current: ['t1'] };
  const topicsRef = { current: { t1: { sessionKey: 's1' } } };
  const drainQueue = () => { done.push('drain'); };
  const loadTopics = () => { done.push('topics'); };
  const loadHistory = (key: string) => { done.push(`history:${key}`); };
  function Probe(): null {
    useReconnectCatchUp({ drainQueue, loadTopics, loadHistory, openPanelsRef, topicsRef });
    return null;
  }
  const h = mount(createElement(Probe));

  dispatchLifecycle('open');
  expect(done, 'not on the first frames').toEqual([]);
  jest.advanceTimersByTime(3000);
  expect(done).toEqual(['topics']);

  done.length = 0;
  dispatchLifecycle('close');
  dispatchLifecycle('open');
  jest.advanceTimersByTime(3000);
  expect(done).toEqual(['drain', 'topics', 'history:s1']);
  h.unmount();
});
