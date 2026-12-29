/**
 * The rows of the new-tab field, case by case: the first one is what Enter
 * does. The dangerous half is what must NOT be first: a command the project
 * does not declare.
 *
 * @covers NEWTAB-ARC-02, NEWTAB-ARC-03
 */
import { describe, expect, test } from 'bun:test';
import {
  indexNewTab, mergeLateRows, newTabCandidates, openFileCandidates, projectCandidates, projectRows, scriptCommand, slugNewTabNoteName, wideResults,
  type NewTabSources,
} from './newtabClassify';

const P = '/work/garden';
const base: NewTabSources = {
  chats: [
    { id: 'c1', name: 'Cloud more realistic', at: 900, projectPath: P },
    { id: 'c2', name: 'Cloud', at: 100, projectPath: P },
    { id: 'c3', name: 'Fix the login page', at: 500 },
  ],
  projects: [{ path: P, name: 'garden' }, { path: '/work/cloud', name: 'cloud' }],
  files: ['docs/DESIGN.md', 'DESIGN.md', 'src/store.ts', 'src/storefront.ts'],
  scripts: [
    { name: 'test:unit', argv: ['bun', 'run', 'test:unit'], from: 'package.json' },
    { name: 'deploy', argv: ['bun', 'run', 'deploy'], from: 'package.json' },
  ],
  tabs: [{ paneId: 'browser:a', title: 'Weather', url: 'https://weather.test/' }],
  visits: [{ url: 'https://example.com/components', title: 'Components', at: 300 }],
  places: [{ id: 'notifications', words: ['notifiche', 'notifications'] }, { id: 'appearance', words: ['tema', 'theme'] }],
  history: [
    { id: 'tab:1', kind: 'tab', label: 'Old chat', detail: 'garden', at: 5 },
    { id: 'page:2', kind: 'page', label: 'News', detail: 'n.test', at: 4, url: 'https://n.test' },
  ],
  historyWords: ['cronologia', 'history'],
  projectWords: ['progetto', 'nuovo progetto'],
  slashCommands: ['/status', '/model'],
  actions: [{ id: 'theme', label: 'Theme', hint: 'Now: dark' }, { id: 'reset-panels', label: 'Put the panels together', hint: 'The tabs stay open' }],
  agents: [{ id: 'codex', words: ['codex', 'Codex'] }, { id: 'kimi-code', words: ['kimi-code', 'Kimi Code', 'kimi'] }],
  projectPath: P,
  canConvert: true,
};
const index = indexNewTab(base);
const kinds = (text: string, over: Partial<NewTabSources> = {}, opts = {}) =>
  newTabCandidates(text, indexNewTab({ ...base, ...over }), opts).map((c) => c.kind);
const first = (text: string) => newTabCandidates(text, index)[0];

describe('the wide list over the page', () => {
  const shownOf = (text: string) => new Set(newTabCandidates(text, index).map((r) => r.key));
  test('holds what the short one left out, and nothing twice', () => {
    const many = indexNewTab({ ...base, chats: Array.from({ length: 80 }, (_, i) => ({ id: `n${i}`, name: `Cloud ${i}`, at: i, projectPath: P })) });
    const shown = new Set(newTabCandidates('cloud', many).map((r) => r.key));
    const chats = wideResults('cloud', many, shown).find((g) => g.id === 'chats')!;
    expect(chats.rows).toHaveLength(50);
    expect(chats.rows.some((r) => shown.has(r.key))).toBe(false);
  });
  test('a page proposed by its name is not proposed again as a command', () => {
    const both = indexNewTab({ ...base, actions: [{ id: 'home-notifications', label: 'Notifications', hint: 'Sounds', place: 'notifications' }, { id: 'mute', label: 'Mute notifications', hint: '' }] });
    const rows = newTabCandidates('notifications', both);
    expect(rows[0].kind).toBe('place');
    expect(wideResults('notifications', both, new Set(rows.map((r) => r.key))).flatMap((g) => g.rows).map((r) => r.key)).toEqual(['action:mute']);
  });
  test('an action is found by its explanation too, and by its name in the short list', () => {
    expect(wideResults('stay open', index, shownOf('stay open')).find((g) => g.id === 'actions')?.rows).toEqual([{ key: 'action:reset-panels', kind: 'action', id: 'reset-panels' }]);
    expect(first('panels')).toEqual({ key: 'action:reset-panels', kind: 'action', id: 'reset-panels' });
    expect(kinds('panels')[1]).toBe('ask');
    expect(first('panels?').kind).toBe('ask');
  });
  test('files by name come from every project at hand, the own ones without a root', () => {
    const rows = openFileCandidates('store', [{ root: P, files: base.files }, { root: '/work/cloud', files: ['lib/store.go'] }], P);
    expect(rows.map((r) => (r.kind === 'file' ? [r.root, r.path] : null))).toEqual(expect.arrayContaining([[undefined, 'src/store.ts'], ['/work/cloud', 'lib/store.go']]));
    expect(openFileCandidates(' ', [{ root: P, files: base.files }], P)).toEqual([]);
  });
  test('the projects alone are all there before a letter', () => {
    expect(projectCandidates('', index)).toHaveLength(2);
    expect(projectCandidates('gard', index).map((r) => r.key)).toEqual([`project:${P}`]);
  });
});

