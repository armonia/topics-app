import { useCallback, useRef, useState } from 'react';
import { Archive, ArchiveRestore, Plus } from 'lucide-react';
import { useT } from '../../hooks/useT';
import { getProjectLabel } from '../../lib/projectLabel';
import { POPOVER_ITEM } from '@/lib/popoverStyles';
import { ROW_ACTION_BOX, ROW_ACTION_GLYPH, ROW_ACTIONS, SIDEBAR_HOVER } from '@/lib/selectionStyles';
import type { PaneType } from '@/types';
import { usePendingActionStatus } from '../../contexts/PendingActionContext';
import { DropdownPortal } from '@/components/Shared/DropdownPortal';
import { PendingActionProgressOverlay } from '../Shared/PendingActionProgressOverlay';
import { PendingActionRing } from '../Shared/PendingActionRing';
import { FolderArchiveHint } from './FolderArchiveHint';
import { MissingFolderHint } from './MissingFolderHint';
import { TabStateRing } from './TabStateRing';

/**
 * The «+» of a project's row under a finger: a tab, and the archive, which a mouse
 * has beside it. It is NOT the project's menu: that one opens by holding the row
 * down, and is the right click's (`LongPressRow`).
 */
interface TouchProjectAddMenuProps {
  pp: string;
  allArchived: boolean;
  onNewTopicInProject?: (projectPath: string) => void;
  onAddProjectPane?: (projectPath: string, type: PaneType, subType?: string) => void;
  onArchiveProject?: (projectPath: string, archive: boolean) => Promise<boolean>;
}

