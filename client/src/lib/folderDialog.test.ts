/**
 * The colour a new folder starts with.
 *
 * @covers TOPIC-FOLDER-03
 */
import { describe, expect, test } from 'bun:test';
import { FOLDER_COLORS, suggestFolderColor } from './folderDialog';

let made = 0;
const folder = (color: string | null, parentId: string | null = null) => ({ id: `f${made++}`, color, parentId });

describe('the colour a new folder is offered', () => {
  test('neighbours never share one while there is another', () => {
    const all: ReturnType<typeof folder>[] = [];
    for (let i = 0; i < 6; i++) all.push(folder(suggestFolderColor(all, null)));
    expect(new Set(all.map((f) => f.color)).size).toBe(6);
  });

  test('the seventh repeats one, and it is still a colour of the dialog', () => {
    const all: ReturnType<typeof folder>[] = [];
    for (let i = 0; i < 7; i++) all.push(folder(suggestFolderColor(all, null)));
    expect(FOLDER_COLORS as readonly string[]).toContain(all[6]!.color!);
  });

  test('a folder never takes the colour of the one it is in while there is another', () => {
    const column = ['#10b981', '#8b5cf6', '#ec4899', '#0ea5e9', '#6366f1', '#64748b'].map((c) => folder(c));
    for (const around of column) expect(suggestFolderColor(column, around.id)).not.toBe(around.color);
  });

  test('amber and red are the states of a row: never offered', () => {
    const all: ReturnType<typeof folder>[] = [];
    for (let i = 0; i < 20; i++) all.push(folder(suggestFolderColor(all, null)));
    for (const state of ['#f59e0b', '#ef4444']) expect(all.map((f) => f.color)).not.toContain(state);
  });
});
