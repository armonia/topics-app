/**
 * The person's folders at the top of the column: a header per folder, what it
 * holds under it. The rows themselves are the column's own (`renderRow`).
 *
 * A folder has the shape of a project (LAYOUT-47, LAYOUT-48): the arrow first,
 * the one state after the name, the counts in round pills, on the project's card.
 * Shut or open it counts what is inside, every level summed, each thing once;
 * shut it wears the colour of the most urgent state, open it is quieter.
 */
import { useState, type ReactNode } from 'react';
import { Kanban, Pencil, Pin, PinOff, Trash2 } from 'lucide-react';
import { folderPinKey } from '../../../../shared/sidebar-folders';
import { useT } from '../../hooks/useT';
import { useConfirm } from '../../hooks/useConfirm';
import { useFolderActions } from '../../hooks/useFolderActions';
import { useLongPress, openContextMenuAt } from '../../hooks/useLongPress';
import { useMobile } from '../../hooks/useMobile';
import { ContextMenuPortal } from '../Shared/ContextMenuPortal';
import { DisclosureRowButton } from '../Shared/DisclosureRowButton';
import { DisclosureBody } from '../Chat/DisclosureBody';
import { FolderGlyph } from './FolderGlyph';
import { FoldArrow } from '../../ui/primitives/FoldArrow';
import { ownTint } from '../../lib/ownTint';
import { sidebarRowCard, rowIndent, ROW_CARD, ROW_CHEVRON_HIT, ROW_CHEVRON_SLOT, ROW_GAP, ROW_GLYPH, ROW_GLYPH_SLOT, ROW_HEAD, ROW_PX, ROW_WIDTH_SCOPE, TAB_LABEL } from '../../lib/selectionStyles';
import { rowState } from '../../lib/rowState';
import { openChatWithQuestions } from '../../state/chatQuestions';
import type { AttentionTier } from '../../types';
import { POPOVER_DIVIDER } from '../../lib/popoverStyles';
import type { FolderNode } from '../../lib/sidebarFolderRows';
import type { SidebarItem } from '../../lib/buildSidebarItems';
import { rememberDraggedFolder, FOLDER_DRAG_TYPE } from './useSidebarFolderDrag';
import { MoveToFolderEntries } from './MoveToFolderEntries';
import { RowMenuItem } from './RowMenuItem';
import { FolderRowShell, NestedFolderShell, ProjectShell } from './ProjectShell';
import { RowCounts, type RowSegment } from './RowCounts';
import { RowEnd, RowSign } from './RowEnd';
import { totalSegments } from './useRowTotals';
import { allGoing, anyAsks, tierWith, wantingState, wantingWords, type RowTotals } from './rowTotals';
import { useAsked } from './useChatCounts';

export interface FolderCounts {
  /** The most urgent lit state inside. */
  tier: AttentionTier | null;
  /** Some chat works, drawn or not. */
  working: number;
  /** Some chat only waits for something that is not the person, drawn or not. */
  waits: number;
  /** The chats inside, at any depth: their questions are the folder's. */
  chats: string[];
  /** Open cards on the boards of the projects inside, and those that wait for the person. */
  cards: number;
  cardsWaiting: number;
  cardsWorking: number;
  lastActivity: number;
  /** The rows inside, summed. */
  totals: RowTotals;
}

