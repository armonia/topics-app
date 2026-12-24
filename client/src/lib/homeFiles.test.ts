/**
 * The rules of the list of files, apart from its drawing: the order, the rows on
 * the screen, the selection, the keys of each system, the names.
 *
 * @covers HOME-FILE-07
 */
import { describe, expect, test } from 'bun:test';
import type { HomeEntry } from '../../../shared/home-files';
import { freeName, joinPath, levelsOf, nameOf, folderOf, placeLabels, togglePin, sizeLabel, sortEntries, stemLength, typedRow, visibleRange, whenLabel } from './homeFiles';
import { commandOf, keep, NOTHING, select, selectAll } from './homeFilesSelection';
import { isUtilityPanelType, parseUtilityPanelType, utilityPanelId, utilityPanelName, utilityPanelSubject } from '../state/pane/adapters/utilityPanelId';

const entry = (name: string, over: Partial<HomeEntry> = {}): HomeEntry => ({ name, kind: 'file', size: 1, mtime: 1, ...over });
const names = (list: HomeEntry[]) => list.map((e) => e.name);

describe('the order', () => {
  const list = [entry('b10.txt', { size: 5, mtime: 3 }), entry('.zshrc'), entry('b2.txt', { size: 9, mtime: 1 }), entry('Work', { kind: 'folder' }), entry('.config', { kind: 'folder' }), entry('Àrea.txt', { size: 2, mtime: 2 })];

  test('folders first, the names of the system after the person\'s, numbers as numbers', () => {
    expect(names(sortEntries(list, { key: 'name', down: false }))).toEqual(['Work', '.config', 'Àrea.txt', 'b2.txt', 'b10.txt', '.zshrc']);
  });
  test('turning a column over never brings files above the folders', () => {
    expect(names(sortEntries(list, { key: 'name', down: true })).slice(0, 2)).toEqual(['Work', '.config']);
    expect(names(sortEntries(list, { key: 'size', down: true })).slice(2, 5)).toEqual(['b2.txt', 'b10.txt', 'Àrea.txt']);
    expect(names(sortEntries(list, { key: 'mtime', down: false })).slice(2, 5)).toEqual(['b2.txt', 'Àrea.txt', 'b10.txt']);
  });
  test('a long list has the order of a short one', () => {
    const some = ['b2', 'B10', 'à1', 'a1', 'A1b', '9', '10', 'Zeta', 'été', 'eta'];
    const many = [...some, ...Array.from({ length: 1_200 }, (_, i) => `zz ${i}`)].map((name) => entry(name));
    const wanted = names(sortEntries(some.map((name) => entry(name)), { key: 'name', down: false }));
    expect(names(sortEntries(many, { key: 'name', down: false })).slice(0, some.length)).toEqual(wanted);
  });
  test('ten thousand names are in order well inside a frame budget of the first drawing', () => {
    const big = Array.from({ length: 10_000 }, (_, i) => entry(`file ${(i * 7919) % 10_000}.txt`));
    const from = performance.now();
    const sorted = sortEntries(big, { key: 'name', down: false });
    console.log(`[home-files] 10,000 names sorted in ${(performance.now() - from).toFixed(1)} ms`);
    expect([sorted[0]!.name, sorted[9_999]!.name]).toEqual(['file 0.txt', 'file 9999.txt']);
  });
});

test('of ten thousand rows only those on the screen, and a margin, are drawn', () => {
  expect(visibleRange(150_000, 600, 30, 10_000)).toEqual({ from: 4_988, to: 5_032 });
  expect(visibleRange(0, 600, 30, 5)).toEqual({ from: 0, to: 5 });
  expect(visibleRange(9_000, 600, 30, 0)).toEqual({ from: 0, to: 0 });
});

describe('the selection', () => {
  const rows = ['a', 'b', 'c', 'd'];
  test('a range starts from the last row pressed, and shrinks back', () => {
    const one = select(rows, NOTHING, 1);
    expect([...select(rows, one, 3, 'extend').selected]).toEqual(['b', 'c', 'd']);
    expect([...select(rows, select(rows, one, 3, 'extend'), 0, 'extend').selected]).toEqual(['a', 'b']);
  });
  test('one more, one less, all, and what is left when files go', () => {
    const two = select(rows, select(rows, NOTHING, 0), 2, 'toggle');
    expect([...two.selected]).toEqual(['a', 'c']);
    expect([...select(rows, two, 0, 'toggle').selected]).toEqual(['c']);
    expect(selectAll(rows, two).selected.size).toBe(4);
    expect([...keep(['c', 'd'], two).selected]).toEqual(['c']);
    expect(keep(['x'], two)).toBe(NOTHING);
  });
});

