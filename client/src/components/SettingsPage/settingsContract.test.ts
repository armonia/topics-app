/**
 * @covers SETPAGE-03
 *
 * THE 86 THINGS OF THE OLD MENUS, one by one: the list approved with the design
 * of the Settings page. Each has to be reachable, so each names its door: a
 * setting of the page, the element of the surface that still holds it, a command of the field, or the
 * menu item of the desktop shell. When
 * a surface is withdrawn its doors fail here until they point somewhere else.
 */
import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SETTINGS } from './settingsNav';

const SRC = join(import.meta.dir, '../..');
const TRAY = readFileSync(join(SRC, '../../desktop-tauri/src-tauri/src/tray_menu.rs'), 'utf8');

type Door = { page: string } | { element: string } | { command: string } | { shell: string };
const page = (id: string): Door => ({ page: id });
const element = (testId: string): Door => ({ element: testId });
/** A command of the field (`useFieldActions`). */
const command = (id: string): Door => ({ command: id });

const CONTRACT: ReadonlyArray<readonly [number, string, Door]> = [
  [1, 'number on the avatar', element('identity-block')],
  [2, 'a quota running out, in the bell since the user bar holds only you and Topics', element('bell-quota')],
  [3, 'the machine this runs on', element('menu-system-performance')],
  [4, 'agents at work, counted on the row that lists them', element('menu-system-agents-tail')],
  [5, 'search in the header', element('mobile-chrome-search')],
  [6, 'the plus menu, now the field of a new tab', element('browser-new-tab-input')],
  [7, 'permission mode of a new session', element('session-profile-pill')],
  [8, 'account header', element('identity-me-profile')],
  [9, 'sign in', element('profile-login')],
  [10, 'people, following, followers', element('profile-people-open')],
  [11, 'privacy', element('profile-privacy-open')],
  [12, 'outside Topics', element('profile-outside-open')],
  [13, 'plan', element('topics-menu-plan')],
  [14, 'friends and requests', element('profile-friends-open')],
  [15, 'organizations', element('profile-organizations-open')],
  [16, 'accounts and quotas', page('providers')],
  [17, 'background work', page('background')],
  [18, 'link to providers and keys', page('providers')],
  [19, 'usage', page('consumption')],
  [20, 'tokens by model', element('settings-open-dashboard')],
  [21, 'the decision in usage', element('accounts-decide')],
  [22, 'quota per project', page('projectLimit')],
  [23, 'who is using it now', element('top-sessions')],
  [24, 'theme', page('theme')],
  [25, 'text size', page('fontSize')],
  [26, 'chat width', page('chatWidth')],
  [27, 'density', page('density')],
  [28, 'floating panels', page('floatingSplits')],
  [29, 'language', page('language')],
  [30, 'keyboard shortcuts', page('shortcuts')],
  [31, 'notices', page('notices')],
  [32, 'sound', element('notif-sound')],
  [33, 'on the open chat too', element('notif-focused')],
  [34, 'notices of the accounts proxy', element('notif-proxy-alerts')],
  [35, 'notices with the app closed', element('settings-push-devices')],
  [36, 'other devices', element('notif-other-devices')],
  [37, 'muted projects', element('settings-muted-projects')],
  [38, 'preferences from the bell', element('notification-settings-button')],
  [39, 'tabs on the side or on top', page('tabs')],
  [40, 'show archived', page('archived')],
  [41, 'order', page('order')],
  [42, 'closing a tab archives it', page('closeArchives')],
  [43, 'pinned tabs can be closed', page('pinnedClosable')],
  [44, 'show the board', page('boardRow')],
  [45, 'show live terminals', page('liveTerminals')],
  [46, 'arrange panels', command('auto-tile-panels')],
  [47, 'arrange by itself', command('auto-tile-panels')],
  [48, 'reset panels', command('reset-panels')],
  [49, 'live terminals', element('live-terminals')],
  [50, 'history, last ones, in the empty field', element('new-tab-row')],
  [51, 'the whole history', element('history-filters')],
  [52, 'system', element('menu-system-page')],
  [53, 'health', element('system-nav-health-count')],
  [54, 'harness', element('system-pane')],
  [55, 'context of the agents', element('menu-system-context')],
  [56, 'tools', element('system-pane')],
  [57, 'tools of the agents', element('topics-menu-agent-tools')],
  [58, 'memories', element('memory-search-input')],
  [59, 'log', element('system-pane')],
  [60, 'agents inside system', element('system-nav-agents')],
  [61, 'activity', element('menu-system-status')],
  [62, 'performance over time', element('menu-system-performance')],
  [63, 'sites kept awake', element('perf-inventory')],
  [64, 'facts of the installation', element('version-panel')],
  [65, 'agents and jobs', element('menu-system-agents')],
  [66, 'running, waiting, done', element('agents-jobs-level')],
  [67, 'open, or take out of the queue', element('agents-jobs-withdraw')],
  [68, 'processes of the machine', element('menu-system-processes')],
  [69, 'feature map', element('menu-system-features')],
  [70, 'devices, revoked ones', element('device-revoked-row')],
  [71, 'rename, whose is it, revoke', element('device-rename')],
  [72, 'machines and requests', element('settings-page-nodes')],
  [73, 'first set-up', element('open-first-run-settings')],
  [74, 'support', element('menu-support')],
  [75, 'version and news', element('menu-version')],
  [76, 'restart', element('menu-restart')],
  [77, 'providers and keys', page('providers')],
  [78, 'usage limit', page('projectLimit')],
  [79, 'worktrees', page('worktrees')],
  [80, 'tools of the composer', element('settings-tools')],
  [81, 'calendar', element('calendar-feed-url')],
  [82, 'mail rules', element('mail-rules')],
  [83, 'connections and permissions', element('settings-permissions')],
  [84, 'log of the proxy', element('machine-processes-log')],
  [85, 'processes of a project', element('script-runner')],
  [86, 'open in Topics, from the tray', { shell: 'proj-open:' }],
];

const sources = [...new Glob('**/*.tsx').scanSync({ cwd: SRC })]
  .filter((f) => !f.includes('.test.') && !f.startsWith('ui-gallery/') && !f.startsWith('demo/'))
  .map((f) => ({ f, text: readFileSync(join(SRC, f), 'utf8') }));

/** A setting is on the page when something there carries its address. */
function drawn(id: string): boolean {
  const marks = [`setting="${id}"`, `id="${id}"`, `useRowWords('${id}'`, `', '${id}', `];
  return sources.some(({ text }) => marks.some((m) => text.includes(m)));
}

describe('SETPAGE-03: nothing of the old menus is lost', () => {
  test('SETPAGE-03: the list is the 86 approved, once each and in order', () => {
    expect(CONTRACT.map(([n]) => n)).toEqual(Array.from({ length: 86 }, (_, i) => i + 1));
  });

  test('SETPAGE-03b: every one has a door that exists', () => {
    const lost = CONTRACT.filter(([, , door]) => {
      if ('page' in door) return !SETTINGS.some((s) => s.id === door.page) || !drawn(door.page);
      if ('shell' in door) return !TRAY.includes(door.shell);
      if ('command' in door) return !sources.some(({ text }) => text.includes(`id: '${door.command}'`));
      return !sources.some(({ text }) => text.includes(`"${door.element}"`) || text.includes(`'${door.element}'`));
    }).map(([n, name]) => `${n} ${name}`);
    expect(lost).toEqual([]);
  });

  test('SETPAGE-03c: every setting the search can find is drawn on the page', () => {
    expect(SETTINGS.filter((s) => !drawn(s.id)).map((s) => s.id)).toEqual([]);
  });
});
