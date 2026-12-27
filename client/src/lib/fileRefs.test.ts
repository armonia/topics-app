/** @covers CHAT-USAB-19 */
import { describe, expect, test } from 'bun:test';
import { chatRootOf, resolveFileRef, splitFileRefs } from './fileRefs';

describe('resolveFileRef', () => {
  test('a relative path is read from the project of the chat, without its line number', () => {
    expect(resolveFileRef('src/app.ts:12:3', '/work/p')).toBe('/work/p/src/app.ts');
    expect(resolveFileRef('./a/../b.md', '/work/p')).toBe('/work/p/b.md');
    expect(resolveFileRef('/x/y.png', null)).toBe('/x/y.png');
    expect(resolveFileRef('~/notes/a.txt', null)).toBe('~/notes/a.txt');
  });

  test('words that are not a file stay words', () => {
    for (const text of ['app.ts', 'and/or', '1.5/2.0', '/task/abc.json', '/api/files/content.json', 'https://x.dev/a.js', 'client/src']) {
      expect(resolveFileRef(text, '/work/p'), text).toBeNull();
    }
    expect(resolveFileRef('src/app.ts', null)).toBeNull();
  });
});

test('a sentence is cut around its file references, leaving the punctuation outside', () => {
  expect(splitFileRefs('Guarda (src/a.ts), poi basta.', '/p')).toEqual(['Guarda (', { ref: 'src/a.ts', path: '/p/src/a.ts' }, '), poi basta.']);
  expect(splitFileRefs('niente qui', '/p')).toEqual(['niente qui']);
});

test('a chat in a worktree reads from the worktree, and from nowhere while it is unknown', () => {
  expect(chatRootOf('/p', null, undefined)).toBe('/p');
  expect(chatRootOf(null, null, undefined)).toBeNull();
  expect(chatRootOf('/p', 'w1', undefined)).toBeNull();
  expect(chatRootOf('/p', 'w1', { absPath: '/w/one', status: 'ready' })).toBe('/w/one');
  expect(chatRootOf('/p', 'w1', { absPath: '/w/one', status: 'archived' })).toBe('/p');
  expect(chatRootOf('/p', 'w1', null)).toBe('/p');
});