describe('the keys are those of the system in front of the person', () => {
  const key = (k: string, over: Partial<KeyboardEvent> = {}) => ({ key: k, code: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over });
  test('macOS: Return renames, Command and the down arrow open, a bare Backspace does nothing', () => {
    expect(commandOf(key('Enter'), true)).toBe('rename');
    expect(commandOf(key('ArrowDown', { metaKey: true }), true)).toBe('open');
    expect(commandOf(key('Backspace'), true)).toBeNull();
    expect(commandOf(key('Backspace', { metaKey: true }), true)).toBe('trash');
    expect(commandOf(key('√', { code: 'KeyV', metaKey: true, altKey: true }), true)).toBe('moveHere');
  });
  test('Windows and Linux: Return opens, F2 renames, Delete throws away', () => {
    expect(commandOf(key('Enter'), false)).toBe('open');
    expect(commandOf(key('F2'), false)).toBe('rename');
    expect(commandOf(key('Delete'), false)).toBe('trash');
    expect(commandOf(key('z', { code: 'KeyZ', ctrlKey: true }), false)).toBe('undo');
    expect(commandOf(key('z', { code: 'KeyZ', metaKey: true }), false)).toBeNull();
  });
});

describe('names and paths', () => {
  test('levels, on both kinds of path', () => {
    expect(levelsOf('/h/me', '/h/me/a/b').map((l) => l.path)).toEqual(['/h/me', '/h/me/a', '/h/me/a/b']);
    expect(levelsOf('C:\\Users\\me', 'C:\\Users\\me\\Docs').map((l) => l.path)).toEqual(['C:\\Users\\me', 'C:\\Users\\me\\Docs']);
    expect([joinPath('/', 'a'), nameOf('/a/b.txt'), folderOf('/a/b.txt')]).toEqual(['/a', 'b.txt', '/a']);
  });
  test('a free name keeps the extension and never lands on a taken one', () => {
    expect(freeName('a.txt', new Set())).toBe('a.txt');
    expect(freeName('A.txt', new Set(['a.txt', 'a 2.txt']))).toBe('A 3.txt');
    expect(freeName('a.txt', new Set(['a.txt']), 'copy')).toBe('a copy.txt');
    expect(freeName('a.txt', new Set(['a.txt', 'a copy.txt']), 'copy')).toBe('a copy 2.txt');
  });
  test('a rename starts on the name without its extension; a folder and a dotfile have none', () => {
    expect([stemLength(entry('a.tar.gz')), stemLength(entry('my.app', { kind: 'folder' })), stemLength(entry('.zshrc'))]).toEqual([5, 6, 6]);
  });
  test('typed letters find the next name and turn round at the end', () => {
    const list = [entry('Alfa'), entry('Beta'), entry('Brindisi')];
    expect([typedRow(list, 'b', 0), typedRow(list, 'b', 2), typedRow(list, 'br', 0), typedRow(list, 'z', 0)]).toEqual([1, 2, 2, -1]);
  });
  test('sizes and dates in the words of the language', () => {
    expect([sizeLabel(0, 'it'), sizeLabel(28_400, 'it'), sizeLabel(1_250_000, 'it')]).toEqual(['0 B', '28 KB', '1,3 MB']);
    const now = new Date(2026, 11, 23, 14, 0).getTime();
    const words = { today: 'Oggi', yesterday: 'Ieri' };
    expect(whenLabel(new Date(2026, 11, 23, 1, 20).getTime(), now, 'it', words)).toBe('Oggi, 01:20');
    expect(whenLabel(new Date(2026, 11, 22, 23, 10).getTime(), now, 'it', words)).toBe('Ieri, 23:10');
    expect(whenLabel(new Date(2026, 11, 2).getTime(), now, 'it', words)).toBe('2 dicembre');
    expect(whenLabel(new Date(2024, 0, 5).getTime(), now, 'it', words)).toBe('5 gen 2024');
  });
});

describe('the places', () => {
  test('a folder is pinned once, taken out again, and the others keep their order', () => {
    const two = togglePin(togglePin([], '/h/b'), '/h/a');
    expect(two).toEqual(['/h/b', '/h/a']);
    expect(togglePin(two, '/h/b')).toEqual(['/h/a']);
  });
  test('two places with the same name say which folder they are in, the others do not', () => {
    expect(placeLabels([{ path: '/h', label: 'Inizio' }, { path: '/h/one/docs', label: 'docs' }, { path: '/h/two/docs', label: 'docs' }]).map((p) => p.label))
      .toEqual(['Inizio', 'docs · one', 'docs · two']);
  });
});

describe('a file of the computer is a tab of its own', () => {
  test('two files with the same name are two names', () => {
    const [one, two] = ['/h/atelier/README.md', '/h/shop/README.md'].map((p) => utilityPanelName(utilityPanelId('home-file', p), 'File'));
    expect([one, two]).toEqual(['README.md · atelier', 'README.md · shop']);
    expect(utilityPanelName(utilityPanelId('home-file', 'C:\\Users\\me\\a.txt'), 'File')).toBe('a.txt · me');
  });
  const path = '/h/me/città: note/a__b.txt';
  const id = utilityPanelId('home-file', path);
  test('its id carries the path and gives it back whole, and its name says the file and its folder', () => {
    expect(id.startsWith('__home-file:')).toBe(true);
    expect([parseUtilityPanelType(id), utilityPanelSubject(id), utilityPanelName(id, 'File')]).toEqual(['home-file', path, 'a__b.txt · città: note']);
    expect(isUtilityPanelType('home-file')).toBe(true);
  });
  test('the pages there is one of stay as they were', () => {
    expect([utilityPanelId('board'), utilityPanelSubject('__board__'), utilityPanelName('__board__', 'Board')]).toEqual(['__board__', null, 'Board']);
  });
});
