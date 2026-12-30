/**
 * What the stored text of a folder's icon stands for.
 *
 * @covers TOPIC-FOLDER-03
 */
import { describe, expect, test } from 'bun:test';
import { FOLDER_GLYPHS, glyphIcon, projectIcon, readFolderIcon } from './folderIcon';

const ID = '8624e69c-324d-422c-a40b-5b8ba6b57ff2';
const paths = { [ID]: '/work/site' };

describe('the icon of a folder', () => {
  test('every choice fits the sixteen characters the server keeps', () => {
    for (const icon of [...FOLDER_GLYPHS.map(glyphIcon), projectIcon(ID)]) expect(icon.length).toBeLessThanOrEqual(16);
  });

  test('a drawing and the logo of a project come back as they were picked', () => {
    expect(readFolderIcon(glyphIcon('palette'), paths)).toEqual({ kind: 'glyph', name: 'palette' });
    expect(readFolderIcon(projectIcon(ID), paths)).toEqual({ kind: 'project', path: '/work/site' });
  });

  test('nothing picked, a project that is gone and an unknown drawing are the plain folder', () => {
    for (const icon of [null, projectIcon('00000000-0000'), 'glyph:unknown']) expect(readFolderIcon(icon, paths)).toEqual({ kind: 'folder' });
  });

  test('a text typed before there was a choice stays', () => {
    expect(readFolderIcon('AB', paths)).toEqual({ kind: 'text', text: 'AB' });
  });
});
