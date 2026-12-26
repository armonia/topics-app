/**
 * The copies kept for a faster opening never hold a file of keys (WINDOW-08).
 *
 * @covers WINDOW-08
 */
import { afterAll, beforeEach, expect, test } from 'bun:test';
import { readFileContentCache, writeFileContentCache } from './fileContentCache';

const before = globalThis.localStorage;
let store = new Map<string, string>();
globalThis.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } } as unknown as Storage;
afterAll(() => { globalThis.localStorage = before; });
beforeEach(() => { store = new Map(); });

test('a file of keys is not kept, and one an earlier version kept goes at the next opening', () => {
  store.set('file-content-cache', JSON.stringify({ '/sito/.env': { text: 'KEY=old', at: 1 } }));
  writeFileContentCache('/sito/.env.local', 'KEY=new');
  writeFileContentCache('/sito/notes.md', 'hello');
  expect(readFileContentCache('/sito/notes.md')).toBe('hello');
  expect([...store.values()].join()).not.toContain('KEY=');
});
