/** @covers LAYOUT-TITLE-02 */
import { describe, expect, test } from 'bun:test';
import { setProjectRootSources } from '../state/projectRoots';
import { chatAncestors, chatSiblings } from './titleTrail';

const chat = (id: string, over: Record<string, unknown> = {}) => ({
  id, name: id, sessionKey: `s:${id}`, archived: false, updatedAt: '2026-12-01', ...over,
});
const map = (...list: ReturnType<typeof chat>[]) => Object.fromEntries(list.map((t) => [t.id, t]));
const ids = (list: { id: string }[]) => list.map((t) => t.id);

describe('chatAncestors', () => {
  test('the outermost chat comes first, spawned and moved chats alike', () => {
    const topics = map(chat('a'), chat('b', { adoptedBy: 's:a' }), chat('c', { subagentOf: 's:b' }));
    expect(ids(chatAncestors(topics, 'c'))).toEqual(['a', 'b']);
    expect(chatAncestors(topics, 'a')).toEqual([]);
  });
  test('a parent that is not loaded, itself or a loop ends the trail', () => {
    expect(chatAncestors(map(chat('c', { subagentOf: 's:gone' })), 'c')).toEqual([]);
    expect(chatAncestors(map(chat('c', { subagentOf: 's:c' })), 'c')).toEqual([]);
    expect(ids(chatAncestors(map(chat('a', { adoptedBy: 's:b' }), chat('b', { adoptedBy: 's:a' })), 'a'))).toEqual(['b']);
  });
});

describe('chatSiblings', () => {
  test('a project chat lists the project\'s own chats, latest first, without archived or nested ones', () => {
    const topics = map(
      chat('a', { projectPath: '/p' }), chat('b', { projectPath: '/p', updatedAt: '2026-12-02' }),
      chat('old', { projectPath: '/p', archived: true }), chat('sub', { projectPath: '/p', subagentOf: 's:a' }),
      chat('other', { projectPath: '/q' }), chat('loose'),
    );
    expect(ids(chatSiblings(topics, 'a'))).toEqual(['b', 'a']);
  });
  test('a chat in a worktree shares the level of its project', () => {
    setProjectRootSources({ serverRoots: { '/wt/one': '/p' } });
    try {
      const topics = map(chat('a', { projectPath: '/p' }), chat('w', { projectPath: '/wt/one' }), chat('other', { projectPath: '/q' }));
      expect(ids(chatSiblings(topics, 'a')).sort()).toEqual(['a', 'w']);
      expect(ids(chatSiblings(topics, 'w')).sort()).toEqual(['a', 'w']);
    } finally {
      setProjectRootSources({});
    }
  });
  test('a sub-agent lists those of the same chat; a loose chat only itself', () => {
    const topics = map(chat('a'), chat('x', { subagentOf: 's:a' }), chat('y', { subagentOf: 's:a' }), chat('z', { subagentOf: 's:b' }));
    expect(ids(chatSiblings(topics, 'x')).sort()).toEqual(['x', 'y']);
    expect(ids(chatSiblings(topics, 'a'))).toEqual(['a']);
  });
});
