/**
 * @covers SETPAGE-15
 *
 * Reading a file written by someone else: nothing outside the registry, every
 * value checked, what costs more left unticked.
 */
import { describe, expect, test } from 'bun:test';
import { buildSettingsFile, FILE_FORMAT, FILE_MAX_BYTES, FILE_VERSION, planImport, type ImportPlan } from './settingsFile';
import { startValues } from './testSupport';
import type { SettingsValues } from './model';

const file = (settings: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  JSON.stringify({ format: FILE_FORMAT, version: FILE_VERSION, settings, ...over });

function plan(settings: Record<string, unknown>, values: SettingsValues = startValues()): ImportPlan {
  const read = planImport(file(settings), values);
  if ('problem' in read) throw new Error(read.problem);
  return read;
}

/** Everything a file carries, written out: a value added to the file has to be added here by hand. */
const IN_FILE = [
  'theme', 'fontSize', 'density', 'chatWidth', 'language',
  'tabs', 'order', 'boardRow', 'archived', 'closeArchives', 'pinnedClosable', 'footMemory', 'footCpu', 'footFps',
  'notices', 'topicsSound', 'noticeWhileOpen',
  ...['decide', 'broken', 'quota', 'look', 'finished'].flatMap((type) => [`noticeChannels.${type}`, `noticeSound.${type}`, `noticeRepeat.${type}`]),
  'noticeVolume', 'noticeAgain', 'quietHours', 'dockCount', 'finishedSeen',
  'sessionModel', 'effort', 'fast', 'subagentModel', 'commandLimit', 'mediaCleanup', 'cleanup.proofDays', 'cleanup.videoDays',
  'subagentCap.child', 'subagentCap.chain', 'subagentCap.parent', 'diskFloor', 'copiesPerProject', 'idleBranch', 'quarantineDays',
  'otherCopies', 'rustBuild', 'finishedPhrases', 'browserCacheCleanup', 'browserAllCleanup', 'browserCleanupDays',
];

describe('the exported file', () => {
  test('holds a name, a version and only the values that may travel', () => {
    const values = startValues();
    values.app = { ...values.app!, worktreeRoot: '/somewhere/copies', agentDeletableFolders: '/somewhere/cache', timeZone: 'Europe/Rome', calendarEnabled: true };
    values.local = { ...values.local, mutedProjects: ['/somewhere/project'], keepLiveSites: ['http://localhost:4600'], sidebarWidth: 400 };
    const text = buildSettingsFile(values);
    const written = JSON.parse(text) as { format: string; version: number; settings: Record<string, unknown> };
    expect([written.format, written.version]).toEqual([FILE_FORMAT, FILE_VERSION]);
    expect(Object.keys(written.settings)).toEqual(IN_FILE);
    expect(text).not.toContain('somewhere');
    expect(text).not.toContain('localhost');
  });

  test('exported and read back on the same installation, nothing would change', () => {
    const values = startValues();
    values.local = { ...values.local, fontSize: 16 };
    values.app = { ...values.app!, sessionDefaultProvider: 'claude-code', sessionDefaultModel: 'a-model-since-withdrawn', subagentChildCap: 0 };
    values.notices = { ...values.notices!, ownSound: 'bell.wav' };
    values.notices.types.look!.sound.id = 'own';
    const read = planImport(buildSettingsFile(values), values) as ImportPlan;
    expect([read.rows, read.refused, read.unknown, read.missingSound]).toEqual([[], [], [], []]);
  });

  test('a ceiling written in money stays out of the file', () => {
    const values = startValues();
    values.app = { ...values.app!, subagentCapUnit: 'currency', subagentChildCap: 15 };
    expect(buildSettingsFile(values)).not.toContain('subagentCap');
  });
});

describe('a file written by someone else', () => {
  test('too large, unreadable, foreign or newer is one problem each', () => {
    const values = startValues();
    expect(planImport(' '.repeat(FILE_MAX_BYTES + 1), values)).toEqual({ problem: 'tooBig' });
    expect(planImport('not json', values)).toEqual({ problem: 'unreadable' });
    expect(planImport('[1]', values)).toEqual({ problem: 'foreign' });
    expect(planImport(file({}, { format: 'something-else' }), values)).toEqual({ problem: 'foreign' });
    expect(planImport(file({}, { version: 2 }), values)).toEqual({ problem: 'newer' });
    expect(planImport(file({}, { version: '1' }), values)).toEqual({ problem: 'foreign' });
  });

  test('names outside the registry are skipped and said, never written', () => {
    const read = plan({
      calendarFeedUrl: 'https://example.test/private.ics', claudeCodePermissionMode: 'bypassPermissions',
      copiesFolder: '/tmp/x', deletableFolders: ['/'], timeZone: 'Europe/Rome', __proto__x: 1, constructor: 1,
      mailboxes: '[]', defaultPermissionPolicy: 'allow', fontSize: 14,
    });
    expect(read.rows.map((r) => r.entry.id)).toEqual(['fontSize']);
    expect(read.unknown).toEqual(['calendarFeedUrl', 'claudeCodePermissionMode', 'copiesFolder', 'deletableFolders', 'timeZone', '__proto__x', 'constructor', 'mailboxes', 'defaultPermissionPolicy']);
    expect(read.unknownCount).toBe(9);
    expect(plan(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`later${i}`, 1]))).unknownCount).toBe(30);
  });

  test('a value of the wrong type, out of range or off the list is refused', () => {
    const bad: Record<string, unknown> = {
      theme: 'neon', fontSize: 40, density: 1, chatWidth: 100, language: 'fr', tabs: 'bottom', order: 'random', boardRow: 'yes',
      notices: 0, 'noticeChannels.decide': { mac: 1, phone: true }, 'noticeSound.decide': 'airhorn', 'noticeRepeat.decide': 9,
      noticeVolume: { decide: 101 }, quietHours: { decide: { from: '25:00', to: '08:00' } }, dockCount: 'all', finishedSeen: -1,
      sessionModel: { provider: 'nobody', model: null }, effort: 'extreme', fast: 'on', subagentModel: 'gpt', commandLimit: 1.5,
      mediaCleanup: null, 'cleanup.proofDays': 0, 'subagentCap.child': '10', diskFloor: 0, copiesPerProject: 10_000, idleBranch: null,
      quarantineDays: 91, otherCopies: 'all', rustBuild: 'none', finishedPhrases: ['ok', 'two\nlines'], browserCleanupDays: 1,
    };
    const read = plan(bad);
    expect(read.rows).toEqual([]);
    expect(read.refused.map((e) => e.id)).toEqual(Object.keys(bad));
    expect(plan({ sessionModel: { provider: 'claude-code', model: 'not-in-the-catalogue' } }).refused).toHaveLength(1);
    expect(plan({ noticeVolume: { everything: 10 } }).refused).toHaveLength(1);
  });

  test('what deletes or spends more arrives unticked, with the reason', () => {
    const read = plan({
      mediaCleanup: true, 'cleanup.proofDays': 1, browserAllCleanup: true, browserCleanupDays: 7, copiesPerProject: 5, idleBranch: 1,
      quarantineDays: 1, diskFloor: 2, fast: true, effort: 'max', 'subagentCap.child': 0, 'subagentCap.chain': 90, commandLimit: 0,
      finishedPhrases: ['puoi chiuderla', 'ok'], fontSize: 14,
    });
    expect(Object.fromEntries(read.rows.map((r) => [r.entry.id, r.caution]))).toEqual({
      fontSize: null, fast: 'spends', effort: 'spends', commandLimit: 'runsLonger', mediaCleanup: 'deletes', 'cleanup.proofDays': 'deletes',
      'subagentCap.child': 'spends', 'subagentCap.chain': 'spends', diskFloor: 'fillsDisk', copiesPerProject: 'deletes', idleBranch: 'deletes',
      quarantineDays: 'deletes', finishedPhrases: 'archives', browserAllCleanup: 'deletes', browserCleanupDays: 'deletes',
    });
  });

  test('what deletes or spends less arrives ticked', () => {
    const values = startValues();
    values.app = { ...values.app!, sessionDefaultFast: true, sessionDefaultEffort: 'max' };
    const read = plan({ fast: false, effort: 'low', 'cleanup.proofDays': 30, copiesPerProject: 50, 'subagentCap.child': 2, commandLimit: 5 }, values);
    expect(read.rows.map((r) => r.caution)).toEqual([null, null, null, null, null, null]);
  });

  test('what the file does not name stays, type by type too', () => {
    const values = startValues();
    values.notices!.types.broken!.sound.volume = 30;
    const read = plan({ noticeVolume: { decide: 80 } }, values);
    expect(read.rows).toHaveLength(1);
    expect(read.rows[0]!.next).toMatchObject({ decide: 80, broken: 30, quota: 50 });
  });

  test('a sound of one’s own that is not here becomes «Classic», said before applying', () => {
    const values = startValues();
    values.notices!.types.decide!.sound.id = 'glow';
    const read = plan({ 'noticeSound.decide': 'own', 'noticeSound.broken': 'own' }, values);
    // «broken» is already on «Classic»: no row, but it is named all the same.
    expect(read.rows.map((r) => [r.entry.id, r.next, r.note])).toEqual([['noticeSound.decide', 'classic', 'ownSoundMissing']]);
    expect(read.missingSound.map((e) => e.id)).toEqual(['noticeSound.decide', 'noticeSound.broken']);
  });
});
