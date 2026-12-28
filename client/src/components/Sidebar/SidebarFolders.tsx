/**
 * The person's folders at the top of the column: a header per folder, what it
 * holds under it. The rows themselves are the column's own (`renderRow`).
 * A shut folder says how many of its chats wait for an answer and how many work,
 * every level summed.
 */
import { useState, type ReactNode } from 'react';
import { Folder, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { folderPinKey } from '../../../../shared/sidebar-folders';
import { useT } from '../../hooks/useT';
import { useConfirm } from '../../hooks/useConfirm';
import { useFolderActions } from '../../hooks/useFolderActions';
import { useLongPress, openContextMenuAt } from '../../hooks/useLongPress';
import { useMobile } from '../../hooks/useMobile';
import { ContextMenuPortal } from '../Shared/ContextMenuPortal';
import { NotificationBadge } from '../Shared/NotificationBadge';
import { DisclosureRowButton } from '../Shared/DisclosureRowButton';
import { sidebarRowCard, rowIndent, ROW_H, ROW_PX, ROW_GAP, ROW_INSET, COLUMN_GAP, SIDEBAR_INDENT_STEP, TAB_LABEL, ROW_CHEVRON_SLOT } from '../../lib/selectionStyles';
import { POPOVER_DIVIDER } from '../../lib/popoverStyles';
import type { FolderNode } from '../../lib/sidebarFolderRows';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import { rememberDraggedFolder, FOLDER_DRAG_TYPE } from './useSidebarFolderDrag';
import { MoveToFolderEntries } from './MoveToFolderEntries';
import { RowMenuItem } from './RowMenuItem';
import { FoldArrow } from '../../ui/primitives/FoldArrow';

export interface FolderCounts { waiting: number; working: number }

interface Props {
  nodes: FolderNode[];
  renderRow: (item: SidebarItem) => ReactNode;
  countsOf: (items: SidebarItem[]) => FolderCounts;
  /** A search is on: every folder that matched is drawn open. */
  searching: boolean;
  /** The pinned keys; a folder's pin is a shortcut to it. */
  pinned: ReadonlySet<string>;
  onTogglePin?: (key: string) => void;
}

export function SidebarFolders({ nodes, ...rest }: Props) {
  if (nodes.length === 0) return null;
  return (
    <div data-testid="sidebar-folders" className="flex flex-shrink-0 flex-col">
      {nodes.map((node) => <FolderBlock key={node.folder.id} node={node} {...rest} />)}
    </div>
  );
}

function FolderBlock({ node, renderRow, countsOf, searching, pinned, onTogglePin }: Omit<Props, 'nodes'> & { node: FolderNode }) {
  const tr = useT();
  const confirm = useConfirm();
  const { setOpen, edit, remove } = useFolderActions();
  const { isTouch } = useMobile();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const press = useLongPress(openContextMenuAt, { enabled: isTouch });
  const { folder } = node;
  const open = folder.open || searching;
  const pinKey = folderPinKey(folder.id);
  const counts = open ? null : countsOf(node.items);

  return (
    <div data-sidebar-folder={folder.id} data-testid={`sidebar-folder-${folder.name}`} data-folder-level={node.depth} className="flex flex-col">
      <div
        data-sidebar-flip=""
        data-sidebar-folder-head={folder.id}
        draggable={!isTouch}
        onDragStart={(e) => {
          e.stopPropagation();
          e.dataTransfer.setData(FOLDER_DRAG_TYPE, folder.id);
          e.dataTransfer.effectAllowed = 'move';
          rememberDraggedFolder(folder.id);
        }}
        onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY }); }}
        {...press.handlers}
        data-pressing={press.pressed || undefined}
        className={`group flex items-center ${ROW_H} ${ROW_PX} ${sidebarRowCard({})}`}
      >
        <DisclosureRowButton
          testId={`folder-toggle-${folder.name}`}
          open={open}
          onClick={() => { if (!press.consumeClick()) setOpen(folder.id, !folder.open); }}
          className={`flex h-full min-w-0 flex-1 items-center ${ROW_GAP} text-left`}
        >
          <span className={ROW_CHEVRON_SLOT}><FoldArrow open={open} className="text-app-text-secondary" /></span>
          {folder.icon
            ? <span aria-hidden="true" className="w-3.5 flex-shrink-0 text-center leading-none">{folder.icon}</span>
            : <Folder size={14} className="flex-shrink-0 text-app-text-secondary" style={folder.color ? { color: folder.color, fill: `${folder.color}33` } : undefined} />}
          <span className={`${TAB_LABEL} min-w-0 truncate`} data-row-name="folder">{folder.name}</span>
        </DisclosureRowButton>
        {counts && counts.working > 0 && (
          <span data-testid="folder-working" title={tr('folders.working', { n: counts.working })} aria-label={tr('folders.working', { n: counts.working })} className="flex flex-shrink-0 items-center gap-1 text-mini tabular-nums text-app-text-secondary">
            <span aria-hidden="true" className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
            {counts.working}
          </span>
        )}
        {counts && counts.waiting > 0 && (
          <span data-testid="folder-waiting" title={tr('folders.waiting', { n: counts.waiting })} aria-label={tr('folders.waiting', { n: counts.waiting })}>
            <NotificationBadge count={counts.waiting} />
          </span>
        )}
      </div>

      {open && (
        <div className="flex flex-col" data-sidebar-folder-body="" style={{ gap: COLUMN_GAP / 2, paddingBottom: COLUMN_GAP / 2 }}>
          {node.entries.map((entry) => ('folder' in entry ? (
            <div key={entry.folder.folder.id} style={{ marginLeft: SIDEBAR_INDENT_STEP }}>
              <FolderBlock node={entry.folder} renderRow={renderRow} countsOf={countsOf} searching={searching} pinned={pinned} onTogglePin={onTogglePin} />
            </div>
          ) : (
            // A project's row is a card: it ends where the loose cards do. A chat row brings its own inset.
            <div key={entry.item.id} data-folder-entry={entry.item.id} data-folder-id={folder.id} className="flex flex-col" style={entry.item.type === 'project' ? { paddingRight: ROW_INSET } : undefined}>
              {renderRow(entry.item)}
            </div>
          )))}
          {node.entries.length === 0 && (
            <div className="py-1 text-mini text-app-text-muted" style={{ paddingLeft: rowIndent(1) }}>{tr('folders.empty')}</div>
          )}
        </div>
      )}

      {menu && (
        <ContextMenuPortal open x={menu.x} y={menu.y} onClose={() => setMenu(null)} testId="folder-menu">
          <RowMenuItem icon={Pencil} label={tr('folders.editEntry')} testId="folder-edit" onClick={() => { setMenu(null); edit(folder.id); }} />
          <MoveToFolderEntries entry={{ folder: folder.id }} onDone={() => setMenu(null)} />
          {onTogglePin && (
            <RowMenuItem
              icon={pinned.has(pinKey) ? PinOff : Pin}
              label={tr(pinned.has(pinKey) ? 'tab.menu.unpin' : 'tab.menu.pin')}
              testId="folder-pin"
              onClick={() => { setMenu(null); onTogglePin(pinKey); }}
            />
          )}
          <div className={POPOVER_DIVIDER} />
          <RowMenuItem
            icon={Trash2}
            label={tr('folders.delete')}
            testId="folder-delete"
            onClick={() => {
              setMenu(null);
              void confirm({ title: tr('folders.delete'), body: tr('folders.deleteBody', { name: folder.name }), confirmLabel: tr('folders.delete') })
                .then((yes) => {
                  if (!yes) return;
                  // Its shortcut goes with it.
                  if (pinned.has(pinKey)) onTogglePin?.(pinKey);
                  remove(folder.id);
                });
            }}
          />
        </ContextMenuPortal>
      )}
    </div>
  );
}
