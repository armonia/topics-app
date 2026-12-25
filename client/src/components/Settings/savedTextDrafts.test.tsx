/**
 * Two fields over a saved text: the commands of a board never reach the browser
 * storage, and the worktree lists compare a draft only with a value they read.
 *
 * @covers TDRAFT-01
 * @covers TDRAFT-04
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { BoardSettingsPanel } from '../Board/BoardSettingsPanel';
import { WorktreesSection } from './WorktreesSection';
import type { BoardSettings } from '../../lib/board';
import { appSettingsApi } from '../../lib/apiSystem';
import { __resetTextDrafts, setFieldDraft } from '../../state/textDrafts';
import { installFakeWindow, uninstallFakeWindow } from '../../test/fakeWindow';
import { mount, type Harness } from '../../test/reactHarness';

const realGet = appSettingsApi.get;
/** Every value the browser storage was handed. */
const written: string[] = [];

beforeAll(() => {
  installFakeWindow();
  Object.assign(window, {
    innerWidth: 1440, innerHeight: 900, setTimeout, clearTimeout, setInterval, clearInterval,
    matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
  });
  Object.assign(document, { documentElement: { style: {} }, addEventListener: () => {}, removeEventListener: () => {} });
  Object.assign(globalThis, { getComputedStyle: () => ({ getPropertyValue: () => '' }) });
  const set = localStorage.setItem;
  localStorage.setItem = (k, v) => { written.push(v); set(k, v); };
});
beforeEach(() => { localStorage.clear(); written.length = 0; __resetTextDrafts(); });
afterAll(() => {
  appSettingsApi.get = realGet;
  __resetTextDrafts();
  uninstallFakeWindow();
  delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle;
});

const areas = (h: Harness) => h.last().hosts.filter((n) => n.type === 'textarea').map((n) => n.props as {
  value: string; placeholder?: string; disabled?: boolean; onChange: (e: unknown) => void; onBlur: () => void;
});
const warnings = (h: Harness) => h.last().hosts.filter((n) => n.props['data-testid'] === 'draft-conflict').length;
const settled = () => new Promise((done) => setTimeout(done, 0));

describe('the check commands of a board', () => {
  test('are typed and shown, and never written to the browser storage', () => {
    const settings = { projectId: 'p1', reviewChecks: [{ name: 'a', cmd: 'bun test' }], deployCommand: '', dispatchModel: '' } as unknown as BoardSettings;
    const h = mount(<BoardSettingsPanel projectId="p1" settings={settings} dispatchOn models={[]} onToggleDispatch={() => {}} onChanged={() => {}} onClose={() => {}} onError={() => {}} />);
    const field = () => areas(h).find((a) => a.placeholder?.startsWith('bun run typecheck'))!;
    expect(field().value).toBe('bun test');
    field().onChange({ target: { value: 'TOKEN=abc bun test' } });
    expect(field().value).toBe('TOKEN=abc bun test');
    expect(written.filter((v) => v.includes('TOKEN'))).toEqual([]);
    h.unmount();
  });
});

describe('the worktree lists', () => {
  const draft = () => setFieldDraft('worktrees:phrases', 'done, half typed', 'done');

  test('say nothing while the settings load, nor when the saved value is the same', async () => {
    draft();
    appSettingsApi.get = () => Promise.resolve({ finishedSessionPhrases: 'done' } as Awaited<ReturnType<typeof realGet>>);
    const h = mount(<WorktreesSection />);
    expect(warnings(h)).toBe(0);
    await settled();
    expect(warnings(h)).toBe(0);
    expect(areas(h)[0]!.value).toBe('done, half typed');
    h.unmount();
  });

  test('say nothing and take no writing when the read failed, and keep the draft', async () => {
    draft();
    appSettingsApi.get = () => Promise.reject(new Error('offline'));
    const h = mount(<WorktreesSection />);
    await settled();
    expect(warnings(h)).toBe(0);
    expect(areas(h)[0]!.value).toBe('done, half typed');
    expect(areas(h)[0]!.disabled).toBe(true);
    h.unmount();
  });

  test('warn once a different value was read', async () => {
    draft();
    appSettingsApi.get = () => Promise.resolve({ finishedSessionPhrases: 'shipped' } as Awaited<ReturnType<typeof realGet>>);
    const h = mount(<WorktreesSection />);
    await settled();
    expect(warnings(h)).toBe(1);
    expect(areas(h)[0]!.disabled).toBeFalsy();
    h.unmount();
  });
});
