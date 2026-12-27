/** Under «Archive project» on a folder: what happens to the projects inside, before confirming. */
import { useT } from '../../hooks/useT';
import { boardIdForPath } from '../../lib/board';
import { folderMemberCount, useBoardFamilies } from '../../lib/boardProjectsStore';
import { folderArchiveNote } from '../../lib/folderArchiveNote';

export function FolderArchiveHint({ projectPath }: { projectPath: string }) {
  const tr = useT();
  useBoardFamilies(); // re-render when the family links arrive
  const members = folderMemberCount(boardIdForPath(projectPath));
  if (members === 0) return null;
  return <p data-testid="archive-folder-note" className="max-w-[16rem] px-3 pb-1.5 text-mini text-app-text-secondary">{folderArchiveNote(tr, members)}</p>;
}
