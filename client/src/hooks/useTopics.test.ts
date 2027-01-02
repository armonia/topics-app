/** @covers RUNTIME-20, CHAT-MOVE-02 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { createElement } from 'react';
import { mount } from '../test/reactHarness';
import { topicsApi } from '../lib/api';
import type { Topic } from '../types';
import { __resetTopicNeeds, useArchive } from '../state/topicNeeds';
import { useTopics } from './useTopics';

type Answer = Awaited<ReturnType<typeof topicsApi.getAll>>;
const real = { ...topicsApi };
let answers: Array<(a: Answer) => void> = [];

beforeEach(() => {
  answers = [];
  topicsApi.getAll = () => new Promise((resolve) => { answers.push(resolve); });
  topicsApi.getArchived = async () => ({ topics: {} }) as Answer;
  topicsApi.getArchiveSample = async () => ({ topics: {}, part: true }) as Answer;
  topicsApi.getNamed = async () => ({});
  __resetTopicNeeds();
});
afterEach(() => { Object.assign(topicsApi, real); });

const listWith = (over: Partial<Topic>) =>
  ({ topics: { kid: { id: 'kid', name: 'Kid', sessionKey: 's-kid', ...over } } }) as unknown as Answer;
const settle = () => new Promise((resolve) => { setTimeout(resolve, 0); });

function mountTopics() {
  const renders: Array<ReturnType<typeof useTopics>> = [];
  const keep = (value: ReturnType<typeof useTopics>) => { renders.push(value); };
  function Probe(): null {
    keep(useTopics());
    return null;
  }
  return { h: mount(createElement(Probe)), seen: () => renders[renders.length - 1]! };
}

test('the boot reading that answers after a newer one does not undo it', async () => {
  const { h, seen } = mountTopics();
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

test('a move announced while the list is being read is not undone by its answer', async () => {
  const { h, seen } = mountTopics();
  answers[0]!(listWith({}));
  await settle();

  void seen().loadTopics();
  seen().applyTopicFromWS({ ...seen().topics.kid!, adoptedBy: 's-mother' });
  await settle();
  answers[1]!(listWith({}));
  await settle();
  expect(seen().topics.kid?.adoptedBy).toBe('s-mother');

  // A reading asked for after the announcement is the newer one: it wins again.
  void seen().loadTopics();
  answers[2]!(listWith({ adoptedBy: 's-other' }));
  await settle();
  expect(seen().topics.kid?.adoptedBy).toBe('s-other');
  h.unmount();
});

test('a chat reopened by its move while the archive is being read stays in the column', async () => {
  let archive: (a: Answer) => void = () => {};
  topicsApi.getArchived = () => new Promise((resolve) => { archive = resolve; });
  const { h, seen } = mountTopics();
  answers[0]!({ topics: {} } as unknown as Answer);
  await settle();

  const search = mount(createElement(function Search(): null { useArchive(true); return null; }));
  seen().applyTopicFromWS(listWith({ archived: false }).topics.kid!);
  await settle();
  archive(listWith({ archived: true }));
  await settle();
  expect(seen().topics.kid?.archived).toBe(false);
  search.unmount();
  h.unmount();
});
