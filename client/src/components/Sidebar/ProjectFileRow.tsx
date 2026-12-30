/**
 * A file, or the log of a process, open in a tab of a project: a row under the
 * project like its pages and its terminals (SIDEBAR-FILE-01).
 *
 * The glyph is the file's own, in the ink of every other row: here a colour says
 * a state, not a kind.
 */
import { TerminalSquare } from 'lucide-react';
import type { SidebarItem } from '@/lib/buildSidebarItems';
import { getFileIconDef } from '@/lib/fileIcons';
import { ROW_EXIT_ATTR } from '@/lib/rowExit';
import { GO_TO_PANE_EVENT, type GoToPaneDetail } from '@/lib/windowTabs';
import { closeProjectPane } from '@/lib/projectTabRequests';
import { ROW_GLYPH, ROW_LEAD_SLOT, TAB_LABEL_TYPE } from '@/lib/selectionStyles';
import { DoorRow } from './DoorRow';
import { RowEnd } from './RowEnd';
import { RowSplitMap } from './RowSplitMap';

export function ProjectFileRow({ item, depth, isInFront }: {
  item: SidebarItem;
  depth: number;
  /** Is this tab the one in front, inside this folder's window? */
  isInFront: (folder: string, paneId: string) => boolean;
}) {
  const { name, path, kind, folder, paneIds } = item.file!;
  // A file and its diff are one row: it stands for the one in front, else for the file.
  const front = paneIds.find((id) => isInFront(folder, id));
  const paneId = front ?? paneIds[0]!;
  const Icon = kind === 'process-log' ? TerminalSquare : getFileIconDef(name).icon;
  const open = () => {
    window.dispatchEvent(new CustomEvent<GoToPaneDetail>(GO_TO_PANE_EVENT, { detail: { paneId, inProject: folder } }));
  };
  return (
    <DoorRow
      paneId={paneId}
      name={name}
      testId="sidebar-project-file"
      title={path ?? name}
      focused={!!front}
      open
      depth={depth}
      onOpen={open}
      onClose={() => closeProjectPane(folder, paneId, name)}
      rowProps={{ [ROW_EXIT_ATTR]: item.id, 'data-pane-id': paneId, 'data-front': front ? true : undefined }}
    >
      <span className={ROW_LEAD_SLOT} data-row-glyph-slot="glyph">
        <Icon size={ROW_GLYPH} aria-hidden="true" className="text-app-text-secondary" />
      </span>
      <span className={`${TAB_LABEL_TYPE} min-w-0 flex-1 truncate`} data-row-name="file">{name}</span>
      <RowSplitMap paneId={paneId} />
      <RowEnd state="still" />
    </DoorRow>
  );
}
