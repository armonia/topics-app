/**
 * What is typed while the file is still being read stays (WINDOW-08).
 *
 * @covers WINDOW-08
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { ensureLocaleLoaded } from '../../lib/i18n';
import { mount, type Harness } from '../../test/reactHarness';

const FILE = '/site/notes.txt';
const NAMES = ['window', 'document', 'localStorage', 'fetch', 'MutationObserver'] as const;
const before = NAMES.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
let store = new Map<string, string>();
let disk = '';
let answer: () => void = () => {};
let saves: { content: string; expected?: string }[] = [];
let FilePane: typeof import('./FilePane').FilePane;
let shown: Harness | null = null;

beforeAll(async () => {
  const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  const root = { classList: { contains: () => false }, dataset: {}, style: {} };
  set('localStorage', {
    get length() { return store.size; },
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
  });
  set('window', Object.assign(new EventTarget(), { localStorage: globalThis.localStorage, location: { search: '', pathname: '/', href: 'http://localhost/', origin: 'http://localhost' }, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) }));
  set('document', Object.assign(new EventTarget(), { documentElement: root, body: root, querySelector: () => null, querySelectorAll: () => [] }));
  set('MutationObserver', class { observe() {} disconnect() {} });
  set('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { content: string; expected?: string };
      saves.push(body);
      if (body.expected !== disk) return Response.json({ error: 'changed', code: 'file_changed', current: disk }, { status: 409 });
      disk = body.content;
      return Response.json({ ok: true });
    }
    if (!String(url).includes('/files/content')) return Response.json({});
    await new Promise<void>((go) => { answer = go; });
    return new Response(disk);
  });
  const { warm } = await import('../../lib/lazyWarm');
  const { loadCodeEditor } = await import('../../state/pane/panePreload');
  await warm(loadCodeEditor);
  ({ FilePane } = await import('./FilePane'));
});
afterAll(() => {
  for (const [name, own] of before) {
    if (own) Object.defineProperty(globalThis, name, own);
    else Reflect.deleteProperty(globalThis, name);
  }
});
beforeEach(() => {
  shown?.unmount();
  shown = null;
  store = new Map([['file-content-cache', JSON.stringify({ [FILE]: { text: 'first\n', at: 1 } })]]);
  disk = 'first\n';
  saves = [];
});

interface EditorProps { content: string; readOnly: boolean; onChange: (text: string) => void; onSave: (text: string) => void }
const settle = () => new Promise((go) => setTimeout(go, 10));
const open = () => { shown = mount(<FilePane filePath={FILE} projectPath="/site" />); return shown; };
const last = (pane: Harness, name: string) => pane.last().components.filter((c) => c.name === name).at(-1)?.props;
const editor = (pane: Harness) => last(pane, 'CodeEditor') as unknown as EditorProps;
/** An editor that is read-only drops the letters, as CodeMirror does. */
const type = (pane: Harness, text: string) => { if (!editor(pane).readOnly) editor(pane).onChange(text); };
const kept = () => [...store].filter(([k]) => k.startsWith('unsaved-text:')).map(([, v]) => JSON.parse(v) as { text: string; base: string });

test('letters typed on the copy are there when the reading ends, and nothing is said', async () => {
  const pane = open();
  type(pane, 'first\nulti');
  expect(kept()).toMatchObject([{ text: 'first\nulti', base: 'first\n' }]);
  answer();
  await settle();
  expect(editor(pane)).toMatchObject({ content: 'first\nulti', readOnly: false });
  expect(pane.last().hosts.some((h) => h.props['data-testid'] === 'unsaved-notice')).toBe(false);
});

test('the file changed meanwhile: the letters stay, and a save writes nothing over it', async () => {
  const pane = open();
  disk = 'agent\n';
  type(pane, 'first\nmine');
  editor(pane).onSave('first\nmine');
  expect(saves).toEqual([]);
  answer();
  await settle();
  expect(editor(pane).content).toBe('first\nmine');
  expect(saves).toMatchObject([{ content: 'first\nmine', expected: 'first\n' }]);
  expect(disk).toBe('agent\n');
});

test('a save asked for while the file is being read is done when it ends', async () => {
  const pane = open();
  type(pane, 'first\nmine');
  editor(pane).onSave('first\nmine');
  answer();
  await settle();
  expect(disk).toBe('first\nmine');
  expect(kept()).toEqual([]);
});

test('nothing typed: the file as it is now takes the place of the copy', async () => {
  const pane = open();
  disk = 'agent\n';
  answer();
  await settle();
  expect(editor(pane)).toMatchObject({ content: 'agent\n', readOnly: false });
});

test('with text left unsaved the copy is not shown: nobody writes in a text about to go', async () => {
  store.set(`unsaved-text:gone:${FILE}`, JSON.stringify({ file: FILE, openAs: FILE, base: 'first\n', text: 'first\nleft', place: null, owner: 'gone', free: true, at: 1 }));
  const pane = open();
  expect(last(pane, 'CodeEditor')).toBeUndefined();
  answer();
  await settle();
  expect(editor(pane)).toMatchObject({ content: 'first\nleft', readOnly: false });
});

test('another language chosen while writing does not put the copy back over the text', async () => {
  const pane = open();
  answer();
  await settle();
  type(pane, 'first\nmine');
  const drawn = pane.passes().length;
  await ensureLocaleLoaded('en');
  store.set('app-settings', JSON.stringify({ language: 'en' }));
  window.dispatchEvent(new Event('app-settings-changed'));
  await settle();
  const since = pane.passes().slice(drawn);
  expect(since.length).toBeGreaterThan(0);
  const texts = since.flatMap((p) => p.components.filter((c) => c.name === 'CodeEditor').map((c) => c.props.content));
  expect(new Set(texts)).toEqual(new Set(['first\nmine']));
});
