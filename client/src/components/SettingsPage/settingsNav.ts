/**
 * THE ADDRESS OF EVERY SETTING, and the search over them.
 *
 * Like System, the page has no pathname of its own: the place lives in the hash
 * (`PREFIX/<section>/<setting>`), so a reload opens on the same setting
 * and a link to one setting can be shared or opened by any door of the app.
 *
 * One registry for three readers: the index, the search and the anchors on the
 * page. A setting that is not listed here cannot be found, so the contract test
 * (`settingsContract.test.ts`) walks this same list.
 */
export const SETTINGS_SECTIONS = ['appearance', 'sidebar', 'notifications', 'agents', 'connections', 'devices', 'people', 'system', 'help'] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];

/** «Changed» is a page without settings of its own: it lists those of the others, and is in the index only when there are some. */
export const CHANGED_PAGE = 'changed';
export type SettingsPageId = SettingsSection | typeof CHANGED_PAGE;

/** The cleanup and folders block of the working copies, in the order it shows them. */
export const CLEANUP_OPTIONS = ['copiesFolder', 'quarantineDays', 'otherCopies', 'rustBuild', 'deletableFolders', 'finishedPhrases'] as const;

export interface SettingEntry {
  id: string;
  section: SettingsSection;
}

const of = (section: SettingsSection, ids: readonly string[]): SettingEntry[] => ids.map((id) => ({ id, section }));

export const SETTINGS: readonly SettingEntry[] = [
  ...of('appearance', ['theme', 'fontSize', 'density', 'chatWidth', 'language', 'openAtLogin', 'timeZone', 'floatingSplits']),
  ...of('sidebar', ['tabs', 'order', 'boardRow', 'archived', 'closeArchives', 'pinnedClosable', 'footMemory', 'footCpu', 'footFps']),
  ...of('notifications', ['notices', 'noticeTypes', 'noticeVolume', 'noticeRepeat', 'noticeAgain', 'quietHours', 'noticeWhileOpen', 'dockCount', 'finishedSeen', 'noticeAppClosed']),
  ...of('agents', [
    'providers', 'defaultProvider', 'defaultModel', 'effort', 'fast', 'subagentModel',
    'runtime', 'checkpoints', 'keepAwake', 'commandLimit', 'relaunch', 'readable', 'mediaCleanup',
    'projectLimit', 'subagentCaps', 'consumption', 'background', 'rotation', 'reserveKeys', 'brake', 'archivedAccounts',
    'worktrees', 'diskFloor', 'copiesPerProject', 'idleBranch', ...CLEANUP_OPTIONS,
  ]),
  ...of('connections', ['mcpServers', 'calendar', 'mailRules']),
  ...of('devices', ['thisDevice', 'devices', 'machines', 'accesses']),
  ...of('people', ['profileCard', 'plan', 'friends', 'organizations', 'privacy', 'outside']),
  ...of('system', ['health', 'agentsJobs', 'performance', 'terminals', 'processes', 'diskSpace', 'agentTools']),
  ...of('help', ['version', 'shortcuts', 'transfer', 'firstRun', 'support', 'restart']),
];

const PREFIX = '#impostazioni'; // allow-italian: the address approved with the design, the same in both languages

export interface SettingsPlace {
  section: SettingsPageId;
  setting: string | null;
}

export function settingsPlaceFromHash(hash: string): SettingsPlace | null {
  if (hash !== PREFIX && !hash.startsWith(`${PREFIX}/`)) return null;
  let parts: string[];
  try {
    parts = hash.slice(PREFIX.length + 1).split('/').map(decodeURIComponent);
  } catch {
    // A hand-typed address with a broken escape: not a place of this page.
    return null;
  }
  if (parts[0] === CHANGED_PAGE) return { section: CHANGED_PAGE, setting: null };
  const section = SETTINGS_SECTIONS.find((s) => s === parts[0]);
  if (!section) return null;
  const setting = SETTINGS.find((s) => s.section === section && s.id === parts[1]);
  return { section, setting: setting?.id ?? null };
}

export function settingsHash(section: SettingsPageId, setting?: string | null): string {
  return setting ? `${PREFIX}/${section}/${setting}` : `${PREFIX}/${section}`;
}

/** Writes the place without a history entry: walking the index must not fill «back». */
export function writeSettingsPlace(section: SettingsPageId, setting?: string | null): void {
  const hash = settingsHash(section, setting);
  if (window.location.hash === hash) return;
  const { pathname, search } = window.location;
  window.history.replaceState(window.history.state, '', pathname + search + hash);
}

/** Opens the page where it was left; the first time on its first section, on the phone on the index. */
export function openSettings(): void {
  window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'settings' } }));
}

/** Opens the page on one section, or on one setting, from anywhere in the app. */
export function openSettingsPlace(section: SettingsSection, setting?: string | null): void {
  const hash = settingsHash(section, setting);
  // The phone's index leaves the address of the page it came from: the same
  // address again fires no `hashchange`, and the press would do nothing.
  if (window.location.hash === hash) window.dispatchEvent(new Event('hashchange'));
  else window.location.hash = hash;
  window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: 'settings' } }));
}

export interface SettingHit extends SettingEntry {
  /** The synonym that matched, when the name itself did not. */
  word: string | null;
}

const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const MAX_HITS = 7;

/** Names first (a name that starts with the query above one that holds it), then synonyms. */
export function searchSettings(query: string, tr: (key: string) => string, absent: readonly string[] = []): SettingHit[] {
  const q = fold(query).trim();
  if (!q) return [];
  const words = q.split(/\s+/);
  const hits: Array<SettingHit & { rank: number }> = [];
  for (const entry of SETTINGS) {
    // Not on this installation's page: a result would lead to nothing.
    if (absent.includes(entry.id)) continue;
    const name = fold(tr(`settingsPage.item.${entry.id}`));
    const synonyms = tr(`settingsPage.words.${entry.id}`).split(/\s+/);
    const section = fold(tr(`settingsPage.section.${entry.section}`));
    const matches = words.every((w) => name.includes(w) || section.includes(w) || synonyms.some((s) => fold(s).startsWith(w)));
    if (!matches) continue;
    const word = name.includes(q) ? null : synonyms.find((s) => fold(s).startsWith(words[0])) ?? null;
    hits.push({ ...entry, word, rank: name.startsWith(q) ? 0 : name.includes(q) ? 1 : 2 });
  }
  return hits.sort((a, b) => a.rank - b.rank).slice(0, MAX_HITS).map(({ rank: _rank, ...hit }) => hit);
}
