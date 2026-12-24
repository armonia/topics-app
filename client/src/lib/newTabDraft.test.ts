/**
 * What is written in a new tab lives as long as the tab, in every window.
 *
 * @covers NEWTAB-ARC-05
 */
import { beforeEach, describe, expect, test } from 'bun:test';

const memory = () => {
  const m = new Map<string, string>();
  return {
    m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)),
    removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size; },
  };
};
const local = memory();
const session = memory();
Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true, writable: true });
Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true, writable: true });

const { closeDraft, dropDraft, keepProject, keepText, keptProject, keptText } = await import('./newTabDraft');
const { addBrowserTombstone, importTombstones } = await import('../state/pane/adapters/closedTabRecord');

describe('what is written in a new tab', () => {
  beforeEach(() => { local.clear(); session.clear(); });

  test('is read by another window of the app', () => {
    keepText('browser:a', 'ciao');
    keepProject('browser:a', '/p');
    session.clear(); // another window has a session of its own
    expect(keptText('browser:a')).toBe('ciao');
    expect(keptProject('browser:a', undefined)).toBe('/p');
  });
  test('a tab that became something else leaves nothing', () => {
    keepText('browser:a', 'ciao');
    keepProject('browser:a', '/p');
    addBrowserTombstone('a'); // the blank browser is released first
    dropDraft('browser:a');
    expect(keptText('browser:a')).toBe('');
    expect([...local.m.values()].join()).not.toContain('ciao');
  });
  test('a closed tab, here or on another device, leaves nothing under its name; reopened, it has its text', () => {
    keepText('browser:a', 'uno');
    addBrowserTombstone('a');
    keepText('browser:b', 'due');
    importTombstones('browser', [{ id: 'b', ts: Date.now() }]);
    expect([...local.m.keys()].filter((k) => k.startsWith('new-tab-text:'))).toEqual([]);
    expect(keptText('browser:a')).toBe('uno');
    expect(keptText('browser:b')).toBe('due');
  });
  test('closed tabs without a text are not kept, and those with one do not pile up', () => {
    closeDraft('browser:none');
    for (let i = 0; i < 40; i++) { keepText(`browser:${i}`, `testo ${i}`); closeDraft(`browser:${i}`); }
    expect(keptText('browser:none')).toBe('');
    expect(keptText('browser:0')).toBe('');
    expect(keptText('browser:39')).toBe('testo 39');
    expect(local.m.size).toBe(1);
  });
});
