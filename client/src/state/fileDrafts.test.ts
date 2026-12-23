/**
 * Unsaved file edits kept as drafts.
 *
 * @covers TDRAFT-03
 */
import { beforeEach, describe, expect, test } from 'bun:test';
import { draftedFiles, dropFileDraft, fileDraft, keepFileDraft } from './fileDrafts';
import { __resetTextDrafts } from './textDrafts';

describe('file drafts', () => {
  beforeEach(() => {
    for (const path of draftedFiles('/work')) dropFileDraft(path);
    __resetTextDrafts();
  });

  test('a draft exists only while the text differs from the disk', () => {
    keepFileDraft('/work/a/notes.md', 'half a line', 'disk');
    expect(fileDraft('/work/a/notes.md')).toBe('half a line');
    expect(draftedFiles('/work/a')).toEqual(['/work/a/notes.md']);
    keepFileDraft('/work/a/notes.md', 'disk', 'disk');
    expect(draftedFiles('/work/a')).toEqual([]);
  });

  test('a save drops the draft unless more was typed meanwhile', () => {
    keepFileDraft('/work/a/notes.md', 'sent\n', 'disk');
    dropFileDraft('/work/a/notes.md', 'sent');
    expect(fileDraft('/work/a/notes.md')).toBe('sent\n');
    dropFileDraft('/work/a/notes.md', 'sent\n');
    expect(fileDraft('/work/a/notes.md')).toBeNull();
  });

  test('a sibling folder with the same prefix is not listed', () => {
    keepFileDraft('/work/ab/notes.md', 'x', '');
    expect(draftedFiles('/work/a')).toEqual([]);
  });

  test('files of secrets are never kept', () => {
    for (const name of ['.env', '.env.local', 'id_ed25519', 'server.pem', 'credentials.json', 'app-secrets.yaml', '.npmrc']) {
      keepFileDraft(`/work/a/${name}`, 'TOKEN=1', '');
      expect(fileDraft(`/work/a/${name}`)).toBeNull();
    }
    keepFileDraft('/work/a/keyboard.ts', 'x', '');
    expect(fileDraft('/work/a/keyboard.ts')).toBe('x');
  });
});
