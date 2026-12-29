/**
 * Every editor that can write a file keeps its unsaved text (WINDOW-08).
 *
 * The second half reads the sources: a new editor that writes a file by another
 * road turns it red.
 *
 * @covers WINDOW-08
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileChanged, openLeft, saveFile, saveOver, throwAway, typed, type FileSource } from './fileEdits';
import type { UnsavedText } from './unsavedText';

function fake(left: { base: string; text: string } | null = null) {
  const log: string[] = [];
  const unsaved = {
    typed: (_f: string, _o: string, base: string, text: string) => { log.push(`typed ${base}>${text}`); return true; },
    saved: (_o: string, text: string) => { log.push(`saved ${text}`); },
    settle: () => { log.push('settle'); },
    takeOver: async () => left,
  } as unknown as UnsavedText;
  return { unsaved, log };
}

/** A file on a disk that refuses a write from an old text, as the server does. */
function fileOn(disk: { text: string | null }, base: string): FileSource {
  return {
    file: '/f', openAs: '/f', base, saving: Promise.resolve(),
    write: async (text, expected) => {
      await Promise.resolve();
      if (expected !== undefined && disk.text !== expected && disk.text !== text) throw fileChanged(disk.text);
      disk.text = text;
    },
  };
}

describe('a file open in an editor', () => {
  test('changed on disk: nothing is written, and the person is told what it holds', async () => {
    const disk = { text: 'agent' };
    const { unsaved, log } = fake();
    const source = fileOn(disk, 'start');
    const notice = await saveFile(unsaved, source, 'mine');
    expect(notice).toEqual({ kind: 'conflict', disk: 'agent' });
    expect(disk.text).toBe('agent');
    expect(log).toEqual([]);
    expect(await saveOver(unsaved, source, notice!, 'mine')).toBeNull();
    expect(disk.text).toBe('mine');
    expect(log).toEqual(['saved mine']);
  });

  test('two quick saves are not a conflict with each other', async () => {
    const disk = { text: 'a' };
    const source = fileOn(disk, 'a');
    const { unsaved } = fake();
    expect(await Promise.all([saveFile(unsaved, source, 'ab'), saveFile(unsaved, source, 'abc')])).toEqual([null, null]);
    expect(disk.text).toBe('abc');
  });

  test('gone from the disk: the text is still there, and saving makes the file again', async () => {
    const disk: { text: string | null } = { text: null };
    const source = fileOn(disk, 'a');
    const { unsaved } = fake();
    const notice = await saveFile(unsaved, source, 'mine');
    expect(notice).toEqual({ kind: 'conflict', disk: null });
    expect(await saveOver(unsaved, source, notice!, 'mine')).toBeNull();
    expect(disk.text).toBe('mine');
  });

  test('taken up again: the same file, a changed one, and one that already holds the text', async () => {
    const at = (left: { base: string; text: string }, disk: string) => openLeft(fake(left).unsaved, fileOn({ text: disk }, disk));
    expect(await at({ base: 'a', text: 'ab' }, 'a')).toMatchObject({ text: 'ab', notice: { kind: 'restored' }, source: { base: 'a' } });
    expect(await at({ base: 'a', text: 'ab' }, 'z')).toMatchObject({ text: 'ab', notice: { kind: 'conflict', disk: 'z' }, source: { base: 'a' } });
    expect(await at({ base: 'a', text: 'ab' }, 'ab')).toBeNull();
  });

  test('typing does not hide a conflict, and throwing away goes to the text on disk', () => {
    const { unsaved, log } = fake();
    const source = fileOn({ text: 'z' }, 'a');
    const conflict = { kind: 'conflict', disk: 'z' } as const;
    expect(typed(unsaved, source, 'abc', conflict)).toBe(conflict);
    expect(typed(unsaved, source, 'a', { kind: 'restored' })).toBeNull();
    expect(throwAway(unsaved, source, conflict)).toBe('z');
    expect(log.at(-1)).toBe('settle');
  });
});

describe('a file that may hold keys', () => {
  test('says at every change that only a save keeps the text, by its name or by what it holds', () => {
    const { unsaved } = fake();
    const plain = fileOn({ text: 'a' }, 'a');
    expect(typed(unsaved, plain, 'ab', null)).toBeNull();
    for (const source of [{ ...plain, file: '/sito/.env' }, { ...plain, openAs: '/sito/id_github' }, { ...plain, secret: true }]) {
      expect(typed(unsaved, source, 'ab', { kind: 'restored' })).toEqual({ kind: 'secret' });
      expect(typed(unsaved, source, 'a', { kind: 'secret' })).toBeNull();
    }
  });
});

describe('the editors that can write a file', () => {
  const src = join(import.meta.dir, '..');
  const sources = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .map((f) => ({ file: f.replaceAll('\\', '/'), text: readFileSync(join(src, f), 'utf8') }));
  const filesWith = (what: RegExp) => sources.filter((s) => what.test(s.text)).map((s) => s.file).sort();

  test('save through `fileEdits`, which keeps the text not saved', () => {
    // The new-tab page only fills the note it has just created: no file it could go over.
    expect(filesWith(/filesApi\s*\.\s*save\b(?!`)/)).toEqual(['components/Browser/newTabMakeFile.ts', 'lib/fileEdits.ts']);
    expect(sources.find((s) => s.file === 'components/Browser/newTabMakeFile.ts')!.text).toMatch(/filesApi\.create\([\s\S]*filesApi\.save\(/);
    expect(filesWith(/['"`]\S*\/files\/save/)).toEqual(['lib/apiWorkspace.ts']);
  });

  test('are these, and each keeps what is typed in it', () => {
    const editors = filesWith(/<CodeEditor\b|method: 'POST'[^\n]*JSON\.stringify\(\{ content(: \w+)? \}\)/);
    expect(editors).toEqual(['components/Editor/EditorTabs.tsx', 'components/Editor/FilePane.tsx', 'components/HomeFiles/HomeFilePane.tsx', 'components/System/SystemMemory.tsx']);
    for (const file of editors) {
      const { text } = sources.find((s) => s.file === file)!;
      const missing = ['useUnsavedText(', 'typed(unsaved', 'saveFile(unsaved', '<UnsavedNotice'].filter((need) => !text.includes(need));
      expect({ file, missing }).toEqual({ file, missing: [] });
    }
  });
});
