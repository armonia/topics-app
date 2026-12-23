/**
 * The project's folder in the system file manager: the first two entries of its
 * context menu (FILE-31). Absent wherever the window would open on a machine the
 * person is not sitting at (`lib/revealInFinder.ts`).
 */
import { FolderOpen, FolderSearch } from 'lucide-react';
import { useToast } from '../Shared/Toast';
import { useT } from '../../hooks/useT';
import { filesApi } from '../../lib/api';
import { errMessage } from '../../lib/errMessage';
import { POPOVER_DIVIDER } from '../../lib/popoverStyles';
import { revealLabelKey, revealOffered } from '../../lib/revealInFinder';
import { shellKind } from '../../lib/shell';
import { serverHttpBase } from '../../lib/shell/net';
import { RowMenuItem } from './RowMenuItem';

export function ProjectFolderMenu({ projectPath, onDone }: { projectPath: string; onDone: () => void }) {
  const tr = useT();
  const toast = useToast();
  if (!revealOffered(shellKind, serverHttpBase())) return null;
  const show = (action: 'reveal' | 'open') => {
    onDone();
    filesApi.reveal(projectPath, action).catch((e: unknown) => {
      toast.error(tr('files.menu.revealFailed', { reason: errMessage(e) }));
    });
  };
  return (
    <>
      <RowMenuItem icon={FolderOpen} label={tr('files.menu.openFolder')} onClick={() => show('open')} testId="project-open-folder" />
      <RowMenuItem icon={FolderSearch} label={tr(revealLabelKey(navigator.platform))} onClick={() => show('reveal')} testId="project-reveal" />
      <div className={POPOVER_DIVIDER} />
    </>
  );
}