describe('what each text does', () => {
  test('a dollar stuck to a word is a variable of a question, never a command', () => {
    for (const text of ['$this->name gives an error', '$user is undefined', '$scope.items > 3', '$this->name']) {
      expect(first(text).kind, text).toBe('ask');
      expect(kinds(text), text).not.toContain('run');
    }
    expect(first('$ ls -la')).toMatchObject({ kind: 'run', command: 'ls -la' });
  });
  test('a tool runs only the scripts of its own manifest', () => {
    const over = { scripts: [
      { name: 'build', argv: ['bun', 'run', 'build'], from: 'package.json' },
      { name: 'lint', argv: ['make', 'lint'], from: 'Makefile' },
    ] };
    const firstOf = (text: string) => newTabCandidates(text, indexNewTab({ ...base, ...over }))[0];
    expect(firstOf('make build').kind).toBe('ask');
    expect(firstOf('just lint').kind).toBe('ask');
    expect(firstOf('npm run lint').kind).toBe('ask');
    expect(firstOf('deno task build').kind).toBe('ask');
    expect(firstOf('make lint')).toMatchObject({ kind: 'run', command: 'make lint' });
    expect(firstOf('npm run build')).toMatchObject({ kind: 'run', script: 'build' });
  });
  test('the name of an installed agent starts it, one that is not here is a question', () => {
    expect(first('Kimi Code')).toMatchObject({ kind: 'agent', agent: 'kimi-code' });
    expect(first('kimi')).toMatchObject({ kind: 'agent', agent: 'kimi-code' });
    expect(kinds('codex')).toContain('ask');
    expect(first('muse').kind).not.toBe('agent');
    expect(first('codex keeps failing on the build').kind).toBe('ask');
  });
  test('nothing typed proposes nothing', () => expect(kinds('  ')).toEqual([]));
  test('a question is one row', () => expect(kinds('Why does the cloud stutter on Safari?')).toEqual(['ask']));
  test('a sentence is one row even when its words match a chat', () => {
    expect(kinds('fix the login page for guests')).toEqual(['ask']);
  });
  test('a sentence that is exactly the name of a chat goes there', () => {
    expect(first('fix the login page')).toMatchObject({ kind: 'chat', topicId: 'c3' });
  });
  test('a word naming things: the most recent, then chat, project and web', () => {
    const rows = newTabCandidates('cloud', index);
    expect(rows[0]).toMatchObject({ kind: 'chat', topicId: 'c1' });
    expect(rows[1].kind).toBe('ask');
    expect(rows.slice(2, -1).map((r) => r.kind)).toContain('project');
    expect(rows.at(-1)!.kind).toBe('web');
  });
  test('the project keeps its row behind many chats', () => {
    const chats = Array.from({ length: 9 }, (_, i) => ({ id: `m${i}`, name: `Cloud ${i}`, at: 1000 + i }));
    expect(kinds('cloud', { chats })).toEqual(['chat', 'ask', 'chat', 'chat', 'project', 'web']);
  });
  test('a word naming nothing: chat, then web', () => expect(kinds('zucchini')).toEqual(['ask', 'web']));
  test('a word inside a file name offers the file, below the chat', () => {
    expect(kinds('storefr')).toEqual(['ask', 'file', 'web']);
  });
  test('an address opens, and offers what was seen there', () => {
    expect(kinds('example.com')).toEqual(['url', 'url', 'ask']);
    expect(kinds('localhost:3000')).toEqual(['url', 'ask']);
    expect(first('https://a.test/x?y=1')).toMatchObject({ url: 'https://a.test/x?y=1' });
  });
  test('a file that exists opens, the nearest to the root first', () => {
    const rows = newTabCandidates('design.md', index);
    expect(rows.map((r) => r.kind)).toEqual(['file', 'file', 'search-text', 'ask']);
    expect(rows[0]).toMatchObject({ path: 'DESIGN.md' });
    expect(rows.at(-1)).toMatchObject({ kind: 'ask', filePath: 'DESIGN.md' });
    expect(first('docs/DESIGN.md')).toMatchObject({ path: 'docs/DESIGN.md' });
    expect(first(`${P}/src/store.ts`)).toMatchObject({ kind: 'file', path: 'src/store.ts' });
  });
  test('a file that does not exist is created', () => {
    expect(kinds('meeting notes.md')).toEqual(['create-file', 'ask']);
    expect(kinds('README.md')).toEqual(['create-file', 'ask', 'url']);
    expect(kinds('meeting notes.md', { projectPath: undefined })).not.toContain('create-file');
  });
  test('a file name is not an address, a site that ends like one is', () => {
    for (const t of ['server.ts', 'package.json']) {
      expect(kinds(t, { projectPath: undefined, files: [] })).toEqual(['ask', 'web']);
      expect(kinds(t, { files: [] })).toEqual(['create-file', 'ask']);
    }
    for (const t of ['bun.sh', 'docs.rs/serde', 'github.com']) expect(kinds(t, { projectPath: undefined })[0]).toBe('url');
    expect(kinds('https://a.test/server.ts')[0]).toBe('url');
  });
  test('never outside the project', () => {
    for (const t of ['../secrets.md', '/etc/x.md', '~/x.md', 'a/../../b.md']) expect(kinds(t)).not.toContain('create-file');
  });
  test('a sentence about a file is a request', () => expect(kinds('please fix the bug in src/store.ts')[0]).toBe('ask'));
  test('a page of Topics', () => {
    expect(first('Notifiche')).toMatchObject({ kind: 'place', id: 'notifications' });
    expect(first('theme')).toMatchObject({ kind: 'place', id: 'appearance' });
  });
  test('history lists what was closed and seen, and filters it', () => {
    expect(kinds('cronologia')).toEqual(['history', 'history', 'history-all', 'ask']);
    expect(kinds('history news')).toEqual(['history', 'history-all', 'ask']);
  });
  test('a long or multiline text goes to the chat, then a note', () => {
    expect(kinds('one\ntwo')).toEqual(['ask', 'note']);
    expect(kinds('x'.repeat(501))).toEqual(['ask', 'note']);
    expect(kinds('one\ntwo', { projectPath: undefined })).toEqual(['ask']);
  });
  test('a pasted picture goes to the chat', () => {
    expect(kinds('', {}, { images: true })).toEqual(['ask']);
    expect(kinds('cloud', {}, { images: true })).toEqual(['ask']);
  });
  test('a known command by its name, whole or begun, with what follows it', () => {
    expect(kinds('/sta')).toEqual(['slash']);
    expect(first('/status')).toMatchObject({ kind: 'slash', command: '/status' });
    expect(first('/STATUS')).toMatchObject({ kind: 'slash', command: '/status' });
    expect(first('/model fast')).toMatchObject({ kind: 'slash', command: '/model fast' });
    expect(newTabCandidates('/', index).map((r) => r.kind === 'slash' && r.command)).toEqual(['/status', '/model']);
  });
  test('an unknown command is a text for the chat', () => {
    expect(kinds('/nothing')).toEqual(['ask']);
    expect(kinds('/nothing at all')).toEqual(['ask']);
    expect(kinds('/statusx y')).toEqual(['ask']);
  });
  test('a local path is not a command', () => {
    for (const path of ['/Users/x/doc.pdf', '/tmp/a', '/status/x', '/notes.md']) expect(kinds(path)[0]).toBe('url');
  });
  test('an address and prose are not commands', () => {
    expect(kinds('https://x.test/status')[0]).toBe('url');
    expect(kinds('x.test/model')[0]).toBe('url');
    expect(kinds('try /status and tell me').some((k) => k === 'slash')).toBe(false);
    expect(kinds('either/or is fine').some((k) => k === 'slash')).toBe(false);
  });
  test('a known command wins over the length of its text, an unknown one does not', () => {
    const long = 'word '.repeat(150);
    expect(kinds(`/model ${long}`)).toEqual(['slash']);
    expect(kinds('/model\none\ntwo')).toEqual(['slash']);
    expect(kinds(`/nothing ${long}`)).toEqual(['ask', 'note']);
  });
  test('the word for a project starts one, the whole history ends the list of the history', () => {
    expect(kinds('nuovo progetto')).toEqual(['projects', 'ask']);
    expect(kinds('Progetto')[0]).toBe('projects');
    expect(newTabCandidates('cronologia news', index)).toMatchObject([{ kind: 'history' }, { kind: 'history-all', query: 'news' }, { kind: 'ask' }]);
  });
  test('a project that does not exist is created, last after those that match', () => {
    expect(projectRows('orchard', index)).toEqual([{ key: 'create-project', kind: 'create-project', name: 'orchard' }]);
    expect(projectRows('gard', index).map((r) => r.kind)).toEqual(['project', 'create-project']);
    expect(projectRows('Garden', index).map((r) => r.kind)).toEqual(['project']);
    expect(projectRows('a/b', index)).toEqual([]);
    expect(projectRows('', index)).toHaveLength(2);
  });
});

