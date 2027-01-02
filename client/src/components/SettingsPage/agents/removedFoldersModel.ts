/** What the «Removed folders» section decides (WORKTREE-09), apart from drawing it. */
import '../../../lib/i18n-settings-words';
import { timeAgo } from '../../../lib/timeAgo';
import type { RemovedFolder, RemovedFolderInside, RemovedFoldersPayload } from '../../../../../shared/removed-folders';

const DAY_MS = 86_400_000;

/** Where Topics uses the system's Trash and nothing is in its own, there is no section. */
export const removedFoldersShown = (list: RemovedFoldersPayload): boolean => list.own || list.folders.length > 0;

/** What heads a row, and the line under it saying what the folder is when the heading does not. */
export function folderWords(folder: Pick<RemovedFolder, 'title' | 'name' | 'files' | 'chat'>, tr: (key: string, vars?: Record<string, string>) => string): { heading: string; line: string | null } {
  const kind = folder.chat ? tr('removedFolders.chat') : folder.files ? tr('removedFolders.files') : tr('removedFolders.copy', { name: folder.name });
  const heading = folder.title ?? (folder.chat || folder.files ? kind : folder.name);
  return { heading, line: heading === kind ? null : kind };
}

/** An evidence folder is named after an id: wherever its path is said, the id is left out. */
export const withoutId = (folder: Pick<RemovedFolder, 'name' | 'files'>, text: string): string =>
  (folder.files && folder.name ? text.split(folder.name).join('…') : text);

/** When a folder was removed. From a week on in days: a row is about seven of them, and
 *  the Italian words for last week come with no article, which no sentence can hold. */
export function removedWhen(at: number, now: number, locale: string): string {
  const days = Math.floor((now - at) / DAY_MS);
  return days < 7 ? timeAgo(at, now, locale) : new Intl.RelativeTimeFormat(locale, { numeric: 'always' }).format(-days, 'day');
}

/** The sentences of the question before a folder is deleted for good, as keys of the catalogue:
 *  what is lost, and what happens to the commits. Those of a repository inside go with it. */
export function insideWords(inside: RemovedFolderInside): { lost: string; commits: string | null } {
  const lost = inside.count === 0 ? 'nothing' : inside.toldByGit ? (inside.count === 1 ? 'one' : 'some') : inside.count === 1 ? 'allOne' : 'all';
  const inner = inside.repositories > 0;
  const commits = inside.toldByGit ? (inner ? 'commitsInner' : 'commits') : inner ? 'commitsLost' : null;
  return { lost: `removedFolders.delete.${lost}`, commits: commits && `removedFolders.delete.${commits}` };
}

interface FolderFate {
  /** A key of the catalogue. */
  key: string;
  n?: number;
}

/** The one sentence of a row: when its folder is deleted, or why it stays. */
export function folderFate(folder: Pick<RemovedFolder, 'deletedAt' | 'keptBy' | 'holdHours'>, now: number): FolderFate {
  if (folder.keptBy === 'card') return { key: 'removedFolders.stays.card' };
  if (folder.keptBy === 'files') return { key: 'removedFolders.stays.files' };
  if (folder.keptBy === 'work') return { key: 'removedFolders.stays.work' };
  if (folder.keptBy === 'off') return { key: 'removedFolders.stays.off' };
  if (folder.keptBy === 'clock' && folder.holdHours !== null) {
    return folder.holdHours <= 1 ? { key: 'removedFolders.stays.clockOne' } : { key: 'removedFolders.stays.clock', n: folder.holdHours };
  }
  const left = folder.deletedAt === null ? Number.NaN : Date.parse(folder.deletedAt) - now;
  // A hold with a code this build does not know: it stays, and the tooltip says why.
  if (Number.isNaN(left)) return { key: 'removedFolders.stays' };
  if (left <= 0) return { key: 'removedFolders.goes.now' };
  if (left < DAY_MS) return { key: 'removedFolders.goes.day' };
  const days = Math.round(left / DAY_MS);
  return days <= 1 ? { key: 'removedFolders.goes.one' } : { key: 'removedFolders.goes.days', n: days };
}