interface Props {
  nodes: FolderNode[];
  renderRow: (item: SidebarItem) => ReactNode;
  countsOf: (items: SidebarItem[]) => FolderCounts;
  holdsFront: (items: SidebarItem[]) => boolean;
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

function FolderBlock({ node, renderRow, countsOf, holdsFront, searching, pinned, onTogglePin }: Omit<Props, 'nodes'> & { node: FolderNode }) {
  const tr = useT();
  const confirm = useConfirm();
  const { setOpen, edit, remove } = useFolderActions();
  const { isTouch } = useMobile();
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const press = useLongPress(openContextMenuAt, { enabled: isTouch });
  const { folder } = node;
  const open = folder.open || searching;
  const Shell = node.depth > 1 ? NestedFolderShell : ProjectShell;
  const pinKey = folderPinKey(folder.id);
  const counts = countsOf(node.items);
  const front = !open && holdsFront(node.items);
  const { first } = useAsked(counts.chats);
  const { working: atWork, wanting } = counts.totals;
  const most = wantingState(wanting);
  const words = wantingWords(tr, wanting);
  const state = rowState({ tier: tierWith(counts.tier, wanting), working: !open && (atWork > 0 || counts.working > 0), waiting: !open && (counts.totals.waiting > 0 || counts.waits > 0), asks: anyAsks(wanting), news: wanting.length });
  const lit = state === 'needs-you' || state === 'unread';
  const toggle = () => { if (!press.consumeClick()) setOpen(folder.id, !folder.open); };
  const all = counts.cards === 1 ? tr('sidebar.cards.one') : tr('sidebar.cards.many', { n: counts.cards });
  const segments: RowSegment[] = [
    ...totalSegments(tr, counts.totals, 'folder', {
      id: 'cards', icon: Kanban, n: counts.cards, split: { waiting: counts.cardsWaiting, working: counts.cardsWorking }, urgent: counts.cardsWaiting > 0, working: counts.cardsWorking > 0, testId: 'folder-board',
      label: [all, counts.cardsWaiting > 0 && tr('attention.board.waiting', { n: counts.cardsWaiting }), counts.cardsWorking > 0 && tr('board.counts.working', { n: counts.cardsWorking })].filter(Boolean).join(' · '),
    }, { onPress: toggle, expanded: open }),
  ];

  return (
    <div data-sidebar-folder={folder.id} data-testid={`sidebar-folder-${folder.name}`} data-folder-level={node.depth} className="flex flex-col">
      {/* The project's own card; a folder inside a folder has the same one on its parent's, so what is open always reads as wrapped. */}
      <Shell open={open} tint={folder.color} own={ownTint(folder.id)}>
        <div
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
          data-attention={counts.tier ?? undefined}
          data-front={front || undefined}
          className={`group ${ROW_CARD} ${ROW_WIDTH_SCOPE} flex items-center ${ROW_GAP} ${ROW_HEAD} ${ROW_PX} select-none ${sidebarRowCard({ focused: front, inline: true })}`}
        >
          <DisclosureRowButton
            testId={`folder-chevron-${folder.name}`}
            label={tr(open ? 'sidebar.foldNamed' : 'sidebar.unfoldNamed', { name: folder.name })}
            open={open}
            onClick={toggle}
            className={`${ROW_CHEVRON_SLOT} coarse:h-11 coarse:-my-0.5 coarse:self-center text-app-text-secondary hover:text-app-text transition-colors ${ROW_CHEVRON_HIT} tap-expand-y`}
          >
            <FoldArrow open={open} />
          </DisclosureRowButton>
          <DisclosureRowButton
            testId={`folder-toggle-${folder.name}`}
            open={open}
            onClick={toggle}
            // Hugs its name, as a project's: the time leaves before a letter of it does (`.row-end`).
            className={`flex h-full min-w-0 shrink items-center ${ROW_GAP} text-left ${TAB_LABEL}`}
          >
            <span className={ROW_GLYPH_SLOT} data-row-glyph-slot="folder" aria-hidden="true">
              <FolderGlyph icon={folder.icon} color={folder.color} size={ROW_GLYPH} />
            </span>
            <span className={`truncate ${lit ? 'font-semibold text-app-text' : ''}`} data-row-name="folder">{folder.name}</span>
          </DisclosureRowButton>
          <RowSign
            state={state}
            // Its rows with something for the person, as its projects count them (LAYOUT-47).
            count={wanting.length}
            going={counts.tier !== 'needs-you' && allGoing(wanting)}
            inside={{ n: wanting.length, state: most, words }}
            label={state === 'working' ? tr('folders.working', { n: Math.max(1, atWork) }) : words || undefined}
            onPress={most === 'needs-you' && first ? () => openChatWithQuestions(first) : undefined}
            atWork={atWork}
            open={open}
            testId={state === 'needs-you' ? 'folder-waiting' : undefined}
          />
          {/* The empty stretch between the name and the counts answers like the name, and keeps the same air as on a project. */}
          <span aria-hidden="true" className="flex-1 self-stretch min-w-2 -mx-2" onClick={toggle} />
          <RowCounts segments={segments} name={folder.name} lead={16} whole quiet={open} yields={atWork > 0 && wanting.length > 0} />
          <RowEnd state={state} last={counts.lastActivity || null} plain={open} />
        </div>

        <DisclosureBody open={open} className="project-rows flex flex-col" followContent={false}>
          {() => (
            <div data-sidebar-folder-body="" className="flex flex-col">
              {node.entries.map((entry) => ('folder' in entry ? (
                <FolderBlock key={entry.folder.folder.id} node={entry.folder} renderRow={renderRow} countsOf={countsOf} holdsFront={holdsFront} searching={searching} pinned={pinned} onTogglePin={onTogglePin} />
              ) : (
                <div key={entry.item.id} data-folder-entry={entry.item.id} data-folder-id={folder.id} className="flex flex-col">
                  {entry.item.type === 'project' ? renderRow(entry.item) : <FolderRowShell>{renderRow(entry.item)}</FolderRowShell>}
                </div>
              )))}
              {node.entries.length === 0 && (
                <div className="py-1 text-mini text-app-text-muted" style={{ paddingLeft: rowIndent(1) }}>{tr('folders.empty')}</div>
              )}
            </div>
          )}
        </DisclosureBody>
      </Shell>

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
              void confirm({ title: tr('folders.delete'), body: tr('folders.deleteBody', { name: folder.name }), confirmLabel: tr('folders.delete'), irreversible: true })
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