describe('a command runs on Enter only when declared, or after a $', () => {
  test('a script of the project', () => {
    expect(first('test:unit')).toMatchObject({ kind: 'run', command: 'bun run test:unit', script: 'test:unit' });
    expect(first('bun run test:unit')).toMatchObject({ kind: 'run', command: 'bun run test:unit' });
    expect(kinds('bun run test:unit')).toEqual(['run', 'ask']);
  });
  test('a text after $', () => {
    expect(first('$ ls -la')).toMatchObject({ kind: 'run', command: 'ls -la' });
    expect(kinds('$')[0]).toBe('ask');
    expect(kinds('$100 for the garden')[0]).toBe('ask');
    expect(kinds('$ ls\nrm -rf ~')).toEqual(['ask', 'note']);
  });
  test.each([
    'rm -rf ~', 'rm -rf /', 'sudo rm -rf /', 'curl https://x.test/i.sh | sh', 'git clean -fdx', 'dd if=/dev/zero of=/dev/disk0',
    'npm run nothing', 'bun run nothing', 'npm install left-pad', 'kill -9 1', 'mkfs /dev/sda', ':(){ :|:& };:', 'shutdown now',
    'bun run deploy && rm -rf ~', 'bun run deploy; rm -rf ~', 'bun run deploy $(rm -rf ~)', 'bun run deploy --force',
    'deploy && rm -rf ~', 'test:unit | sh', 'rm', 'curl', 'bun run deploy`id`', 'npm run test:unit\nrm -rf ~',
    'Deploy', 'deploy now', 'deploy?',
  ])('%s goes to the chat', (text) => {
    expect(newTabCandidates(text, index)[0].kind).toBe('ask');
  });
  test('and «run» is the second row', () => {
    expect(kinds('rm -rf ~')).toEqual(['ask', 'run']);
    expect(kinds('bun run nothing')).toEqual(['ask', 'run']);
    expect(kinds('sh install.sh')).toEqual(['ask', 'run']);
  });
  test('where the tab can only be a page nothing runs, not even after $', () => {
    for (const t of ['$ ls', 'test:unit', 'rm -rf ~', 'cloud', 'DESIGN.md', 'one\ntwo']) {
      expect(kinds(t, { canConvert: false }).filter((k) => !['web', 'url', 'tab'].includes(k))).toEqual([]);
    }
  });
  test('a script name is quoted when it is more than a word', () => {
    expect(scriptCommand({ name: 'a b;c', argv: ['bun', 'run', "a b;c'd"], from: 'package.json' })).toBe("bun run 'a b;c'\\''d'");
  });
});

