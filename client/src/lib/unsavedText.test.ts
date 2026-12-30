/** @covers WINDOW-08 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';

const before = { window: globalThis.window, localStorage: globalThis.localStorage };
let store = new Map<string, string>();
let full = false;
const storage = {
  get length() { return store.size; },
  key: (i: number) => [...store.keys()][i] ?? null,
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => { if (full) throw new Error('quota'); store.set(k, v); },
  removeItem: (k: string) => { store.delete(k); },
};
/** The browser's locks: held until their work ends, or their window dies. */
let held = new Set<string>();
let inLine: (() => void)[] = [];
type Work = (lock: object | null) => unknown;
const locks = {
  request: async (name: string, how: Work | { mode?: string; ifAvailable?: boolean }, work?: Work) => {
    const run = typeof how === 'function' ? how : work!;
    await Promise.resolve();
    if (held.has(name) && typeof how !== 'function' && !how.ifAvailable) await new Promise<void>((go) => { inLine.push(go); });
    else if (held.has(name)) return run(null);
    if (typeof how !== 'function' && how.mode === 'shared') return run({});
    held.add(name);
    try {
      const done = await run({});
      await Promise.resolve();
      return done;
    } finally { held.delete(name); inLine.splice(0).forEach((go) => go()); }
  },
};
const ownLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
const withLocks = (value: unknown) => Object.defineProperty(navigator, 'locks', { value, configurable: true });
Object.assign(globalThis, { window: new EventTarget(), localStorage: storage });
const { createUnsavedText, hasUnsavedText } = await import('./unsavedText');
afterAll(() => {
  Object.assign(globalThis, before);
  if (ownLocks) Object.defineProperty(navigator, 'locks', ownLocks);
  else delete (navigator as { locks?: unknown }).locks;
});
beforeEach(() => { store = new Map(); full = false; held = new Set(); inLine = []; withLocks(locks); });

const FILE = '/sito/appunti.txt';
const entries = () => [...store.values()].map((v) => JSON.parse(v) as { text: string; base: string; free: boolean });

