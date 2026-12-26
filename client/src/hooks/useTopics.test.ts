/** @covers RUNTIME-20 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../test/reactHarness';
import { topicsApi } from '../lib/api';
import type { Topic } from '../types';
import { useTopics } from './useTopics';

type Answer = Awaited<ReturnType<typeof topicsApi.getAll>>;
const real = { getAll: topicsApi.getAll, getArchived: topicsApi.getArchived };
let answers: Array<(a: Answer) => void> = [];

beforeEach(() => {
  answers = [];
  topicsApi.getAll = () => new Promise((resolve) => { answers.push(resolve); });
  topicsApi.getArchived = async () => ({ topics: {} }) as Answer;
});
afterEach(() => { Object.assign(topicsApi, real); });

const listWith = (over: Partial<Topic>) =>
  ({ topics: { kid: { id: 'kid', name: 'Kid', sessionKey: 's-kid', ...over } } }) as unknown as Answer;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

test('the boot reading that answers after a newer one does not undo it', async () => {
  const renders: Array<ReturnType<typeof useTopics>> = [];
  const keep = (value: ReturnType<typeof useTopics>) => { renders.push(value); };
  const seen = () => renders[renders.length - 1]!;
  function Probe(): null {
    keep(useTopics());
    return null;
  }
  const h = mount(createElement(Probe));
  void seen().loadTopics();
  expect(answers.length).toBe(2);

  answers[1]!(listWith({ adoptedBy: 's-mother' }));
  await settle();
  expect(seen().topics.kid?.adoptedBy).toBe('s-mother');

  answers[0]!(listWith({}));
  await settle();
  expect(seen().topics.kid?.adoptedBy).toBe('s-mother');
  h.unmount();
});