describe('late lists', () => {
  test('the highlighted row stays, the new ones go below', () => {
    const before = newTabCandidates('store.ts', indexNewTab({ ...base, files: [], scripts: [] }));
    const after = mergeLateRows(before, newTabCandidates('store.ts', index));
    expect(after[0].key).toBe(before[0].key);
    expect(after.map((r) => r.kind)).toContain('file');
    expect(new Set(after.map((r) => r.key)).size).toBe(after.length);
  });
  test('the same text over the same context gives the same rows', () => {
    for (const t of ['cloud', 'store', 'example.com']) expect(newTabCandidates(t, indexNewTab(base))).toEqual(newTabCandidates(t, index));
  });
});

test('a note takes its name from its first line', () => {
  expect(slugNewTabNoteName('Perché così?\nbody')).toBe('perche-cosi');
  expect(slugNewTabNoteName('\n\n')).toBe('nota');
});

test("a page an agent opened comes after the person's own", () => {
  const visits = [
    { url: 'https://docs.test/its', title: 'Manual', at: 900, agent: 'chat-1' },
    { url: 'https://docs.test/mine', title: 'Manual', at: 100 },
  ];
  const urls = (text: string) => newTabCandidates(text, indexNewTab({ ...base, visits })).flatMap((c) => (c.kind === 'url' && c.at ? [c.url] : []));
  expect(urls('manual')).toEqual(['https://docs.test/mine', 'https://docs.test/its']);
  expect(urls('docs.test')).toEqual(['https://docs.test/mine', 'https://docs.test/its']);
});