describe('text not saved yet', () => {
  test('is kept at once, with no timer, and ends when it is saved', () => {
    const editor = createUnsavedText();
    editor.hold();
    editor.typed(FILE, FILE, 'a', 'ab');
    expect(entries()).toMatchObject([{ text: 'ab', base: 'a' }]);
    editor.saved(FILE, 'ab');
    expect(entries()).toEqual([]);
  });

  test('typed after the save left stays unsaved, on the text just saved', () => {
    const editor = createUnsavedText();
    const gone = editor.hold();
    editor.typed(FILE, FILE, 'a', 'abc');
    editor.saved(FILE, 'ab');
    expect(entries()).toMatchObject([{ text: 'abc', base: 'ab' }]);
    // The same when the editor closed before the answer.
    gone();
    editor.saved(FILE, 'abc');
    expect(entries()).toEqual([]);
  });

  test('is not taken from an editor that is still open, and reading takes nothing away', async () => {
    const [first, second] = [createUnsavedText(), createUnsavedText()];
    first.hold();
    second.hold();
    first.typed(FILE, FILE, 'a', 'mine');
    expect(await second.takeOver(FILE, FILE)).toBeNull();
    expect(entries()).toMatchObject([{ text: 'mine', free: false }]);
  });

  test('goes to the next editor once its own has closed', async () => {
    const first = createUnsavedText();
    const gone = first.hold();
    first.typed(FILE, FILE, 'a', 'mine');
    let told = 0;
    const second = createUnsavedText();
    second.hold();
    second.onFreed(() => { told++; });
    gone();
    expect(told).toBe(1);
    expect(await second.takeOver(FILE, FILE)).toMatchObject({ text: 'mine', base: 'a' });
    expect(entries()).toHaveLength(1);
  });

  test('being saved is nobody else\'s, even once its editor is gone', async () => {
    const first = createUnsavedText();
    const gone = first.hold();
    first.typed(FILE, FILE, 'a', 'mine');
    let done = (_saved: boolean) => {};
    const saving = first.saving(FILE, 'mine', () => new Promise<boolean>((end) => { done = end; }));
    first.letGo(FILE);
    gone();
    const second = createUnsavedText();
    second.hold();
    expect(await second.takeOver(FILE, FILE)).toBeNull();
    done(true);
    expect(await saving).toBe(true);
    expect(entries()).toEqual([]);
  });

  test('whose save failed after its editor had gone goes to the next one', async () => {
    const first = createUnsavedText();
    const gone = first.hold();
    first.typed(FILE, FILE, 'a', 'mine');
    let fail = (_why: Error) => {};
    const saving = first.saving(FILE, 'mine', () => new Promise<boolean>((_, no) => { fail = no; }));
    gone();
    fail(new Error('500'));
    expect(await saving).toBe(false);
    expect(await createUnsavedText().takeOver(FILE, FILE)).toMatchObject({ text: 'mine', base: 'a' });
  });

  test('typed while a save was on its way stays, from the text just saved', async () => {
    const one = createUnsavedText();
    one.hold();
    one.typed(FILE, FILE, 'a', 'mine');
    const saving = one.saving(FILE, 'mine', async () => true);
    one.typed(FILE, FILE, 'a', 'mine, and more');
    await saving;
    expect(entries()).toMatchObject([{ text: 'mine, and more', base: 'mine' }]);
  });

  test('is looked for when its window dies, and not before', async () => {
    const first = createUnsavedText();
    // Its window holds the lock, and this page does not know the window.
    let die = () => {};
    first.typed(FILE, FILE, 'a', 'mine');
    const owner = [...store.values()].map((v) => (JSON.parse(v) as { owner: string }).owner)[0];
    void locks.request(`unsaved-text:${owner}`, () => new Promise<void>((done) => { die = done; }));
    await new Promise((r) => setTimeout(r));
    let told = 0;
    const second = createUnsavedText();
    second.hold();
    const stop = second.onFreed(() => { told++; });
    await new Promise((r) => setTimeout(r));
    expect(told).toBe(0);
    die();
    await new Promise((r) => setTimeout(r));
    expect(told).toBe(1);
    expect(await second.takeOver(FILE, FILE)).toMatchObject({ text: 'mine' });
    stop();
  });

  test('of a window that died without a word goes to the next one', async () => {
    createUnsavedText().typed(FILE, FILE, 'a', 'last words');
    const next = createUnsavedText();
    next.hold();
    expect(await next.takeOver(FILE, FILE)).toMatchObject({ text: 'last words' });
  });

  test('is announced while there is some, and only then', () => {
    const unsaved = createUnsavedText();
    let told = 0;
    unsaved.onPending(() => { told++; });
    unsaved.typed(FILE, FILE, 'a\r\nb', 'a\nb');
    expect([unsaved.pending(), told, entries().length]).toEqual([false, 0, 0]);
    unsaved.typed(FILE, FILE, 'a', 'ab');
    unsaved.typed(FILE, FILE, 'a', 'abc');
    expect([unsaved.pending(), told]).toEqual([true, 1]);
    unsaved.saved(FILE, 'abc');
    expect([unsaved.pending(), told]).toEqual([false, 2]);
  });

  test('of a window too slow to answer stays its own, until the window dies', async () => {
    createUnsavedText().typed(FILE, FILE, 'a', 'half a wor');
    const [key] = [...store.keys()];
    const lock = `unsaved-text:${key!.split(':')[1]}`;
    held.add(lock);
    const next = createUnsavedText();
    next.hold();
    expect(await next.takeOver(FILE, FILE)).toBeNull();
    held.delete(lock);
    expect(await next.takeOver(FILE, FILE)).toMatchObject({ text: 'half a wor' });
    expect(entries()).toHaveLength(1);
  });

  test('of two files of one dead window is found even when both are asked for at once', async () => {
    const dead = createUnsavedText('files:/p');
    dead.typed(FILE, FILE, 'a', 'one');
    dead.typed('/sito/b.txt', '/sito/b.txt', 'b', 'two');
    const next = createUnsavedText('files:/p');
    next.hold();
    const [left, one, two] = await Promise.all([next.leftHere(), next.takeOver(FILE, FILE), next.takeOver('/sito/b.txt', '/sito/b.txt')]);
    expect(left).toHaveLength(2);
    expect([one?.text, two?.text]).toEqual(['one', 'two']);
  });

  test('one editor that asks twice at once gets the same text both times', async () => {
    createUnsavedText('files:/p').typed(FILE, FILE, 'a', 'typed in the window that closed');
    const next = createUnsavedText('files:/p');
    next.hold();
    // The «File» tab reads a file twice when a window dies while it opens: the
    // answer that came second said «nothing left», and put the file on disk on show.
    const both = await Promise.all([next.takeOver(FILE, FILE), next.takeOver(FILE, FILE)]);
    expect(both).toMatchObject([{ text: 'typed in the window that closed' }, { text: 'typed in the window that closed' }]);
    expect(entries()).toHaveLength(1);
  });

  test('let go of while another reading waits is found by that one', async () => {
    createUnsavedText().typed(FILE, FILE, 'a', 'mine');
    const next = createUnsavedText();
    next.hold();
    // The first reading was called off: what it took goes back at once.
    const first = next.takeOver(FILE, FILE).then(() => next.letGo(FILE));
    const second = next.takeOver(FILE, FILE);
    await first;
    expect(await second).toMatchObject({ text: 'mine' });
  });

  test('without locks a window that does not answer is taken for gone', async () => {
    withLocks(undefined);
    createUnsavedText().typed(FILE, FILE, 'a', 'last words');
    expect(await createUnsavedText().takeOver(FILE, FILE)).toMatchObject({ text: 'last words' });
  });

  test('of another file, even with the same name, is not touched', async () => {
    createUnsavedText().typed('/bottega/appunti.txt', '/bottega/appunti.txt', '', 'other');
    const next = createUnsavedText();
    next.hold();
    expect(await next.takeOver(FILE, FILE)).toBeNull();
    expect(entries()).toMatchObject([{ text: 'other' }]);
  });

  test('of every file of one surface is found again, and only of that one', async () => {
    const files = createUnsavedText('files:/sito');
    files.typed('/sito/a', '/sito/a', '', '1');
    files.typed('/sito/b', '/sito/b', '', '2');
    createUnsavedText('files:/bottega').typed('/bottega/a', '/bottega/a', '', '3');
    const next = createUnsavedText('files:/sito');
    next.hold();
    expect((await next.leftHere()).map((e) => e.openAs).sort()).toEqual(['/sito/a', '/sito/b']);
    expect(hasUnsavedText('/sito/a')).toBe(true);
  });

  test('goes back to the surface it was typed in, when an editor already open asks', async () => {
    const inFiles = createUnsavedText('files:/p');
    const leave = inFiles.hold();
    inFiles.typed(FILE, FILE, 'a', 'typed in File');
    leave();
    const tab = createUnsavedText();
    expect(await tab.takeOver(FILE, FILE, true)).toBeNull();
    expect(await createUnsavedText('files:/p').takeOver(FILE, FILE, true)).toMatchObject({ text: 'typed in File' });
  });

  test('two links to one file are one file', async () => {
    createUnsavedText().typed(FILE, '/link/appunti.txt', 'a', 'through the link');
    const next = createUnsavedText();
    next.hold();
    expect(await next.takeOver(FILE, FILE)).toMatchObject({ text: 'through the link', openAs: FILE });
    expect(entries()).toHaveLength(1);
  });

  test('goes back to its place when another window took it for dead', () => {
    const slow = createUnsavedText();
    slow.hold();
    slow.typed(FILE, FILE, 'a', 'still here');
    const [key] = [...store.keys()];
    store.clear();
    window.dispatchEvent(Object.assign(new Event('storage'), { key, newValue: null }));
    expect(entries()).toMatchObject([{ text: 'still here' }]);
  });

  test('of a file that may hold keys is never on the device, and the window asks before it goes', async () => {
    const leaves = () => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return !e.defaultPrevented; };
    for (const [file, openAs, secret] of [['/sito/.env.local', '/sito/.env.local'], ['/sito/.env', '/sito/link'], [FILE, FILE, true]] as const) {
      const first = createUnsavedText();
      const gone = first.hold();
      expect(first.typed(file, openAs, 'a', 'KEY=1', secret)).toBe(true);
      expect([store.size, leaves(), hasUnsavedText(openAs)]).toEqual([0, false, true]);
      // The tab closed and opened again in the same window.
      gone();
      expect(store.size).toBe(0);
      const second = createUnsavedText();
      second.hold();
      expect(await second.takeOver(file, openAs)).toMatchObject({ text: 'KEY=1', base: 'a' });
      second.saved(openAs, 'KEY=');
      expect(store.size).toBe(0);
      second.settle(openAs);
      expect([store.size, leaves(), hasUnsavedText(openAs)]).toEqual([0, true, false]);
    }
  });

  test('of a file with keys, left on the device by an earlier version, leaves it when it is taken up again', async () => {
    const env = '/sito/.env';
    store.set(`unsaved-text:old:${env}`, JSON.stringify({ file: env, openAs: env, base: 'a', text: 'KEY=1', place: null, owner: 'old', free: true, at: 1 }));
    const editor = createUnsavedText();
    editor.hold();
    expect(await editor.takeOver(env, env)).toMatchObject({ text: 'KEY=1' });
    expect(store.size).toBe(0);
    editor.settle(env);
  });

  test('typed here while asking for what was left is not covered by it, and learns the real path', async () => {
    const other = createUnsavedText();
    const gone = other.hold();
    other.typed(FILE, FILE, 'a', 'left');
    gone();
    const editor = createUnsavedText();
    editor.hold();
    // Its owner is not marked as gone: it has to be asked for.
    for (const [k, v] of store) store.set(k, v.replace('"free":true', '"free":false'));
    const asked = editor.takeOver(FILE, '/link.txt');
    editor.typed('/link.txt', '/link.txt', 'a', 'mine');
    expect(await asked).toMatchObject({ text: 'mine', file: FILE });
    expect(entries().map((e) => e.text).sort()).toEqual(['left', 'mine']);
  });

  test('says so when there is no room, after giving up the copies kept for speed', () => {
    const editor = createUnsavedText();
    editor.hold();
    store.set('file-content-cache', '{}');
    full = true;
    expect(editor.typed(FILE, FILE, 'a', 'ab')).toBe(false);
    expect(store.has('file-content-cache')).toBe(false);
  });
});

describe('a file of secrets', () => {
  test.each(['.env', '.env.local', '.envrc', 'prod.env', 'terraform.tfvars', 'kubeconfig', 'auth.json', 'server.pem', 'credentials.json', '.pgpass', 'token.json', 'service-account.json'])(
    '%s is never copied to storage',
    (name) => {
      const editor = createUnsavedText();
      const gone = editor.hold();
      editor.typed(`/site/${name}`, `/site/${name}`, 'a', 'TOKEN=1');
      expect([...store.values()].filter((v) => v.includes('TOKEN=1'))).toEqual([]);
      editor.settle(`/site/${name}`);
      gone();
    },
  );
});
