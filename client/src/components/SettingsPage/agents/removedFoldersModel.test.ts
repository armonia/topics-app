/**
 * What a row of «Removed folders» says, and when the section is there at all.
 *
 * @covers WORKTREE-09, CHAT-DELETE-01
 */
import { describe, expect, test } from 'bun:test';
import SETTINGS_EN from '../../../lib/i18n-settings-en';
import SETTINGS_IT from '../../../lib/i18n-settings-it';
import type { RemovedFolder, RemovedFolderInside } from '../../../../../shared/removed-folders';
import { folderFate, folderWords, insideWords, removedFoldersShown, removedWhen, withoutId } from './removedFoldersModel';

const DAY = 86_400_000;
const NOW = Date.parse('2027-01-10T12:00:00.000Z');
const goes = (ms: number) => folderFate({ deletedAt: new Date(NOW + ms).toISOString(), keptBy: null, holdHours: null }, NOW);
const stays = (keptBy: RemovedFolder['keptBy'], holdHours: number | null = null) => folderFate({ deletedAt: null, keptBy, holdHours }, NOW);

describe('removed folders', () => {
  test('a folder that goes says how many days are left', () => {
    expect(goes(7 * DAY - 60_000)).toEqual({ key: 'removedFolders.goes.days', n: 7 });
    expect(goes(5 * DAY)).toEqual({ key: 'removedFolders.goes.days', n: 5 });
    expect(goes(DAY + 3_600_000)).toEqual({ key: 'removedFolders.goes.one' });
    expect(goes(DAY - 1)).toEqual({ key: 'removedFolders.goes.day' });
    expect(goes(-DAY)).toEqual({ key: 'removedFolders.goes.now' });
  });

  test('from a week on the removal is counted in days', () => {
    expect(removedWhen(NOW - 4 * DAY, NOW, 'it')).toBe('4 giorni fa');
    expect(removedWhen(NOW - 7 * DAY, NOW, 'it')).toBe('7 giorni fa');
    expect(removedWhen(NOW - 9 * DAY, NOW, 'it')).toBe('9 giorni fa');
    expect(removedWhen(NOW - 40 * DAY, NOW, 'en')).toBe('40 days ago');
  });

  test('a folder that stays says why, from the code', () => {
    expect(stays('card')).toEqual({ key: 'removedFolders.stays.card' });
    expect(stays('files')).toEqual({ key: 'removedFolders.stays.files' });
    expect(stays('work')).toEqual({ key: 'removedFolders.stays.work' });
    expect(stays('off')).toEqual({ key: 'removedFolders.stays.off' });
    expect(stays('clock', 24)).toEqual({ key: 'removedFolders.stays.clock', n: 24 });
    expect(stays('clock', 1)).toEqual({ key: 'removedFolders.stays.clockOne' });
    expect(stays(null)).toEqual({ key: 'removedFolders.stays' });
  });

  test('a row is headed by the work, never by an id', () => {
    const tr = (key: string, vars?: Record<string, string>) => (SETTINGS_IT as Record<string, string>)[key]!.replace('{name}', vars?.name ?? '');
    const id = '3f2a9c1e-7b44-4d0a-9a51-0c2f6e8b1d77';
    expect(folderWords({ title: 'Impaginare il menu', name: 'amber-otter', files: false, chat: false }, tr)).toEqual({ heading: 'Impaginare il menu', line: 'Copia di lavoro amber-otter' });
    expect(folderWords({ title: null, name: 'amber-otter', files: false, chat: false }, tr)).toEqual({ heading: 'amber-otter', line: 'Copia di lavoro amber-otter' });
    expect(folderWords({ title: 'Bozza del volantino', name: id, files: true, chat: false }, tr)).toEqual({ heading: 'Bozza del volantino', line: 'Immagini e file di prova' });
    expect(folderWords({ title: null, name: id, files: true, chat: false }, tr)).toEqual({ heading: 'Immagini e file di prova', line: null });
    expect(folderWords({ title: 'Regalo per Marta', name: 'Regalo per Marta', files: false, chat: true }, tr)).toEqual({ heading: 'Regalo per Marta', line: 'File di una chat eliminata' });
    expect(folderWords({ title: null, name: '', files: false, chat: true }, tr)).toEqual({ heading: 'File di una chat eliminata', line: null });
    expect(withoutId({ name: id, files: true }, `/a/media/chat-evidence/${id} esiste già`)).toBe('/a/media/chat-evidence/… esiste già');
    expect(withoutId({ name: 'amber-otter', files: false }, '/a/amber-otter')).toBe('/a/amber-otter');
  });

  test('the question before a deletion says what is lost, and never that lost commits stay', () => {
    const of = (count: number, toldByGit: boolean, repositories = 0): RemovedFolderInside => ({ files: [], count, repositories, bytes: count, toldByGit });
    const said = [of(3, true), of(1, true), of(3, false), of(1, false), of(0, true), of(2, true, 1), of(2, false, 1)].map(insideWords);
    const key = (name: string | null) => (name === null ? null : `removedFolders.delete.${name}`);
    expect(said).toEqual(([
      ['some', 'commits'], ['one', 'commits'], ['all', null], ['allOne', null], ['nothing', 'commits'], ['some', 'commitsInner'], ['all', 'commitsLost'],
    ] as const).map(([lost, commits]) => ({ lost: key(lost)!, commits: key(commits) })));
    for (const name of said.flatMap(({ lost, commits }) => [lost, ...(commits ? [commits] : [])])) {
      expect((SETTINGS_IT as Record<string, string>)[name], name).toBeTruthy();
      expect((SETTINGS_EN as Record<string, string>)[name], name).toBeTruthy();
    }
  });

  test('every sentence exists in both languages', () => {
    const said = [goes(5 * DAY), goes(DAY), goes(1), goes(-1), stays('card'), stays('files'), stays('work'), stays('off'), stays('clock', 2), stays('clock', 1), stays(null)];
    for (const key of [...said.map((fate) => fate.key), 'removedFolders.copy', 'removedFolders.files']) {
      expect((SETTINGS_IT as Record<string, string>)[key], key).toBeTruthy();
      expect((SETTINGS_EN as Record<string, string>)[key], key).toBeTruthy();
    }
  });

  test('the section is there when the folders go to Topics\' own Trash, or something is in it', () => {
    const one = { id: 'a' } as RemovedFolder;
    expect(removedFoldersShown({ own: false, folders: [] })).toBe(false);
    expect(removedFoldersShown({ own: true, folders: [] })).toBe(true);
    expect(removedFoldersShown({ own: false, folders: [one] })).toBe(true);
  });
});
