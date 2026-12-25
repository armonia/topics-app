/** @covers TOPIC-FOLDER-02 */
import { describe, expect, test } from 'bun:test';
import type { BoardFamilyLink } from '../../../shared/project-family';
import { resolveFolderDrop } from './projectFolderDrop';

const link = (projectId: string, parentProjectId: string, mode: 'accorpa' | 'separa' = 'accorpa'): BoardFamilyLink =>
  ({ projectId, parentProjectId, mode, rowId: projectId, parentRowId: parentProjectId, linkedCheckout: false });
const links = [link('a', 'box'), link('b', 'crate'), link('s', 'lone', 'separa')];

describe('resolveFolderDrop', () => {
  test('a project dropped on a folder, or on a row inside it, goes in', () => {
    expect(resolveFolderDrop(links, 'free', 'box')).toEqual({ kind: 'into', child: 'free', folder: 'box' });
    expect(resolveFolderDrop(links, 'free', 'a')).toEqual({ kind: 'into', child: 'free', folder: 'box' });
    expect(resolveFolderDrop(links, 'b', 'box')).toEqual({ kind: 'into', child: 'b', folder: 'box' });
  });

  test('a member dropped outside every folder comes out', () => {
    expect(resolveFolderDrop(links, 'a', null)).toEqual({ kind: 'out', child: 'a' });
    expect(resolveFolderDrop(links, 'a', 'free')).toEqual({ kind: 'out', child: 'a' });
  });

  test('nothing happens on its own folder, on a plain project, or for a folder into a folder', () => {
    expect(resolveFolderDrop(links, 'a', 'box')).toBeNull();
    expect(resolveFolderDrop(links, 'free', 'other')).toBeNull();
    expect(resolveFolderDrop(links, 'free', 'lone')).toBeNull();
    expect(resolveFolderDrop(links, 'box', 'crate')).toBeNull();
    expect(resolveFolderDrop(links, 'free', null)).toBeNull();
  });
});

describe('a project whose only child is a linked worktree is not a folder', () => {
  const withWorktree = [
    { ...link('wt', 'repo'), linkedCheckout: true },
    { ...link('a', 'box'), linkedCheckout: false },
  ];

  test('nothing dropped on it goes in', () => {
    expect(resolveFolderDrop(withWorktree, 'free', 'repo')).toBeNull();
    expect(resolveFolderDrop(withWorktree, 'free', 'wt')).toBeNull();
    expect(resolveFolderDrop(withWorktree, 'free', 'box')).toEqual({ kind: 'into', child: 'free', folder: 'box' });
  });

  test('dragged, it still counts as a project with children', () => {
    expect(resolveFolderDrop(withWorktree, 'repo', 'box')).toBeNull();
  });
});
