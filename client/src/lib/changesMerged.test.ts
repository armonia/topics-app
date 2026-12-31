/** @covers CHAT-WORK-01 */
import { describe, expect, test } from 'bun:test';
import type { TopicChanges } from '../../../shared/topic-changes';
import { changesMerged } from './changesMerged';

const changes = (n: number, over: Partial<TopicChanges> = {}): TopicChanges => ({
  files: Array.from({ length: n }, (_, i) => ({ path: `src/${i}.ts`, kind: 'modified' as const, turns: 1, lastAt: '' })),
  git: { root: '/repo', branch: 'main', base: 'main', dirty: 0 }, revs: null, ...over,
});
const git = (dirty?: number) => ({ root: '/repo', branch: 'main', base: 'main', ...(dirty === undefined ? {} : { dirty }) });

describe('are the files of a chat in the main branch', () => {
  test("a card's files follow its landing, and nothing is said before one is on record", () => {
    const ofCard = changes(3, { taskId: 'c1', git: git() });
    expect(changesMerged(ofCard, 'landed')).toEqual({ state: 'merged' });
    expect(changesMerged(ofCard, 'unlanded')).toEqual({ state: 'toMerge' });
    for (const unknown of [null, undefined, 'unverifiable'] as const) expect(changesMerged(ofCard, unknown)).toBeNull();
  });
  test('uncommitted files are to merge: all of them, or as many as git holds', () => {
    expect(changesMerged(changes(3, { git: git(3) }), undefined)).toEqual({ state: 'toMerge' });
    expect(changesMerged(changes(3, { git: git(1) }), undefined)).toEqual({ state: 'someToMerge', n: 1 });
  });
  test('nothing uncommitted, no repository or no file: no claim', () => {
    expect(changesMerged(changes(3), undefined)).toBeNull();
    expect(changesMerged(changes(3, { git: null }), undefined)).toBeNull();
    expect(changesMerged(changes(0, { git: git(2) }), undefined)).toBeNull();
    expect(changesMerged(null, 'landed')).toBeNull();
  });
});