function TouchProjectAddMenu({ pp, allArchived, onNewTopicInProject, onAddProjectPane, onArchiveProject }: TouchProjectAddMenuProps) {
  const tr = useT();
  const overflowBtnRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);

  const hasAddItems = !!(onNewTopicInProject || onAddProjectPane);
  const hasProjectActions = !!onArchiveProject;

  return (
    <div className="relative">
      <button
        ref={overflowBtnRef}
        onClick={(e) => { e.stopPropagation(); setOpen(!open); }}
        // Transparent at rest like every control of the column: `bg-surface` is the
        // ground of a PANE, one step above the one this row sits on.
        // `tap-expand-y` and not `tap-expand`: 44 wide would take the badge and the
        // time before it. It grows in height only.
        className={`tap-expand-y flex-shrink-0 ${ROW_ACTION_BOX} flex items-center justify-center rounded-md text-app-text-muted hover:text-app-text transition-colors ${SIDEBAR_HOVER}`}
        title={tr('sidebar.newInProject')}
      >
        <Plus size={14} />
      </button>
      <DropdownPortal open={open} anchorRef={overflowBtnRef} onClose={close}>
        {onAddProjectPane && (
          <button onClick={(e) => { e.stopPropagation(); onAddProjectPane(pp, 'browser'); close(); }} className={POPOVER_ITEM} data-testid="project-new-tab">
            <Plus size={14} className="flex-shrink-0" />
            <span className="flex-1 text-left">{tr('newTab.title')}</span>
          </button>
        )}
        {/* Divider before project-level actions — only when both halves render. */}
        {hasAddItems && hasProjectActions && <div className="h-px bg-app-border mx-2 my-1" />}
        {onArchiveProject && (
          <button onClick={(e) => { e.stopPropagation(); onArchiveProject(pp, !allArchived); close(); }} className={POPOVER_ITEM}>
            {allArchived ? <ArchiveRestore size={14} className="flex-shrink-0" /> : <Archive size={14} className="flex-shrink-0" />}
            <span className="flex-1 text-left">{allArchived ? tr('sidebar.restoreProject') : tr('sidebar.archiveProject')}</span>
          </button>
        )}
        {onArchiveProject && !allArchived && <FolderArchiveHint projectPath={pp} />}
        <MissingFolderHint projectPath={pp} />
      </DropdownPortal>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Project archive button — extracted so we can call usePendingActionStatus
 * for the inline check + countdown ring (replaces the Archive icon during
 * the 3 s soft-archive window). Lives at module scope because hooks can't
 * be called inside the projects.map(...) render loop above. */

interface ProjectArchiveButtonProps {
  projectPath: string;
  allArchived: boolean;
  onArchive: (projectPath: string, archive: boolean) => Promise<boolean>;
}

function ProjectArchiveButton({ projectPath, allArchived, onArchive }: ProjectArchiveButtonProps) {
  const tr = useT();
  // Only the archive direction goes through the countdown — restoring is
  // immediate (consistent with TopicItem and the App-level wrappers).
  const status = usePendingActionStatus(allArchived ? null : `archive-project:${projectPath}`);

  // One ring for its three states: the rail keeps it lit while the countdown runs
  // (`data-pending`), wherever the mouse is, or the undo would be out of reach.
  return (
    <PendingActionRing
      status={status}
      done={allArchived}
      size={ROW_ACTION_GLYPH}
      boxClassName={ROW_ACTION_BOX}
      onIdleClick={() => onArchive(projectPath, true)}
      onDoneClick={() => onArchive(projectPath, false)}
      idleTitle={tr('names.archiveProject')}
      idleAriaLabel={tr('names.archiveProjectNamed', { name: projectPath })}
      pendingTitle={tr('names.undoArchive')}
      pendingAriaLabel={tr('names.undoArchiveNamed', { name: projectPath })}
      doneTitle={tr('sidebar.restoreProject')}
      doneAriaLabel={`${tr('sidebar.restoreProject')} ${projectPath}`}
    />
  );
}

/**
 * THE COMMANDS of a project's row: the «+» under a finger, then the circle, always
 * last. `data-pending` keeps the circle lit while a countdown runs, or the undo
 * would leave with the mouse. With a mouse the «+» comes before the pills
 * (`.row-add`, index.css).
 */
export function ProjectRowActions({
  pp, allArchived, isTouch,
  onArchiveProject, onNewTopicInProject, onAddProjectPane,
  onCloseTab, onForgetClosed, paneId,
}: {
  pp: string;
  allArchived: boolean;
  isTouch: boolean;
  /** The project tab is open: the circle closes it. */
  onCloseTab?: () => void;
  /** The project tab is closed and kept as a closed row: the circle archives
   *  the row (its record), not the project's chats. */
  onForgetClosed?: () => void;
  paneId: string;
  onArchiveProject?: (projectPath: string, archive: boolean) => Promise<boolean>;
  onNewTopicInProject?: (projectPath: string) => void;
  onAddProjectPane?: (projectPath: string, type: PaneType, subType?: string) => void;
}) {
  const archiveStatus = usePendingActionStatus(allArchived ? null : `archive-project:${pp}`);
  const forgetStatus = usePendingActionStatus(onForgetClosed ? `forget-closed:${paneId}` : null);
  const status = archiveStatus ?? forgetStatus;
  const hasAdd = !!(onNewTopicInProject || onAddProjectPane);
  if (!hasAdd && !onArchiveProject) return null;
  return (
    <span className={`${ROW_ACTIONS} project-actions`} data-pending={status ? 'true' : undefined}>
      {hasAdd && isTouch && (
        <TouchProjectAddMenu
          pp={pp}
          allArchived={allArchived}
          onNewTopicInProject={onNewTopicInProject}
          onAddProjectPane={onAddProjectPane}
          onArchiveProject={onArchiveProject}
        />
      )}
      {onCloseTab || onForgetClosed ? (
        <TabStateRing paneId={paneId} name={getProjectLabel(pp)} onCloseTab={onCloseTab} onForgetClosed={onForgetClosed} />
      ) : onArchiveProject && (
        <ProjectArchiveButton
          projectPath={pp}
          allArchived={allArchived}
          onArchive={onArchiveProject}
        />
      )}
    </span>
  );
}

/**
 * Sub-component used as a direct child of the project header row in
 * TopicTree (pos: relative on that row) so the progress fill aligns to
 * the row's bounds. Lives at module scope for the same hook-rule reason
 * as ProjectArchiveButton.
 */
export function ProjectRowPendingOverlay({ projectPath, paneId }: { projectPath: string; paneId: string }) {
  const archive = usePendingActionStatus(`archive-project:${projectPath}`);
  // A closed project row archived from its circle (its closed record).
  const forget = usePendingActionStatus(`forget-closed:${paneId}`);
  const status = archive ?? forget;
  if (!status) return null;
  return <PendingActionProgressOverlay status={status} />;
}
