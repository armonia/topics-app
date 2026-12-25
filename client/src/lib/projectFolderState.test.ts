/** @covers TOPIC-FOLDER-01 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { expandForPanes, initialExpanded, loadFolderChoices, rememberFolderChoice } from './projectFolderState';

const original = globalThis.localStorage;
beforeEach(() => {
  const data = new Map<string, string>();
  globalThis.localStorage = {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
  } as Storage;
});
afterEach(() => { globalThis.localStorage = original; });

describe('project folder state', () => {
  test('the last choice of each folder is the one read back', () => {
    rememberFolderChoice('project:/box', true);
    rememberFolderChoice('project:/crate', true);
    rememberFolderChoice('project:/crate', false);
    expect(loadFolderChoices()).toEqual({ 'project:/box': true, 'project:/crate': false });
  });

  test('a broken entry reads as nothing remembered', () => {
    localStorage.setItem('topics-project-folders', '{nope');
    expect(loadFolderChoices()).toEqual({});
  });

  test('a fresh page reopens an open folder with no pane, and leaves a closed one closed', () => {
    const choices = { 'project:/box': true, 'project:/crate': false };
    expect(initialExpanded(['project:/crate', 'project:/plain'], choices)).toEqual(['project:/box', 'project:/plain']);
  });

  test('a pane change does not reopen a closed folder', () => {
    const expanded = ['project:/box'];
    expect(expandForPanes(expanded, ['project:/box', 'project:/crate'], { 'project:/crate': false })).toBe(expanded);
  });
});
