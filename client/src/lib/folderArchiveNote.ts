import type { useT } from '../hooks/useT';

/** What archiving a folder does to the projects inside it: they stay, one level up. */
export function folderArchiveNote(tr: ReturnType<typeof useT>, members: number): string {
  return members === 1 ? tr('sidebar.archiveFolderNote.one') : tr('sidebar.archiveFolderNote.many', { count: members });
}
