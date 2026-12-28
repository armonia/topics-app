import { getProjectLabel, useProjectNames } from '../../lib/projectLabel';
import { useState, useCallback, useEffect, useRef, useMemo, lazy, Suspense, type HTMLAttributes } from 'react';
import { NEW_TAB_LABEL } from '../../lib/browserTabLabel';
import { createPortal } from 'react-dom';
import { useT } from '../../hooks/useT';
import { chatStopTarget, parentLabel, useConfirmSubagentStop, useConfirmTerminalStop } from '../../lib/subagentStopGuard';
import { useTerminalSessions, useTopics } from '../../contexts/TopicsContext';
import { boardIdForPath } from '../../lib/board';
import { Dialog } from '../Shared/Dialog';
import type { TerminalAgentType } from '../../../../shared/terminal-session-types';
import { STATUS_ICON } from '../../lib/statusVisual';
import { FileCode, FolderTree, GitBranch, ChevronRight, ArrowUpRight, Archive, ArchiveRestore, TerminalSquare, Globe, FolderOpen, MoreHorizontal, Plus, X, CheckCheck, Pin, PinOff, LayoutGrid, Activity, BookOpen, Cpu, BarChart3, Workflow, Kanban, UserRound, BellOff, BellRing, HardDrive, FileText, type LucideIcon, Share2, Gauge, Folder, Settings } from 'lucide-react';
import { usePendingActionStatus, useTerminalPendingStatus, useBrowserPendingStatus } from '../../contexts/PendingActionContext';
import { PendingActionRing } from '../Shared/PendingActionRing';
import { PendingActionProgressOverlay } from '../Shared/PendingActionProgressOverlay';
import { NewTabButton } from '../Shared/NewTabButton';
import { ChannelRow } from './ChannelRow';
import { ChannelRows } from './ChannelRows';
import { openChannel, useChannelInFront, useProjectChannels } from '@/state/channelColumn';
import { TopicItem } from './TopicItem';
import { createPaneId, getProjectPathFromPaneId, getTerminalSessionFromPaneId, pinKeyFromPaneId, resolvePinnedBrowserOrigin, useClosedTabs, type BrowserOrigin } from '@/state/pane/adapters';
import { PinnedTiles, type PinnedExternalTouch, type PinnedTileMeta } from './PinnedTiles';
import { CalendarTilePreview } from './CalendarTilePreview';
import { isCalendarPageUrl } from '../../../../shared/calendar';
import type { PinnedRow } from './pinnedLayout';
import { draggedPaneId, rememberDraggedPane } from '@/lib/dragPayload';
import { DND_TYPES } from '@/lib/dndTypes';
import type { Topic, PaneType, TerminalSessionInfo, Worktree } from '@/types';
import { groupProjectChildrenByWorktree, worktreeChipFor, type WorktreeLabel } from '@/lib/sidebarWorktrees';
import { WorktreeSection } from './WorktreeSection';
import { ClaudeIcon } from '@/components/Shared/ClaudeIcon';
import { CodexIcon } from '@/components/Shared/CodexIcon';
import { ProjectGlyphSlot } from './ProjectGlyphSlot';
import { useBoardTasks } from '@/lib/boardTasksStore';
import { subscribeProjectPanes } from '@/state/pane/adapters/projectLayoutSync';
import { ProjectStreamingSpinner, TerminalStreamingSpinner, BrowserStreamingSpinner } from '@/components/Layout/StreamingIndicator';
import { ProjectRowSplitMap, RowSplitMap } from './RowSplitMap';
import { BoardDoorRow, BoardTileBadge, BoardTileWork } from './BoardTileCounts';
import { TileGlyph } from './TileCount';
import { QuestionsChip } from './QuestionsChip';
import { numberBeyondQuestions } from './rowNumbers';
import { QuestionPlacesContext, boxOf, climbFrom, placeQuestions, rowOf, sectionKeyOf, spaceKey, tileOf, useQuestionsHere, type ColumnRow, type ColumnState, type QuestionPlaces } from './questionPlaces';
import { openChatWithQuestions, useQuestionsByChat } from '../../state/chatQuestions';
import { ProjectBoardChip } from './ProjectBoardChip';
import { TopicCardRows } from './TopicCardsNest';
import { TopicPageRows } from './TopicPagesNest';
import { useTopicPages } from '../../state/topicBrowserPages';
import { DisclosureBody } from '../Chat/DisclosureBody';
import { FoldChevron } from './FoldChevron';
import { ProjectShell, ShutCues } from './ProjectShell';
import { ScrollThumb } from './ScrollThumb';
import { openCardsByTopic } from './topicCards';
import type { BoardTask, TaskStatus } from '@/lib/board';
import { useTerminalAttentionFill, attentionFillFor, useSessionLastActivity } from '@/state/signals';
import { attentionOf, needsSeen, sendAttentionSeen, useAttentionRows, useLitAttentionRows } from '@/state/attention';
import { isAccordionOpen, readOpenedAccordions, summarizeSubagents, toggledAccordions, writeOpenedAccordions } from '@/lib/subagentAccordion';
import { useChildren } from '@/state/childWork';
import { agentsAtWorkUnder } from '../../../../shared/live-work';
import { projectAttention, projectChatIds } from '@/state/attentionRollups';
import { terminalSubject, topicSubject } from '../../../../shared/attention';
import { useProjectFocusStore } from '@/state/projectFocus';
import { usePaneStore } from '@/state/pane/store';
import { useShallow } from 'zustand/react/shallow';
import { useDetachedTopicMap } from '@/state/windowPresence';
import { POPOVER_ITEM } from '@/lib/popoverStyles';
import { loadSettings, saveSettings } from '@/lib/settings';
import { ContextMenuPortal } from '@/components/Shared/ContextMenuPortal';
import { RowMenuItem } from './RowMenuItem';
import { ElsewhereGlyph } from './ElsewhereGlyph';
import { isStrayProjectPane } from '@/lib/projectPanes';
import { GO_TO_PANE_EVENT, showPaneInWindow } from '@/lib/windowTabs';
import { isTauri } from '@/lib/shell';
import { NotificationBadge } from '@/components/Shared/NotificationBadge';
import { sidebarRowCard, NAV_ROW, NAV_TILE_LABEL, NAV_TILE_BADGE, NAV_TILE_SIDE, rowIndent, ROW_CHEVRON_SLOT_BARE, ROW_PX, ROW_GAP, ROW_H, ROW_INSET, COLUMN_GAP, ROW_ACTION_BOX, ROW_ACTION_GLYPH, ROW_GLYPH, ROW_GLYPH_SLOT, ROW_CARD, ROW_WIDTH_SCOPE, WIDE_ROW_ONLY, NARROW_ROW_ONLY, ROW_TRAIL, ROW_ACTIONS, ARCHIVED_ROW, SIDEBAR_SCROLL_BOTTOM_PROPERTY, SIDEBAR_SCROLL_TOP_PROPERTY, ON_FILL_TEXT, ON_FILL_TEXT_SOFT, SIDEBAR_HOVER, TAB_LABEL, TAB_LABEL_TYPE } from '@/lib/selectionStyles';
import { startDragPreview } from '@/lib/dragPreview';
import { useLongPress, openContextMenuAt } from '@/hooks/useLongPress';
import { TerminalStatusLine, ProjectElapsed } from '@/components/Shared/SessionActivity';
import { WorkedMinutes } from '@/components/Board/WorkMeter';
import { useSubjectWork } from '@/state/subjectWork';
import { RelativeTime } from '@/components/Shared/RelativeTime';
import { DropdownPortal } from '@/components/Shared/DropdownPortal';
import { useMobile } from '@/hooks/useMobile';
import type { PinnedDropTarget, PinnedSnapshot, SidebarViewMode } from '@/hooks/useSidebarState';
import { useToast } from '@/components/Shared/Toast';
import { SubagentsToggle, type SubagentsToggleState } from './SubagentsToggle';

/** The accordion handler of a row with nothing to open: one stable function. */
const noToggle = () => {};
import { HeatRow } from './HeatRow';
import { AgentsRow } from './AgentsRow';
import { Menu } from '@/ui/primitives/Menu';
import type { MenuItemModel } from '@/ui/primitives/menu-model';
import { useHubEverRead } from '@/state/hubLive';
import { utilityPanelId } from '@/state/pane/adapters/utilityPanelId';
import { getPaneConfig } from '@/state/pane/adapters/paneConfig';
import { useClosedRows, useCloseInnerChat } from './useClosedRows';
import { orderByHand, ROW_ORDER_DRAG } from '@/lib/listOrder';
import { useHandOrder } from './useHandOrder';
import { TabStateRail, TabStateRing } from './TabStateRing';
import { ROW_EXIT_ATTR } from '../../lib/rowExit';
import type { ClosedTabRecord } from '@/state/pane/adapters/closedTabRecord';
import { buildSidebarItems, closedAppRowsLast, filterSidebarItems, groupSidebarItemsByState, groupSidebarItemsBySpace, sidebarItemPaneId, sidebarItemSpace, type SidebarItem, type SidebarStateBucket, type BrowserContextInfo } from '@/lib/buildSidebarItems';
import { nextWaiting, waitingQueue } from '@/lib/waitingQueue';
import { NEXT_WAITING_EVENT, useWaitingQueueStore, waitingQueueActions } from '@/state/waitingQueue';
import { SpaceGroupCard } from './SpaceGroups';
import { useGoToSpace, useSpaceCards } from './useSpaceCards';
import { useSidebarRowFlip } from './useSidebarRowFlip';
import { useArchivedSidebarPages } from './useArchivedSidebarPages';
import { ProjectUsageLevel } from './ProjectUsageLevel';
import { RowTail } from './RowTail';
import { useFoldMergedProjects, useMergedParentPath } from './useFoldMergedProjects';
import { useSidebarFolderRows } from './useSidebarFolderRows';
import { useSidebarFolderDrag } from './useSidebarFolderDrag';
import { SidebarFolders } from './SidebarFolders';
import { MoveToFolderEntries } from './MoveToFolderEntries';
import { FolderDialogHost } from './FolderDialogHost';
import { withoutFiled } from '../../lib/sidebarFolderRows';
import { revealSidebarFolder, useSidebarFolders } from '../../lib/sidebarFoldersStore';
import { folderIdOfPin, folderPinKey } from '../../../../shared/sidebar-folders';
import { useProjectFolderDrag } from './useProjectFolderDrag';
import { loadFolderChoices, rememberFolderChoice } from '../../lib/projectFolderState';
import { ProjectFamilyMenu } from './ProjectFamilyMenu';
import { ProjectFolderMenu } from './ProjectFolderMenu';
import { FolderArchiveHint } from './FolderArchiveHint';
import { MissingFolderHint } from './MissingFolderHint';
import { useAskBeforeArchiveProject } from './useAskBeforeArchiveProject';
import { useArchivedProjects, useRegisteredProjects } from '../../state/archivedProjects';
import { ProjectQuotaMeter } from './ProjectQuotaMeter';
import { ProjectRowName } from './ProjectRowFacts';
import { useMoveChat } from '@/hooks/useMoveChat';
import { useRefMirror } from '@/hooks/useRefMirror';
import { chatsBelow } from '@/lib/chatMove';
import { WorktreeChip } from './WorktreeChip';

/**
 * Le sezioni della vista per STATO, nell'ordine in cui si leggono: il tier
 * dello stato di attenzione (ATTN-12).
 *
 * «Waiting for you» first: the only row you have to act on. Then the finished
 * ones you have not looked at, then the ones at work (a job a closed turn left
 * running included: it asks nothing), then the rest.
 *
 * Le etichette dicono CHI deve muoversi, non il nome tecnico della fase.
 */
const STATE_SECTIONS: readonly { key: SidebarStateBucket; icon: LucideIcon; labelKey: string }[] = [
  { key: 'needs-you', icon: STATUS_ICON.wait, labelKey: 'sidebar.state.needsYou' },
  { key: 'finished', icon: STATUS_ICON.ok, labelKey: 'sidebar.state.finished' },
  { key: 'working', icon: STATUS_ICON.working, labelKey: 'sidebar.state.working' },
  { key: 'rest', icon: MoreHorizontal, labelKey: 'sidebar.state.rest' },
];

// ── Helpers ────────────────────────────────────────────────────────────────────

/** Gruppi richiusi dall'utente (accordion). Device-local come tutto ciò che
 *  riguarda "cosa vedo io adesso": un altro dispositivo ha altri occhi. */
const COLLAPSED_GROUPS_KEY = 'topics-collapsed-groups';

function loadCollapsedGroups(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_GROUPS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return new Set(Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : []);
  } catch {
    return new Set();
  }
}

function saveCollapsedGroups(ids: Set<string>): void {
  try { localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...ids])); } catch { /* private mode */ }
}

// `relativeTime` locale rimosso: era la terza copia della stessa formattazione e,
// come le altre due, leggeva `Date.now()` dentro il render — quindi il numero si
// congelava al primo disegno della riga. Ora è il componente `RelativeTime`, che
// prende il tempo dal tick condiviso e si ri-renderizza da solo.

/** «2 da guardare: Lavori aperti · build» dai figli che il builder ha già
 *  calcolato. Gemello di `describeProjectAttention` (che parte dagli store, per
 *  la tab): qui la lista dei figli è già in mano, e ricalcolarla dagli store
 *  vorrebbe dire due walk che possono divergere. `undefined` quando non c'è
 *  niente da dire, così `title` non nasce vuoto. */
function describeChildAttention(children: SidebarItem[] | undefined): string | undefined {
  const ringing = (children ?? []).filter((c) => c.notificationCount > 0);
  if (!ringing.length) return undefined;
  // Subjects, like the project's number: one per lit child, whatever its unread.
  const total = ringing.length;
  const shown = ringing.slice(0, 4).map((c) => c.name);
  const rest = ringing.length - shown.length;
  return `${total} da guardare: ${shown.join(' · ')}${rest > 0 ? ` · +altri ${rest}` : ''}`;
}

/** A pinned folder as a tile: a shortcut that opens the folder where it is. */
function folderItem(folder: { id: string; name: string }): SidebarItem {
  return { id: folderPinKey(folder.id), type: 'utility', name: folder.name, icon: 'Folder', lastActivity: 0, notificationCount: 0, archived: false, pinned: true };
}

// Utility-row glyphs, keyed by the icon NAME the builder lifts from
// PANE_CONFIG — one lookup shared with the tab bar's config, no re-mapping
// per utility type at the call sites.
const UTILITY_ROW_ICONS: Record<string, LucideIcon> = {
  Kanban, BarChart3, Activity, BookOpen, Cpu, Workflow, UserRound, LayoutGrid, Gauge, HardDrive, FileText, Settings,
  // A project's own views, when one is in another window (WINDOW-06).
  FileCode, FolderTree, GitBranch, Terminal: TerminalSquare,
  // A pinned folder (`folderItem`).
  Folder,
};

/** La pane della Board generale. È anche la sua chiave di fissaggio: al
 *  contrario di `file`/`git`/`kanban` — che nascono con un uuid diverso a ogni
 *  apertura — questa stringa è la STESSA fra sessioni e fra device, che è
 *  esattamente ciò che rende la board fissabile. */
// The share popover is a click away and nothing else in the sidebar needs it,
// so it leaves the entry. TaskDetail and TopicSettingsModal already live in
// lazy chunks and import the same component: Rollup gives the three of them a
// shared chunk instead of three copies.
const ShareControl = lazy(async () => {
  const { ShareControl: C } = await import('../Share/ShareControl');
  return { default: C };
});
// The calendar feed's row exists only in the menu of a pinned calendar tile:
// it loads with that menu, not with the column.
const CalendarMenuRow = lazy(async () => {
  const { CalendarMenuRow: Row } = await import('./CalendarMenuRow');
  return { default: Row };
});

// The hub's data on a project row (HUBBR-16) exists only where the hub was
// read: its chunk loads then, never in a window without the hub.
const ProjectHubMark = lazy(async () => {
  const { ProjectHubMark: Mark } = await import('./ProjectHub');
  return { default: Mark };
});
const ProjectHubHint = lazy(async () => {
  const { ProjectHubHint: Hint } = await import('./ProjectHub');
  return { default: Hint };
});
const ProjectHubMenu = lazy(async () => {
  const { ProjectHubMenu: Menu } = await import('./ProjectHub');
  return { default: Menu };
});

const BOARD_ID = utilityPanelId('board');
const CHANNEL_PANE = utilityPanelId('channel');
/** The Agents page, and a tab saved when Automations was a page of its own: one tile stands for both. */
const AGENTS_TABS = [utilityPanelId('agents'), utilityPanelId('automations')];
/** Nome e glifo NON si riscrivono qui: `PANE_CONFIG` li espone già, ed è la
 *  stessa fonte da cui la barra delle tab e il builder pescano i propri. La
 *  copia a mano che stava qui aveva già DERIVATO — diceva `LayoutGrid` mentre
 *  la config dice `Kanban`, cioè due glifi per la stessa cosa nella stessa
 *  finestra, uno che dice «board» e uno che dice «griglia». */
const BOARD_LABEL = getPaneConfig('board').label;
const BOARD_ICON = getPaneConfig('board').icon;
/** Lo stesso glifo risolto una volta, per la riga: la tessera fissata e la riga
 *  utility lo risolvono già dal NOME (`UTILITY_ROW_ICONS`), e passare da lì
 *  significa che la riga non può mostrarne uno diverso dalla tessera. */
const BoardGlyph = UTILITY_ROW_ICONS[BOARD_ICON] ?? Kanban;

/**
 * L'ITEM della board come riga di sidebar, da una parte sola.
 *
 * Ne servono tre — la tessera fissata, l'anteprima di trascinamento, e la riga
 * vera — e finché erano tre letterali potevano divergere sul nome, sul glifo o
 * sul conteggio senza che niente lo segnalasse (ed erano già divergenti dalla
 * config, vedi `BOARD_LABEL`).
 */
function boardSidebarItem(boardTaskCount: number, extra?: Partial<SidebarItem>): SidebarItem {
  return {
    id: BOARD_ID,
    type: 'utility',
    name: BOARD_LABEL,
    icon: BOARD_ICON,
    lastActivity: 0,
    notificationCount: boardTaskCount,
    archived: false,
    ...extra,
  };
}

/**
 * UNA LISTA DI RIGHE DI PRIMO LIVELLO — il posto in cui si decide come si
 * separano.
 *
 * Le viste della sidebar sono tre (a gruppi, a lista, per stato) e ognuna
 * impila righe di primo livello a modo suo. Avvolgerle tutte in questo
 * contenitore fa sì che la regola — sotto i 768px la riga a riposo prende una
 * superficie — stia in un posto solo, e che la quarta vista nasca già giusta
 * invece di ricopiare una classe. Dall'08/08 quel fondo vive dentro
 * `sidebarRowCard` (la card, non la riga intera): questo contenitore resta
 * perché è ancora il posto unico in cui impilare le righe di primo livello.
 */
function SidebarRowList({ children, className = '', ...rest }: HTMLAttributes<HTMLDivElement>) {
  // `flex flex-col`, e NON è cosmesi: è ciò che impedisce ai margini di
  // COLLASSARE.
  //
  // Le card portano `my-[3px]` (mezzo COLUMN_GAP per lato, così due vicine ne
  // fanno 6). Fra fratelli in flusso normale però i due margini adiacenti non
  // si sommano: si collassano al maggiore. Risultato misurato a 390×844, riga
  // contro riga: 3px. Nella stessa colonna le tessere fissate stavano a 6 veri
  // (`gap: TILE_GAP`, PinnedTiles), quindi due ritmi a mezzo passo di distanza —
  // «le spaziature non sono coerenti fra ogni tab e tipo tab» (Attilio, 09/08).
  //
  // I margini di un FLEX ITEM non collassano mai (CSS Box Model §8.3.1: il
  // collasso vive solo nel block formatting context). Un `gap` avrebbe funzionato
  // altrettanto, ma avrebbe spostato il numero dalla card al contenitore e
  // lasciato `my-[3px]` a mentire in sei punti: così il valore resta uno solo,
  // dichiarato dove la card lo dichiara, e qui si toglie solo ciò che glielo
  // dimezzava.
  //
  // Il commento che stava qui diceva che questo contenitore «resta perché è
  // ancora il posto unico in cui impilare le righe di primo livello». Appunto: è
  // per questo che la correzione sta qui e vale per tutte e sei le viste.
  return (
    <div className={`flex flex-col ${className}`} {...rest}>
      {children}
    </div>
  );
}

/**
 * L'ALTEZZA DI UNA RIGA D'ALBERO, in un posto solo.
 *
 * 44 SOTTO i 768px perché è il minimo di bersaglio delle linee guida iOS; 34
 * sopra perché è la misura che regge la subline (nome + «cosa sta facendo»),
 * quella che la riga chat ha già.
 *
 * La soglia è la LARGHEZZA (`md:`), non il puntatore: su un iPad in orizzontale
 * — dito, ma 1024px — la riga è 34 e la card la ritaglia (`overflow-hidden` in
 * sidebarRowCard). Lì i 44px non ci sono, e nessun bersaglio dentro la riga può
 * prometterli: detto qui una volta, invece che promesso in ogni commento.
 *
 * Prima ce n'erano tre: `h-11 md:h-8` (44/32)
 * per progetto, sezione, terminale e browser, `h-8` FISSA per utility e board —
 * cioè 32px anche su iPhone, sotto soglia e 12px più basse delle vicine — e la
 * chat per conto suo. Tre numeri per la stessa riga si vedono solo mettendole
 * una sopra l'altra, che è come la sidebar si guarda sempre.
 *
 * E adesso è UNA anche come costante: {@link ROW_H} vive in
 * `lib/selectionStyles`, importata in cima. Ne esistevano TRE copie con lo
 * stesso valore — qui, in `TopicItem`, e a mano dentro `SpaceGroups` — cioè
 * tre posti che dicono la stessa cosa e divergono al primo che viene ritoccato
 * da solo. Il commento di SpaceGroups lo scriveva già: «il posto suo è
 * lib/selectionStyles, accanto a ROW_PX e ROW_INSET».
 */

/**
 * Una riga che, TENUTA PREMUTA, apre LO STESSO menu del tasto destro.
 *
 * Esiste come componente per due motivi che il solo hook non copre:
 *  · le righe dell'albero nascono dentro un `.map` (`renderProjectItem` non è un
 *    componente), e lì un hook non si può chiamare;
 *  · `pressed` deve essere di QUELLA riga: una sola istanza condivisa fra tutte
 *    le righe di progetto le farebbe rimpicciolire tutte insieme.
 *
 * Il clic-eco si mangia in CATTURA sul contenitore, non nei figli: l'`onClick`
 * di una riga di progetto sta sui bottoni dentro (chevron e nome), e fermare
 * l'evento prima che scenda è l'unico modo di coprirli tutti senza ripetere
 * `consumeClick()` in ognuno.
 */
/** A row dragged out of the column carries its pane, as a tab of the strip
 *  does: the grid's cells and the group cards read the same payload. A closed
 *  one has no pane to place, so it can only be placed in the list. */
function startPaneDrag(e: React.DragEvent, paneId: string, open: boolean): void {
  if (open) e.dataTransfer.setData(DND_TYPES.PANEL_ID, paneId);
  e.dataTransfer.setData(ROW_ORDER_DRAG, paneId);
  rememberDraggedPane(paneId);
  e.dataTransfer.effectAllowed = 'move';
}

function LongPressRow({
  isTouch,
  children,
  onClickCapture,
  ...rest
}: React.HTMLAttributes<HTMLDivElement> & { isTouch: boolean }) {
  const lp = useLongPress(openContextMenuAt, { enabled: isTouch });
  return (
    <div
      {...rest}
      {...lp.handlers}
      data-pressing={lp.pressed || undefined}
      onClickCapture={(e) => {
        if (lp.consumeClick()) { e.stopPropagation(); e.preventDefault(); return; }
        onClickCapture?.(e);
      }}
    >
      {children}
    </div>
  );
}

// ── Props ──────────────────────────────────────────────────────────────────────

export interface TopicTreeProps {
  topics: Record<string, Topic>;
  workspaceProjects?: string[];
  /** Linked worktree path -> registered project, from the topics boot payload. */
  worktreeRoots?: Record<string, string>;
  searchQuery: string;
  expandedNodes: Set<string>;
  onToggleNode?: (id: string) => void;
  focusedTopicId: string | null;
  projectActiveTopics?: Record<string, string | null>;
  previewPanelId: string | null;
  openPanels: string[];
  onTopicClick: (topicId: string, e?: React.MouseEvent) => void;
  onTopicDoubleClick: (topicId: string, e?: React.MouseEvent) => void;
  onTopicContextMenu: (e: React.MouseEvent, topic: Topic) => void;
  onArchiveTopic: (topicId: string, archive: boolean) => Promise<boolean>;
  onArchiveProject?: (projectPath: string, archive: boolean) => Promise<boolean>;
  onNewTopicInProject?: (projectPath: string) => void;
  onAddProjectPane?: (projectPath: string, type: PaneType, subType?: string) => void;
  onProjectClick?: (projectPath: string) => void;
  stopSession?: (sessionKey: string) => Promise<boolean>;
  onNewChat?: () => void;
  onNewBrowser?: () => void;
  terminalSessions?: TerminalSessionInfo[];
  browserContexts?: BrowserContextInfo[];
  onTerminalClick?: (sessionId: string, sessionName: string) => void;
  onNewTerminal?: (type: TerminalAgentType, skipPermissions?: boolean) => void;
  onCloseTerminal?: (sessionId: string) => void;
  onOpenAsProject?: (path: string) => void;
  onOpenBrowser?: (contextId: string) => void;
  onCloseBrowser?: (contextId: string) => void;
  // New sidebar state
  viewMode: SidebarViewMode;
  showArchived: boolean;
  // Project accordion state (lifted to App to survive remounts)
  expandedProjects: string[];
  onToggleProject: React.Dispatch<React.SetStateAction<string[]>>;
  // Open pane IDs inside each project (from ProjectWindow callback)
  projectOpenPanes?: Record<string, string[]>;
  /** Pinned ("Fissati") item ids in USER PIN ORDER (useSidebarState.pinnedItems).
   *  The pinned block renders in this order, exempt from the notification-first
   *  sort. Chats pin by raw topic id, projects by `project:<rawPath>`. */
  pinnedItems?: string[];
  /** Pin/unpin an item ("Fissa" / "Rimuovi dai Fissati") — App-level wrapper
   *  owns the unpin-while-closed archive semantics. */
  onTogglePin?: (id: string) => void;
  /** La disposizione delle tessere fissate: righe di chiavi con le loro
   *  larghezze. Viaggia con i pin (stesso `sidebar-state`), quindi segue
   *  l'utente fra i device. Assente ⇒ derivata dall'ordine di pin. */
  pinnedLayout?: PinnedRow[];
  /** Nuova disposizione dopo un drag. */
  onPinnedLayoutChange?: (next: PinnedRow[]) => void;
  /** Fissa una cosa arrivata da fuori PIAZZANDOLA dove è stata lasciata cadere:
   *  una sola operazione, perché pin e disposizione riconciliano l'uno
   *  sull'altro e in due passi la cella si perde (vedi `pinAt`). */
  onPinAt?: (id: string, at: PinnedDropTarget, griglia?: PinnedRow[]) => void;
  /** Toglie il pin e BASTA. Distinto da `onTogglePin`, che per una chat con la
   *  tab chiusa la ARCHIVIA anche — semantica giusta per «non mi serve più»,
   *  sbagliata per «rimettila nella lista»: la riga sparirebbe proprio dal
   *  posto in cui l'hai appena trascinata. */
  onUnpinToList?: (id: string) => void;
  /** I Fissati com'erano un istante fa, e come rimetterli — le due metà
   *  dell'«Annulla» che compare quando lo sfissaggio non lascia una riga in
   *  lista ma un vuoto. Vedi `snapshotPinned`/`restorePinned`. */
  onSnapshotPinned?: () => PinnedSnapshot;
  onRestorePinned?: (snap: PinnedSnapshot) => void;
  /** Active (non-done) task count across all projects. When > 0, a
   *  "Board generale" row is shown above the Fissati block. */
  boardTaskCount?: number;
  /** The live tasks by status: the counts on the Board tile of the nav row. */
  boardByStatus?: Record<TaskStatus, BoardTask[]>;
  /** True while the Board generale tab is open — makes the row tab-aware (it is
   *  the ONLY sidebar row for the board, so it must show selection like a tab). */
  boardOpen?: boolean;
  /** True while the Automations tab is open: its row above the Board shows selection like a tab. */
  /** True while the Agents tab is open. */
  agentsOpen?: boolean;
  /**
   * LA RIGA «BOARD GENERALE» C'È? — una preferenza, e nient'altro.
   *
   * Accesa di serie (Impostazioni → Aspetto); spenta, la board resta
   * raggiungibile dal «+» e dalla sua tab. È anche il predicato che dice alla
   * TESSERA fissata se, una volta sfissata, la board ha un posto in cui
   * tornare: se non ce l'ha si marca `pinOnly`, e sfissarla la toglie e basta
   * invece di farla sparire lasciando credere che sia finita altrove.
   *
   * ── PRIMA ERA UNA CORSA CON LA RETE ───────────────────────────────────────
   * La condizione era «c'è lavoro aperto, oppure la tab è aperta»
   * (`boardTaskCount > 0 || boardOpen`), e il primo termine vale ZERO finché i
   * task non sono arrivati dal server: a ogni ricarica la sidebar nasceva senza
   * Board e la riga si infilava dentro qualche centinaio di millisecondi dopo,
   * spingendo in giù tutto il resto — «quando aggiorno l'app, la board esce
   * dopo» (Attilio, 08/08). Non era un difetto di tempismo da smussare con
   * un'attesa: una riga di NAVIGAZIONE c'è perché quella superficie esiste, non
   * perché oggi abbia qualcosa da dire. Una preferenza, al primo fotogramma,
   * vale già quello che varrà dopo.
   *
   * Ciò che continua a comparire e sparire col lavoro vero sono il conteggio e
   * le pastiglie DENTRO la riga: lì il vuoto è informazione, non un salto.
   */
  showBoardRow?: boolean;
  /** Opens the global board pane (the '__board__' utility tab). */
  onOpenBoard?: () => void;
  /** True quando esiste almeno un gruppo (o siamo in una finestra-gruppo): la
   *  sidebar diventa allora un elenco di CARD, una per gruppo, ognuna con le
   *  sue tab dentro. Con il solo gruppo implicito resta una lista sola, come è
   *  sempre stata (fissati + viste per tipo/stato). */
  spaceScoped?: boolean;
  /** In quale gruppo vive ciascuna pane aperta. Chi non è qui dentro non è la
   *  tab di nessun gruppo e finisce fuori dalle card. */
  paneSpaceById?: ReadonlyMap<string, string>;
  /** Every worktree the workspace knows (App keeps the list live over WS).
   *  Gives a bound topic's chip its name and a project's worktree sections
   *  their header; the BINDING itself is read off `topic.worktreeId`. */
  worktrees?: readonly Worktree[];
  /** "New topic in this worktree" from a worktree section header: opens the
   *  creation dialog with that project and worktree preselected. */
  onNewTopicInWorktree?: (projectPath: string, worktreeId: string) => void;
  /**
   * The panes the strip on top already shows, when the tabs live there
   * (`lib/tabsPlacement.ts`): their rows and their pinned tiles are left out,
   * so a tab is never listed twice. The navigation rows, the pinned tiles of
   * what is closed (a shortcut, not a tab) and every row that is not one of
   * these tabs (waiting for you, unread, another group) stay. Absent = the
   * column holds the tabs and shows them all. A reorder made while tiles are
   * hidden keeps them in place: the layout is merged (`mergePinnedLayout`).
   */
  stripPaneIds?: ReadonlySet<string>;
  /** Close the tab of a top-level row (the deferred close of the strip's X). */
  onCloseTab?: (paneId: string) => void;
  /** Reopen a closed row from its record, back in its slot. */
  onReopenClosedTab?: (record: ClosedTabRecord) => void;
  /** Archive a closed row that is not a chat: its record goes, and the row
   *  with it. A chat archives through `onArchiveTopic`. */
  onForgetClosedTab?: (paneId: string, label?: string) => void;
  /** View setting: closing archives (the two-state model), so no closed rows. */
  closeArchives?: boolean;
  /** The hand order of the rows (lib/listOrder.ts) and its writer: a drag
   *  inside the list places a row. */
  listOrder?: readonly string[];
  onListOrderChange?: (next: string[]) => void;
}

const EMPTY_ORDER: readonly string[] = [];

/** The sign of a row that works in a worktree of its project: the folder's name. */
function folderChip(item: SidebarItem): WorktreeLabel | null {
  return item.worktreeFolder ? { id: item.worktreeFolder, name: item.worktreeFolder, branchName: null } : null;
}

// ── Main Component ─────────────────────────────────────────────────────────────

export function TopicTree({
  topics,
  workspaceProjects = [],
  worktreeRoots,
  searchQuery,
  expandedNodes: _expandedNodes,
  onToggleNode: _onToggleNode,
  focusedTopicId,
  projectActiveTopics,
  previewPanelId,
  openPanels,
  onTopicClick,
  onTopicDoubleClick,
  onTopicContextMenu,
  onArchiveTopic,
  onArchiveProject: archiveProject,
  onNewTopicInProject,
  onAddProjectPane,
  onProjectClick,
  stopSession,
  onNewChat: _onNewChat,
  onNewBrowser: _onNewBrowser,
  terminalSessions = [],
  browserContexts = [],
  onTerminalClick,
  onNewTerminal: _onNewTerminal,
  onCloseTerminal,
  onOpenAsProject,
  onOpenBrowser,
  onCloseBrowser,
  viewMode,
  showArchived,
  expandedProjects: expandedProjectsProp,
  onToggleProject,
  projectOpenPanes = {},
  pinnedItems = [],
  onTogglePin,
  pinnedLayout = [],
  onPinnedLayoutChange,
  onPinAt,
  onUnpinToList,
  onSnapshotPinned,
  onRestorePinned,
  boardTaskCount = 0,
  boardOpen = false,
  agentsOpen = false,
  showBoardRow = true,
  onOpenBoard,
  spaceScoped = false,
  paneSpaceById,
  worktrees = [],
  onNewTopicInWorktree,
  stripPaneIds,
  onCloseTab,
  onReopenClosedTab,
  onForgetClosedTab,
  closeArchives = false,
  listOrder = EMPTY_ORDER,
  onListOrderChange,
}: TopicTreeProps) {
  const tr = useT();
  const toast = useToast();
  const hubPresent = useHubEverRead();
  const [projectContextMenu, setProjectContextMenu] = useState<{ x: number; y: number; projectPath: string; projectName: string; lastActivity?: number | string | null; allArchived: boolean; unseenSubjects: string[]; pinned: boolean; muted: boolean; closeTab?: () => void; forgetClosed?: () => void } | null>(null);
  const hubSection = projectContextMenu && hubPresent && (
    <ProjectHubMenu projectPath={projectContextMenu.projectPath} onClose={() => setProjectContextMenu(null)} />
  );
  // IL PROGETTO CHE SI STA CONDIVIDENDO. Da 20260816230500 un progetto e' una
  // risorsa condivisibile: condividerlo apre i suoi task senza scrivere una
  // riga per ciascuno. Il pannello e' lo STESSO di un task e di una chat -
  // `ShareControl` e' generico sul tipo di risorsa - perche' «con chi e'
  // condiviso» dev'essere una domanda sola con una risposta sola.
  const [progettoDaCondividere, setProgettoDaCondividere] = useState<{ id: string; nome: string } | null>(null);
  const closeShareProject = useCallback(() => setProgettoDaCondividere(null), []);
  /** Menu della tessera fissata di un terminale o di un browser: quei tipi non
   *  hanno un menu di riga proprio, e senza questo una volta fissati non si
   *  potrebbero più togliere dai Fissati da nessuna parte. */
  /** The right-click menu of a utility page's row (Profile, Accounts…): open
   *  or close its tab, archive it once closed. The circle of a closed row is
   *  gone (10/12), so this menu is where a closed page is archived. */
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; name: string; entries: { item: MenuItemModel; run: () => void }[] } | null>(null);
  const [pinOnlyMenu, setPinOnlyMenu] = useState<{ x: number; y: number; id: string; name: string; calendarTile?: HTMLElement | null } | null>(null);
  const questions = useQuestionsByChat();
  const expandedProjects = useMemo(() => new Set(expandedProjectsProp), [expandedProjectsProp]);
  const { isTouch, isMobile } = useMobile();
  // The attention state, read once here so the (non-component)
  // renderProjectItem closure can derive a project's rollup synchronously: the
  // same rows the tab bar and every row read.
  const attention = useAttentionRows();
  // What the tree is BUILT from: badges come from lit rows only, and most frames
  // move the background work of a row that is not lit.
  const litAttention = useLitAttentionRows();
  // The live sub-agents, for the number the accordion header says at work.
  const liveChildren = useChildren();
  /** A project's chats with something to see: what «Mark all read» sends to the seen door. */
  const unseenChatSubjects = (topicIds: readonly string[]): string[] =>
    topicIds.map(topicSubject).filter((subject) => needsSeen(attentionOf(attention, subject)));
  // Sub-agents sit in a per-parent accordion, closed until the person opens it (SUBAGENT-21).
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  // Folders come back as they were left (TOPIC-FOLDER-01).
  const [openTiles, setOpenTiles] = useState<Set<string>>(
    () => new Set(Object.entries(loadFolderChoices()).filter(([, open]) => open).map(([id]) => id)),
  );
  const mergedParentOf = useMergedParentPath();
  const [openedSubagents, setOpenedSubagents] = useState<Set<string>>(readOpenedAccordions);
  const toggleSubagents = useCallback((parentId: string) => {
    setOpenedSubagents((prev) => {
      const next = toggledAccordions(prev, parentId);
      writeOpenedAccordions(next);
      return next;
    });
  }, []);

  // Open cards per board project id: a project with any of them gets its board chip.
  const boardTasks = useBoardTasks();
  const openCardsByBoardProject = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of boardTasks) {
      if (t.status === 'done') continue;
      counts.set(t.projectId, (counts.get(t.projectId) ?? 0) + 1);
    }
    return counts;
  }, [boardTasks]);
  // The open cards each chat opened: nested under its row, in their own accordion.
  const cardsByTopic = useMemo(() => openCardsByTopic(boardTasks), [boardTasks]);
  // The pages of each chat's browser window, nested the same way. Not on a
  // phone, which has no chat window: there a page is a tab.
  const pagesByTopic = useTopicPages(!isMobile);

  const toggleProject = useCallback((item: SidebarItem) => {
    const isFolder = item.children?.some(child => child.inFolder);
    onToggleProject(prev => {
      const set = new Set(prev);
      const open = !set.delete(item.id);
      if (open) set.add(item.id);
      if (isFolder) rememberFolderChoice(item.id, open);
      return Array.from(set);
    });
  }, [onToggleProject]);

  // ── Build unified items ──────────────────────────────────────────────────

  // Real last-touched timestamp per claude-code terminal (idle/finished
  // sessions included — see deriveSessionLastActivity) so a terminal row sorts
  // and displays by actual Claude activity, not just when the session opened.
  const sessionLastActivityById = useSessionLastActivity();
  // Active inner pane per open project (reported by each ProjectWindow). Lets a
  // project's child row (chat/terminal) light up when that project is the
  // focused pane — focusedPanelId stays the project pane, so without this only
  // the folder would highlight. See state/projectFocus.ts.
  const activePaneByProject = useProjectFocusStore(s => s.activePaneByProject);
  const isActiveInnerChild = useCallback((projectPath: string | undefined, innerPaneId: string) => {
    if (!projectPath) return false;
    if (focusedTopicId !== createPaneId('project', projectPath)) return false;
    return activePaneByProject[projectPath] === innerPaneId;
  }, [focusedTopicId, activePaneByProject]);
  // Pinned ids as React state through props (NOT a localStorage read inside
  // the builder) so pin toggles repaint — pinnedIds joins the memo deps.
  const pinnedIds = useMemo(() => new Set(pinnedItems), [pinnedItems]);
  // The worktree list by id, for the chip on a bound topic's row and the
  // header of a worktree section. Only name and branch are read from it.
  const worktreesById = useMemo(() => {
    const m = new Map<string, WorktreeLabel>();
    for (const wt of worktrees) m.set(wt.id, wt);
    return m;
  }, [worktrees]);
  // Topics open in ANOTHER window (pop-out presence). A zustand hook = React
  // state, so this memo re-fires when a window detaches/closes.
  const detachedTopicIds = useDetachedTopicMap();
  // Live page titles of top-level browser panes, straight from the global pane
  // store. The server can't title native WKWebView panes, so this is the only
  // source that matches what the tab bar shows. `useShallow` over a titles-only
  // projection means a navigation/scroll that leaves the title set unchanged
  // does NOT repaint the (hot) sidebar tree — only an actual title change does.
  const browserPaneTitles = usePaneStore(useShallow((s) => {
    const m: Record<string, string> = {};
    for (const p of Object.values(s.panes)) {
      if ((p.type === 'browser' || isStrayProjectPane(p)) && typeof p.title === 'string' && p.title.trim()) m[p.id] = p.title.trim();
    }
    return m;
  }));
  const paneTitleById = useMemo(() => new Map(Object.entries(browserPaneTitles)), [browserPaneTitles]);
  // Only where there is no title yet: a navigation between titled pages does
  // not repaint the tree.
  const browserPaneUrls = usePaneStore(useShallow((s) => {
    const m: Record<string, string> = {};
    for (const p of Object.values(s.panes)) if (p.type === 'browser' && p.url && !p.title?.trim()) m[p.id] = p.url;
    return m;
  }));
  const paneUrlById = useMemo(() => new Map(Object.entries(browserPaneUrls)), [browserPaneUrls]);
  // Durable origin for pinned browsers whose tab is CLOSED — resolved from the
  // origin store ∪ closedStack so the row nests back under its project WITH its
  // title instead of leaking to the top-level Fissati block. Recomputes when a
  // pin toggles or a tab closes (closedTabs is a reactive closedStack view).
  const { closedTabs } = useClosedTabs();
  const browserOriginById = useMemo(() => {
    const m = new Map<string, BrowserOrigin>();
    for (const id of pinnedItems) {
      if (!id.startsWith('browser:')) continue;
      const o = resolvePinnedBrowserOrigin(id, closedTabs);
      if (o) m.set(id, o);
    }
    return m;
  }, [pinnedItems, closedTabs]);
  const { closedRecords, closedProjectChats, reopenClosed } = useClosedRows({ closeArchives, closedTabs, openPanels, topics, onReopenClosedTab });
  // buildSidebarItems reads each project's tab record from localStorage; a
  // record rewritten from the server (another device) must rebuild the tree too.
  const [projectPanesRev, setProjectPanesRev] = useState(0);
  const onArchiveProject = useAskBeforeArchiveProject(archiveProject, terminalSessions);
  const [archivedProjects, registeredProjects] = [useArchivedProjects(), useRegisteredProjects()];
  useEffect(() => subscribeProjectPanes(() => setProjectPanesRev((r) => r + 1)), []);
  const channels = useProjectChannels();
  const channelInFront = useChannelInFront();
  const projectNames = useProjectNames();
  const allItems = useFoldMergedProjects(useMemo(() => { void projectNames; return buildSidebarItems({
    topics,
    channels,
    workspaceProjects,
    worktreeRoots,
    terminalSessions,
    browserContexts,
    showArchived,
    openPanels,
    projectOpenPanes,
    attention: litAttention,
    pinnedIds,
    detachedTopicIds,
    paneTitleById,
    paneUrlById,
    browserOriginById,
    sessionLastActivityById,
    closedRecords,
    closedProjectChatIds: closedProjectChats,
    archivedProjects, registeredProjects,
  }); }, [topics, channels, workspaceProjects, worktreeRoots, terminalSessions, browserContexts, showArchived, openPanels, projectOpenPanes, litAttention, pinnedIds, detachedTopicIds, paneTitleById, paneUrlById, browserOriginById, sessionLastActivityById, closedRecords, closedProjectChats, archivedProjects, registeredProjects, projectPanesRev, projectNames]));

  // Union of every open pane id — top-level panes AND panes open inside any
  // project window. The sidebar used to check only the top-level `openPanels`,
  // so a terminal/browser opened *inside a project* never lit up as open in the
  // sidebar even though its tab was clearly mounted: the sidebar and the tab
  // bars disagreed. Folding in `projectOpenPanes` keeps the two in sync.
  const allOpenPaneIds = useMemo(() => {
    const s = new Set<string>(openPanels);
    for (const ids of Object.values(projectOpenPanes)) {
      for (const id of ids) s.add(id);
    }
    return s;
  }, [openPanels, projectOpenPanes]);

  const activeTopicIds = useMemo(() => {
    const ids = new Set<string>();
    const focusedProjectPath = focusedTopicId ? getProjectPathFromPaneId(focusedTopicId) : null;
    for (const paneId of [focusedTopicId, focusedProjectPath ? activePaneByProject[focusedProjectPath] : null]) {
      if (paneId && topics[paneId]) ids.add(paneId);
      if (paneId?.startsWith('chat:')) ids.add(paneId.slice('chat:'.length));
    }
    const activeTopicId = focusedProjectPath ? projectActiveTopics?.[focusedProjectPath] : null;
    if (activeTopicId) ids.add(activeTopicId);
    return ids;
  }, [topics, focusedTopicId, activePaneByProject, projectActiveTopics]);

  const { page: archivePage, showMore: showMoreArchived, pagedRows } = useArchivedSidebarPages(showArchived, !!searchQuery.trim(), activeTopicIds);

  // The rows in the hand order (lib/listOrder.ts): new ones on top, the rest
  // where the person put them. Nothing moves by itself.
  const filteredItems = useMemo(
    () => orderByHand(filterSidebarItems(allItems, searchQuery), listOrder),
    [allItems, searchQuery, listOrder]
  );

  // Le card da disegnare (una per gruppo) e l'accordion. Chiuse per scelta
  // dell'utente, quindi si RICORDA: un gruppo richiuso che si riapre a ogni
  // ricarica è un gruppo che non si può chiudere.
  const spaceCards = useSpaceCards();
  const goToSpace = useGoToSpace();
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(loadCollapsedGroups);
  // A project dragged out of its folder may have nothing open, so no row: opening it gives it one.
  const folderDrag = useProjectFolderDrag(useCallback((path: string) => onProjectClick?.(path), [onProjectClick]));
  const toggleGroup = useCallback((id: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      saveCollapsedGroups(next);
      return next;
    });
  }, []);

  const personFolderDrag = useSidebarFolderDrag(topics);

  // ── Fissati partition (render-side; the builder's sort stays untouched) ──
  // The pinned block lists EVERY pinned item — top-level rows AND project
  // children — ordered by pin order (pinnedItems index), NOT the
  // notification-first activity sort. A pinned project child ALSO keeps its
  // nested row (Finder-favorites semantics: the pin is a shortcut, the item
  // still lives in its place); before this, a pinned chat inside a COLLAPSED
  // project was completely invisible, which defeated the point of pinning.
  // Search still applies: an item filtered out by the query drops from the
  // block too.
  /** La chiave della tessera trascinata FUORI dai fissati, mentre il cursore è
   *  sulla lista. È solo l'anteprima: lo sfissaggio avviene al drop. */
  const [unpinPreview, setUnpinPreview] = useState<string | null>(null);
  /** La colonna che scorre: col dito serve il suo RETTANGOLO, perché il gesto
   *  non le manda nessun evento (vedi `sfissaDalDito`). */
  const colonna = useRef<HTMLDivElement>(null);
  // Reorders, accordions, pins and archives move the rows instead of making
  // them jump (see useSidebarRowFlip).
  useSidebarRowFlip(colonna);
  const { listProps: orderListProps, dropLine: orderLine, placeByFinger } = useHandOrder({ allItems, listOrder, onListOrderChange, column: colonna });

  /**
   * IL DITO È QUI SOPRA LA LISTA? — la stessa domanda che col mouse è implicita.
   *
   * Col mouse il bersaglio lo sceglie il browser: `dragover` arriva alla colonna
   * solo quando ci sei sopra, e il ramo «sono sui fissati» è un `closest`. Col
   * dito il trascinamento è catturato da `useTouchDrag` e alla colonna non
   * arriva niente: restano due numeri, e la stessa decisione va presa per
   * rettangoli. Le due condizioni sono le stesse, nello stesso ordine: dentro la
   * colonna, e non dentro il blocco dei fissati (lì il rilascio è un riordino, e
   * servirlo due volte vorrebbe dire riordinare e sfissare nello stesso gesto).
   */
  /** L'ingresso della griglia dei fissati per un dito che arriva da fuori: lo
   *  depone lei stessa, e le righe lo chiamano. Vedi `PinnedExternalTouch`. */
  const versoIFissati = useRef<PinnedExternalTouch | null>(null);

  /**
   * IL TRASPORTO DEL DITO PER LE RIGHE — uno per tutta la sidebar.
   *
   * Col mouse questo pezzo non esiste: la riga è `draggable`, il browser porta
   * il gesto fino alla griglia e la griglia lo serve. Col dito il gesto resta
   * dov'è nato, quindi qui si fa a mano l'unica cosa che il browser faceva, cioè
   * consegnare il punto al bersaglio. Il bersaglio poi si comporta come sempre.
   */
  const ditoVersoIFissati = useMemo(() => ({
    onMove: (paneId: string, x: number, y: number) =>
      versoIFissati.current?.move(pinKeyFromPaneId(paneId), x, y),
    onDrop: (paneId: string, x: number, y: number) => {
      if (placeByFinger(paneId, x, y)) { versoIFissati.current?.cancel(); return; }
      versoIFissati.current?.drop(pinKeyFromPaneId(paneId), x, y);
    },
    onCancel: () => versoIFissati.current?.cancel(),
  }), [placeByFinger]);

  /**
   * MOVE BY DRAG (card 43ff321b): a chat dropped on the middle of another chat
   * row goes under that chat. One object for the whole sidebar, like the finger
   * transport above: the row is `memo` and always receives the same object.
   */
  const moveChat = useMoveChat();
  const topicsRef = useRefMirror(topics);
  const nestDrop = useMemo(() => {
    const chatOf = (paneId: string | null) => {
      if (!paneId) return null;
      const id = paneId.startsWith('chat:') ? paneId.slice('chat:'.length) : paneId;
      return topicsRef.current[id] ?? null;
    };
    return {
      accepts: (paneId: string | null, targetId: string) => {
        const dragged = chatOf(paneId);
        const target = topicsRef.current[targetId];
        if (!dragged || !target || dragged.id === target.id || dragged.isGlobalOrchestrator || target.archived) return false;
        if ((dragged.subagentOf ?? dragged.adoptedBy) === target.sessionKey) return false;
        return !chatsBelow(topicsRef.current, dragged.sessionKey).has(target.sessionKey);
      },
      onNest: (paneId: string, targetId: string) => {
        const dragged = chatOf(paneId);
        const target = topicsRef.current[targetId];
        if (dragged && target) void moveChat(dragged, { parent: target.sessionKey }, target.name);
      },
    };
  }, [moveChat, topicsRef]);

  const sfissaDalDito = useCallback((x: number, y: number): boolean => {
    const col = colonna.current;
    if (!col) return false;
    const dentro = (el: Element) => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    };
    if (!dentro(col)) return false;
    const fissati = col.querySelector('[data-testid="sidebar-pinned-section"]');
    return !(fissati && dentro(fissati));
  }, []);
  useEffect(() => {
    // Il gesto è finito, comunque sia finito: rilasciato, annullato con Escape,
    // uscito dalla finestra. `dragend` bolla fino a window in tutti e tre i
    // casi, ed è l'unico segnale che non oscilla mentre il cursore si muove.
    const fine = () => setUnpinPreview(null);
    window.addEventListener('dragend', fine);
    return () => window.removeEventListener('dragend', fine);
  }, []);

  // Which browser ids have a REAL session open right now -- the calendar
  // hover preview reads a screenshot from one of these, never from a
  // synthetic "closed tab" fallback.
  const openBrowserContextIds = useMemo(() => new Set(browserContexts.map(bc => bc.id)), [browserContexts]);

  const folderTree = useSidebarFolders();
  const pinnedBlock = useMemo(() => {
    if (pinnedItems.length === 0) return [];
    const byId = new Map<string, SidebarItem>();
    const collect = (item: SidebarItem) => {
      if (item.pinned) byId.set(item.id, item);
      item.children?.forEach(collect);
    };
    filteredItems.forEach(collect);
    // La Board generale, quando è fissata, è una tessera come le altre. La riga
    // la costruiamo QUI e non nel builder di proposito: il builder emette le
    // utility dalle tab aperte, e la board ha già una riga dedicata sua — da lì
    // nascerebbero due «Board generale» nel momento in cui apri la tab. Fissata
    // vive nella griglia, non fissata nella sua riga in cima: mai in due posti.
    const needle = searchQuery.trim().toLowerCase();
    for (const folder of folderTree.folders) {
      const pinned = pinnedItems.includes(folderPinKey(folder.id));
      if (pinned && folder.name.toLowerCase().includes(needle)) byId.set(folderPinKey(folder.id), folderItem(folder));
    }
    if (pinnedItems.includes(BOARD_ID)) {
      const q = searchQuery.trim().toLowerCase();
      if (q === '' || BOARD_LABEL.toLowerCase().includes(q)) {
        byId.set(BOARD_ID, boardSidebarItem(boardTaskCount, {
          pinned: true,
          // Senza una riga in cui tornare (`showBoardRow`, lo STESSO valore che
          // decide `boardRow` più sotto), sfissarla non la riporta in lista: la
          // fa sparire e basta — quindi la tessera si marca `pinOnly` e il menu
          // offre «togli», non «rimetti in lista».
          ...(showBoardRow ? {} : { pinOnly: true }),
        }));
      }
    }
    return pinnedItems.flatMap(id => {
      const item = byId.get(id);
      return item && !stripPaneIds?.has(sidebarItemPaneId(item)) ? [item] : [];
    });
  }, [filteredItems, pinnedItems, boardTaskCount, showBoardRow, searchQuery, stripPaneIds, folderTree]);
  // The closed rows of no project close the list as one block of their own,
  // so none of them lands under a project row it has nothing to do with.
  const unpinnedAll = useMemo(() => {
    const { rows, closedAppRows } = closedAppRowsLast(filteredItems.filter(i => !i.pinned && !stripPaneIds?.has(sidebarItemPaneId(i))));
    return [...rows, ...closedAppRows];
  }, [filteredItems, stripPaneIds]);
  // The person's folders take their rows out of the list; a pinned one is in both.
  const folderRows = useSidebarFolderRows(filteredItems, { query: searchQuery, topics, terminalSessions, attention });
  const unpinnedItems = useMemo(() => withoutFiled(unpinnedAll, folderRows.filed), [unpinnedAll, folderRows.filed]);

  /**
   * Sfissare, con la rete quando serve.
   *
   * Per la maggior parte delle tessere togliere il pin è un cambio di posto:
   * la riga torna in lista. Per quelle il cui unico appiglio ERA il pin
   * (`pinOnly`, vedi `buildSidebarItems`) è invece una CANCELLAZIONE, e senza
   * niente che lo dica è il modo in cui è sparita «edm contratto».
   *
   * Sta qui, in un posto solo, perché le porte dello sfissaggio sono quattro —
   * il drop sulla lista, il menu della tessera (terminale/browser/board), il
   * menu del progetto, il menu della chat — e una dimenticata è di nuovo una
   * sparizione muta. Il `prima` si legge ADESSO: un istante dopo la tessera non
   * è più fra i fissati e la sua cella non esiste più, e l'annulla rimette
   * lista e disposizione INSIEME (altrimenti la tessera torna accodata in
   * fondo, cioè il gesto resta distruttivo per metà).
   */
  const sfissaConRete = useCallback((key: string, sfissa: (id: string) => void) => {
    const tessera = pinnedBlock.find(i => i.id === key);
    const prima = tessera?.pinOnly === true ? onSnapshotPinned?.() : undefined;
    sfissa(key);
    if (prima && onRestorePinned) {
      toast.warning(
        tr('sidebar.unpinnedGone', { nome: tessera?.name ?? '' }),
        8000,
        { label: tr('sidebar.undo'), onClick: () => onRestorePinned(prima) },
      );
    }
  }, [pinnedBlock, onSnapshotPinned, onRestorePinned, toast, tr]);

  // ── Appartenenza al gruppo ───────────────────────────────────────────────
  // Con i gruppi accesi ogni riga va nella card del SUO gruppo, e chi non è la
  // tab di nessuno resta fuori dalle card (senza etichette: è semplicemente
  // roba che non sta in un gruppo). Senza gruppi non si smista niente: la
  // sidebar resta la lista unica di sempre.
  //
  // Si smistano gli UNpinned: i fissati stanno nel loro blocco in cima, sopra
  // ogni gruppo — è la ragione per cui li hai fissati — e disegnarli anche
  // dentro la card sarebbe la stessa riga due volte.
  const { bySpace, loose } = useMemo(() => {
    if (!spaceScoped) return { bySpace: new Map<string, SidebarItem[]>(), loose: [] as SidebarItem[] };
    return groupSidebarItemsBySpace(unpinnedItems, paneSpaceById ?? new Map<string, string>());
  }, [unpinnedItems, spaceScoped, paneSpaceById]);
  const { rows: looseRows, closedAppRows: looseClosedApp } = useMemo(() => closedAppRowsLast(loose), [loose]);

  // Vista per STATO: attende te / al lavoro / il resto. I Set arrivano dallo
  // store dei segnali — la stessa fonte che dipinge i fill delle righe, quindi la
  // sezione in cui una riga finisce e il suo colore non possono divergere.
  // The state view reads the tier of the attention state: «Ti aspetta»,
  // «Finite», «In background», «Al lavoro» (ATTN-12). A chat waiting on its
  // own background work is never under «Ti aspetta» (BG-4).
  const stateGroups = useMemo(() => {
    if (viewMode !== 'state') return null;
    // A filed chat that waits or works still shows under its state; at rest it stays in its folder.
    const groups = groupSidebarItemsByState(unpinnedAll, attention);
    return { ...groups, rest: withoutFiled(groups.rest, folderRows.filed) };
  }, [unpinnedAll, viewMode, attention, folderRows.filed]);

  // ── ⌘J: the next row waiting for your answer (CHAT-WAIT-03) ──────────────
  // The queue is built from `allItems` in every view, not from the rows drawn:
  // it is the sequence of the «Ti aspetta» section, which in the timeline is
  // also the order on screen. Published to the store for the phone door, which
  // lives outside this tree and needs the count (CHAT-WAIT-04).
  const waitingTargets = useMemo(
    () => waitingQueue(allItems, pinnedItems, attention, questions),
    [allItems, pinnedItems, attention, questions],
  );
  useEffect(() => {
    waitingQueueActions.setQueue(waitingTargets.map(t => t.subject));
  }, [waitingTargets]);

  // ── Handlers ─────────────────────────────────────────────────────────────

  const handleArchive = useCallback(async (topicId: string, archive: boolean) => {
    await onArchiveTopic(topicId, archive);
  }, [onArchiveTopic]);

  // Closing a working sub-agent's terminal kills it, and its Stop cuts a turn
  // another session is waiting on: both ask first (SUBAGENT-20). Archiving a
  // row only hides it (the server does not abort a turn on archive): no question.
  const confirmSubagentStop = useConfirmSubagentStop();
  const confirmTerminalStop = useConfirmTerminalStop();
  const ctxTopics = useTopics();
  const ctxTerminals = useTerminalSessions();
  const labelOfParent = useCallback(
    (key: string) => parentLabel(key, ctxTopics, ctxTerminals),
    [ctxTopics, ctxTerminals],
  );
  const closeInnerChat = useCloseInnerChat(handleArchive);

  const guardedCloseTerminal = useCallback((sessionId: string) => {
    void confirmTerminalStop(sessionId).then((ok) => { if (ok) onCloseTerminal?.(sessionId); });
  }, [confirmTerminalStop, onCloseTerminal]);

  // ── Render: single sidebar item ──────────────────────────────────────────

  /**
   * `depth` è il LIVELLO di annidamento, e va passato: ogni riga lo traduce in
   * `rowIndent(depth)`, che è la stessa aritmetica dei
   * figli di un progetto nell'albero e dei sotto-agenti di un terminale. Chi
   * disegna righe dentro un contenitore proprio (la fascia di una tessera
   * fissata) DEVE dichiararlo, o quelle righe escono a filo del bordo mentre le
   * stesse righe altrove sono rientrate — la tabulazione che salta.
   */
  const renderItem = (item: SidebarItem, depth = 0) => {
    switch (item.type) {
      case 'project':
        return renderProjectItem(item);
      case 'chat':
        return renderChatItem(item, depth);
      case 'channel':
        return renderChannelItem(item, depth);
      case 'terminal':
        return renderTerminalItem(item, depth);
      case 'browser':
        return renderBrowserItem(item, depth);
      case 'utility':
        return renderUtilityItem(item);
    }
  };

  // ── Channel item: read in the one reading tab ───────────────────────────
  const inFrontOfAll = (item: SidebarItem) => item.channel?.chat === channelInFront && focusedTopicId === CHANNEL_PANE;
  const renderChannelItem = (item: SidebarItem, depth: number) => (
    <ChannelRow key={item.id} item={item} depth={depth} focused={inFrontOfAll(item)} open={item.channel?.chat === channelInFront && openPanels.includes(CHANNEL_PANE)} />
  );

  // ── Utility item (Board generale, Statistics, …) ─────────────────────────
  // Tab-driven row like every other type: shows while the `__<type>__` tab is
  // open, focuses it on click. Opening goes through the same global event the
  // "+" menus use (usePanelLifecycle listens and calls handleOpenAsPage, which
  // is an idempotent open-or-focus).
  const renderUtilityItem = (item: SidebarItem) => {
    const Icon = UTILITY_ROW_ICONS[item.icon] ?? LayoutGrid;
    const utilType = item.id.slice(2, -2);
    const isFocused = focusedTopicId === item.id;
    const isOpen = openPanels.includes(item.id);
    const open = () => {
      if (reopenClosed(item)) return;
      if (item.projectPath) { window.dispatchEvent(new CustomEvent(GO_TO_PANE_EVENT, { detail: { paneId: item.id } })); return; }
      window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: utilType } }));
    };
    return (
      // A card with the name as its button and the circle beside it, like every
      // other row: a single <button> could not hold a command of its own, and
      // a closed page needs one to be archived.
      <div
        key={item.id}
        role="treeitem"
        aria-selected={isFocused}
        data-testid={item.projectPath ? 'sidebar-project-view' : `sidebar-utility-${utilType}`}
        data-tab-state={isOpen ? 'open' : 'closed'}
        onContextMenu={(e) => {
          e.preventDefault();
          if (!e.currentTarget.contains(e.target as Node)) return;
          const entries: { item: MenuItemModel; run: () => void }[] = [
            isOpen && onCloseTab
              ? { item: { id: 'close', label: tr('common.close'), icon: X }, run: () => onCloseTab(item.id) }
              : { item: { id: 'open', label: tr('sidebar.openTab'), icon: ArrowUpRight }, run: open },
          ];
          if (!isOpen && item.closed && onForgetClosedTab) {
            entries.push({ item: { id: 'archive', label: tr('sidebar.archiveRow'), icon: Archive }, run: () => onForgetClosedTab(item.id, item.name) });
          }
          setTabMenu({ x: e.clientX, y: e.clientY, name: item.name, entries });
        }}
        {...{ [ROW_EXIT_ATTR]: item.id }}
        // La card di ogni altra riga, CHIAMATA invece che ricopiata. `gap-2` e
        // glifo nello slot condiviso: stessa colonna del nome della riga board,
        // dei terminali e dei browser (vedi ROW_GLYPH_SLOT).
        className={`group ${ROW_CARD} flex items-center gap-2 ${ROW_PX} ${ROW_H} select-none ${
          sidebarRowCard({ focused: isFocused, tab: isOpen ? 'open' : 'closed' })
        }`}
        style={{ width: `calc(100% - ${ROW_INSET * 2}px)` }}
      >
        <button type="button" onClick={open} className="flex items-center gap-2 flex-1 min-w-0 h-full text-left">
          {/* No accordion box: a utility row has nothing to expand, and its
              glyph starts at the row inset like the nav tiles and the project
              names (LAYOUT-26). */}
          {/* Glifo NEUTRO: nella sidebar il colore dice uno STATO (attenzione,
              selezione), non un'identità. */}
          <span className={ROW_GLYPH_SLOT} data-row-glyph-slot="glyph">
            <Icon size={ROW_GLYPH} className="text-app-text-secondary" />
          </span>
          <span className={`${TAB_LABEL_TYPE} flex-1 text-left truncate`} data-row-name="utility">{item.name}</span>
        </button>
        <ElsewhereGlyph paneId={item.id} />
        {/* Split schematic, like every other row: its pane id IS the row id. */}
        <RowSplitMap paneId={item.id} />
        {/* Suppressed while focused, the same rule the chat row uses. */}
        {!isFocused && <NotificationBadge count={item.notificationCount} />}
        {(isOpen ? onCloseTab : item.closed && onForgetClosedTab) && (
          <TabStateRail
            className={`${ROW_ACTIONS} ${ROW_ACTION_BOX}`}
            paneId={item.id}
            name={item.name}
            onCloseTab={isOpen && onCloseTab ? () => onCloseTab(item.id) : undefined}
            onForgetClosed={!isOpen && onForgetClosedTab ? () => onForgetClosedTab(item.id, item.name) : undefined}
          />
        )}
      </div>
    );
  };

  // ── Chat item ────────────────────────────────────────────────────────────

  // Sidebar click decision ladder, step (a): a topic detached in ANOTHER window
  // focuses that OS window rather than reopening here. The normal open/focus
  // path resolves the remaining space/active/closed steps (b to d) inside
  // usePanelLifecycle.
  const handleChatRowClick = useCallback(
    (topicId: string, detachedWindowLabel: string | undefined, e?: React.MouseEvent) => {
      // Only the desktop shell can bring another OS window forward. A web
      // client (a phone over Tailscale, a browser tab) has no window to focus:
      // gating it sent every chat open on the Mac to a window it cannot raise,
      // so the row never opened anything there. Off the shell, open it here.
      if (detachedWindowLabel && isTauri) {
        // A chat held by another window never mounts a pane in this one, so
        // this window's seen event (its focused pane) can never reach it: the
        // click that brings that window forward is the look, here. Any other
        // row click focuses the chat's pane and the seen event clears it.
        sendAttentionSeen([topicSubject(topicId)]);
        // The focus fails when the window closed before the next presence snapshot,
        // or is on another machine of the same server: the chat opens here.
        void showPaneInWindow(detachedWindowLabel, topicId).then((shown) => { if (!shown) onTopicClick(topicId); });
        return;
      }
      onTopicClick(topicId, e);
    },
    [onTopicClick],
  );

  /** A terminal row's click opens (focuses) it and sends the seen of its
   *  subject to the server's door (ATTN-06): the row and ⌘J say "I looked"
   *  at once, without waiting for the dwell of the pane it opens. One handler
   *  for the row and for ⌘J, so the chord cannot drift from the click
   *  (CHAT-WAIT-03). */
  const handleTerminalRowClick = useCallback((sessionId: string, sessionName: string) => {
    sendAttentionSeen([terminalSubject(sessionId)]);
    onTerminalClick?.(sessionId, sessionName);
  }, [onTerminalClick]);

  /**
   * A row whose tab lives in a group this window is not showing: take the
   * window there first, as the card's capture click does (`SpaceGroups`), or
   * the chat opens in a group you cannot see. ⌘J and the pinned tile take the
   * same detour; with the group in a window of its own, `goToSpace` brings
   * that window to the front instead. A pinned row is drawn in no card, so its
   * group comes from the pane map (`sidebarItemSpace`).
   */
  const goToHomeSpaceOf = useCallback((item: SidebarItem) => {
    if (!spaceScoped) return;
    const home = [...bySpace].find(([, rows]) =>
      rows.some(row => row === item || (row.children ?? []).includes(item)))?.[0]
      ?? sidebarItemSpace(item, allItems, paneSpaceById ?? new Map<string, string>());
    if (home && !spaceCards.some(card => card.id === home && card.active)) goToSpace(home);
  }, [spaceScoped, bySpace, allItems, paneSpaceById, spaceCards, goToSpace]);

  // ⌘J and the phone door announce `NEXT_WAITING_EVENT`; the step is taken
  // here, where the order, the focused row and the row's click all live. The
  // focused row is the App-level panel or, for a project window, its active
  // inner tab: the same pair every row's `isFocused` reads.
  useEffect(() => {
    const onNext = () => {
      const queue = waitingTargets.map(t => t.subject);
      const projectPath = focusedTopicId ? getProjectPathFromPaneId(focusedTopicId) : null;
      const focusedPane = projectPath === null ? focusedTopicId : activePaneByProject[projectPath] ?? null;
      const focused = focusedPane ? getTerminalSessionFromPaneId(focusedPane) ?? pinKeyFromPaneId(focusedPane) : null;
      const next = nextWaiting(queue, focused, useWaitingQueueStore.getState().last);
      const target = waitingTargets.find(t => t.subject === next);
      if (!target) {
        toast.info(tr(queue.length === 0 ? 'sidebar.noChatWaiting' : 'sidebar.noOtherChatWaiting'));
        return;
      }
      waitingQueueActions.setLast({ queue, target: target.subject });
      goToHomeSpaceOf(target.item);
      if (target.kind === 'chat') handleChatRowClick(target.subject, target.item.detachedWindowLabel);
      else handleTerminalRowClick(target.subject, target.item.name);
    };
    window.addEventListener(NEXT_WAITING_EVENT, onNext);
    return () => window.removeEventListener(NEXT_WAITING_EVENT, onNext);
  }, [waitingTargets, focusedTopicId, activePaneByProject, handleChatRowClick, handleTerminalRowClick, toast, tr, goToHomeSpaceOf]);

  /**
   * `chip: false` for a row drawn INSIDE its own worktree section: the header
   * already names the worktree, and repeating it on every row beneath is the
   * same noise the changed-files strip refuses (`changesStripBranch.ts`).
   * Everywhere else — base list, standalone, state view, pinned tile — the
   * chip is the only thing that says the topic has a branch of its own.
   */
  const renderChatItem = (item: SidebarItem, depth = 0, opts?: { chip?: boolean; inProject?: boolean }) => {
    const topic = item.topic!;
    const isOpen = openPanels.includes(topic.id);
    // Open inside its project window (a nested row): the circle closes it there.
    const openInProject = depth > 0 && !!topic.projectPath
      && (allOpenPaneIds.has(createPaneId('chat', topic.id)) || allOpenPaneIds.has(topic.id));
    const closeTab = item.archived
      ? undefined
      : isOpen && onCloseTab
        ? () => onCloseTab(topic.id)
        : openInProject
          ? () => closeInnerChat(topic.projectPath!, topic.id)
          : undefined;
    const worktree = opts?.chip === false ? null : worktreeChipFor(topic, worktreesById) ?? folderChip(item);
    // Focused directly, OR the active inner chat of the focused project.
    const isFocused = focusedTopicId === topic.id
      || isActiveInnerChild(topic.projectPath, createPaneId('chat', topic.id));
    // Sub-agents this chat spawned as an orchestrator (MCP spawn_agent) render
    // nested one level deeper, opened from this row's own chevron.
    const subAgents = item.subAgents || [];
    // The open cards this chat opened are its children too (17/12): counted
    // in a chip of the row itself, beside the sub-agents' one, and drawn under
    // it with them. ONE open state for all of them, the row's chevron.
    const cards = cardsByTopic.get(topic.id);
    const pages = isMobile ? undefined : pagesByTopic.get(topic.id);
    const toggle = subAgents.length > 0 || cards || pages ? subagentsToggle(item.id, subAgents, cards?.length ?? 0, pages?.length ?? 0) : undefined;

    const row = (
      <TopicItem
        key={item.id}
        topic={topic}
        depth={depth}
        hasChildren={!!toggle}
        isExpanded={toggle?.open ?? false}
        isOpen={isOpen}
        isFocused={isFocused}
        isPreview={previewPanelId === topic.id}
        /* isStreaming is now read from StreamingContext inside TopicItem —
           no need to drill it through. */
        notificationCount={item.notificationCount}
        onToggle={toggle?.onToggle ?? noToggle}
        subagents={toggle}
        onClick={(e) => { if (!reopenClosed(item)) handleChatRowClick(topic.id, item.detachedWindowLabel, e); }}
        onDoubleClick={(e) => onTopicDoubleClick(topic.id, e)}
        onContextMenu={(e) => onTopicContextMenu(e, topic)}
        onArchive={handleArchive}
        onCloseTab={closeTab}
        // A tab of a project window has the same two looks as a top-level one:
        // open = fill, closed = none (25/11, closing one inside a project used
        // to change nothing on screen).
        tab={depth === 0 ? (isOpen ? 'open' : 'closed') : opts?.inProject ? (isOpen || openInProject ? 'open' : 'closed') : undefined}
        // Col dito la riga si fissa trascinandola in cima, come col mouse. Solo
        // se non è GIÀ fissata: la sua tessera c'è, e il gesto sarebbe un
        // bersaglio che si accende senza rispondere.
        touchDrag={item.pinned ? undefined : ditoVersoIFissati}
        nestDrop={nestDrop}
        onStopStreaming={!topic.isGlobalOrchestrator && stopSession ? async () => {
          // A native sub-agent's turn belongs to the session that spawned it:
          // the Stop button only shows while it streams, so it asks (SUBAGENT-20).
          if (!await confirmSubagentStop(chatStopTarget(topic, true, labelOfParent))) return;
          // Si archivia solo se il server ha davvero buttato via la chat: qui
          // lo Stop non ferma soltanto, fa SPARIRE il topic dalla sidebar, ed è
          // la mossa che nell'incidente del 10 agosto il client si prendeva da
          // solo su un turno che aveva già lavorato.
          void stopSession(topic.sessionKey).then((discarded) => {
            // Route through the same deferred wrapper the row's Archive button
            // uses (not a raw onArchiveTopic call) so both paths share one
            // contract; surface a failed archive instead of dropping it silently.
            if (discarded) handleArchive(topic.id, true).catch(() => {});
          });
        } : undefined}
        isArchived={item.archived}
        pinned={!!item.pinned}
        detachedWindowLabel={item.detachedWindowLabel}
        worktree={worktree}
        cards={cards && toggle ? { cards, open: toggle.open, onToggle: toggle.onToggle } : undefined}
        pages={pages && toggle ? { pages, open: toggle.open, onToggle: toggle.onToggle } : undefined}
        /* Niente `onTogglePin`: la riga chat non ha più un menu suo dove
           metterlo — il «...» apre il menu del tasto destro, che il «Fissa» ce
           l'ha già (glielo passa App). Continuare a passarla la teneva viva
           come prop dichiarata e destrutturata a vuoto in TopicItem.
           E niente `hideIcon`: spegneva il glifo `Archive` sulle sotto-righe, e
           quel glifo non esiste più su nessuna riga (vedi ARCHIVED_ROW). */
      />
    );
    return (
      // A flex column, so the row and its children keep the 6px step (a block
      // collapses the two `my-[3px]` into 3). Around a chat with no children
      // too: wrapped only once its cards arrived, the row was mounted again and
      // a finger holding it at that moment lost its menu.
      <div key={item.id} className="flex flex-col" data-chat-children={toggle && (toggle.open ? 'open' : 'closed')}>
        {row}
        {/* The children unroll under the row and roll back into it (17/12:
            "the passage is smooth, with no jumps"): the transcript's own fold,
            height from 0 to the content's, the row itself never moves or
            changes shape. Closed, they leave the tree: the chips on the row
            are all that is left of them. A flex column inside too, or the
            first child's margin would escape the clip and land at the end. */}
        {toggle && <DisclosureBody open={toggle.open} className="flex flex-col" testId="chat-children">
          {subAgents.map(child => renderSubAgentItem(child, depth + 1))}
          {cards && <TopicCardRows cards={cards} depth={depth + 1} topicId={topic.id} />}
          {pages && <TopicPageRows pages={pages} depth={depth + 1} topicId={topic.id} />}
        </DisclosureBody>}
      </div>
    );
  };

  // The accordion that holds a parent's sub-agents: a header with the count, a
  // dot while one works and an amber one while one waits on the person, the
  // rows only once opened (SUBAGENT-21).
  const subagentSubject = (child: SidebarItem) => child.type === 'chat' ? topicSubject(child.topic!.id) : terminalSubject(child.terminal!.id);
  const subagentIsWorking = (child: SidebarItem) => attention.get(subagentSubject(child))?.state === 'working';
  const subagentNeedsYou = (child: SidebarItem) => attention.get(subagentSubject(child))?.state === 'needs-you';
  const subagentIsFocused = (child: SidebarItem) => {
    const paneId = child.type === 'chat' ? child.topic!.id : `terminal:${child.terminal!.id}`;
    return focusedTopicId === paneId
      || isActiveInnerChild(child.projectPath, child.type === 'chat' ? createPaneId('chat', child.topic!.id) : paneId);
  };
  // The state of the chevron that opens a parent's sub-agents (SUBAGENT-21):
  // closed by default, opened by the person or by a child in front.
  // `cards` and `pages`: the chat's other children; with no sub-agent the
  // chevron says their count.
  const subagentsToggle = (parentId: string, subAgents: SidebarItem[], cards = 0, pages = 0): SubagentsToggleState => {
    const summary = summarizeSubagents(subAgents, subagentIsWorking, subagentIsFocused, subagentNeedsYou);
    // How many work right now, at any depth: the same number as the parent's tab.
    const atWork = agentsAtWorkUnder([...liveChildren.values()], parentId);
    const count = summary.count === 0
      ? cards === 0 && pages > 0
        ? (pages === 1 ? tr('sidebar.pages.one') : tr('sidebar.pages.many', { n: pages }))
        : (cards === 1 ? tr('sidebar.cards.one') : tr('sidebar.cards.many', { n: cards }))
      : summary.count === 1 ? tr('sidebar.subagents.one') : tr('sidebar.subagents.many', { n: summary.count });
    return {
      open: isAccordionOpen(parentId, openedSubagents, summary),
      count: summary.count,
      label: atWork > 0 ? `${count} · ${tr('sidebar.subagents.atWork', { n: atWork })}` : count,
      agents: atWork,
      needsYou: summary.needsYou,
      onToggle: () => toggleSubagents(parentId),
    };
  };

  // A nested sub-agent row: a native child is a chat, a CLI child a terminal.
  const renderSubAgentItem = (item: SidebarItem, depth: number) =>
    item.type === 'chat' ? renderChatItem(item, depth) : renderTerminalItem(item, depth);

  // ── Terminal item ────────────────────────────────────────────────────────

  const renderTerminalItem = (item: SidebarItem, depth = 0, inProject = false) => {
    const ts = item.terminal!;
    const paneId = `terminal:${ts.id}`;
    // Highlight ONLY the focused (current) terminal: either it's the App-focused
    // pane, OR it's the active inner pane of the focused project (terminals open
    // INSIDE a project, so focusedPanelId stays the project pane — without this
    // only the folder would light). A merely-open-elsewhere terminal gets the
    // subtle "open" styling.
    const isFocused = focusedTopicId === paneId || isActiveInnerChild(item.projectPath, paneId);
    const isOpen = allOpenPaneIds.has(paneId);
    const subAgents = item.subAgents || [];
    const toggle = subAgents.length > 0 ? subagentsToggle(item.id, subAgents) : undefined;

    const row = (
      <TerminalSidebarItem
        key={item.id}
        session={ts}
        worktree={folderChip(item)}
        isFocused={isFocused}
        isOpen={isOpen}
        notificationCount={item.notificationCount}
        isTouch={isTouch}
        depth={depth}
        pinned={!!item.pinned}
        lastActivity={item.lastActivity}
        onTerminalClick={item.closed && onReopenClosedTab ? () => { reopenClosed(item); } : handleTerminalRowClick}
        // A top-level terminal row closes its TAB, like the strip's X: the
        // session resumes from the closed row. Killing it outright is what a
        // nested row (inside a project) still does.
        onCloseTerminal={item.closed
          ? undefined
          : depth === 0 && isOpen && onCloseTab
            ? (sid) => { void confirmTerminalStop(sid).then((ok) => { if (ok) onCloseTab(paneId); }); }
            : onCloseTerminal ? guardedCloseTerminal : undefined}
        onArchiveClosed={item.closed && onForgetClosedTab ? () => onForgetClosedTab(paneId, item.name) : undefined}
        tab={depth === 0 || inProject ? (isOpen ? 'open' : 'closed') : undefined}
        subagents={toggle}
        onOpenAsProject={onOpenAsProject}
        // La stessa rete del drop e delle tessere: un terminale chiuso vive in
        // sidebar solo finché è fissato, e la voce di menu non lo dice.
        onTogglePin={onTogglePin
          ? () => (item.pinned ? sfissaConRete(paneId, onTogglePin) : onTogglePin(paneId))
          : undefined}
      />
    );
    // Sub-agents (orchestrator-spawned) render nested one level deeper, opened from the row's chevron.
    // Wrapped with none too, so the first one to arrive does not mount the row again.
    return (
      <div key={item.id} className="flex flex-col">
        {row}
        {toggle && <DisclosureBody open={toggle.open} className="flex flex-col" followContent={false}>
          {() => subAgents.map(child => renderSubAgentItem(child, depth + 1))}
        </DisclosureBody>}
      </div>
    );
  };

  // ── Browser item ─────────────────────────────────────────────────────────

  const renderBrowserItem = (item: SidebarItem, depth = 0, inProject = false) => {
    const bc = item.browser!;
    const paneId = `browser:${bc.id}`;
    // Focused directly, OR the active inner browser of the focused project —
    // mirrors the chat/terminal rows. Behavior-preserving today (the builder
    // doesn't tag browser items with a projectPath, so isActiveInnerChild is a
    // no-op), correct once browsers can nest inside a project window.
    const isFocused = focusedTopicId === paneId || isActiveInnerChild(item.projectPath, paneId);
    const isOpen = !isFocused && allOpenPaneIds.has(paneId);
    return (
      <BrowserSidebarItem
        key={item.id}
        bc={bc}
        itemName={item.name === NEW_TAB_LABEL ? tr('newTab.title') : item.name}
        isNewTab={item.name === NEW_TAB_LABEL}
        worktree={folderChip(item)}
        depth={depth}
        isFocused={isFocused}
        isOpen={isOpen}
        pinned={!!item.pinned}
        onOpenBrowser={item.closed && onReopenClosedTab ? () => { reopenClosed(item); } : onOpenBrowser}
        onCloseBrowser={item.closed ? undefined : onCloseBrowser}
        onArchiveClosed={item.closed && onForgetClosedTab ? () => onForgetClosedTab(paneId, item.name) : undefined}
        tab={depth === 0 || inProject ? (allOpenPaneIds.has(paneId) ? 'open' : 'closed') : undefined}
        onTogglePin={onTogglePin
          ? () => (item.pinned ? sfissaConRete(paneId, onTogglePin) : onTogglePin(paneId))
          : undefined}
      />
    );
  };

  // ── Project children, split by worktree ──────────────────────────────────
  //
  // ONE renderer for the rows under a project, wherever the project is drawn
  // (the accordion in the tree, the strip of a pinned tile): the base rows
  // first, then one section per worktree when live topics sit on more than
  // one. Two call sites and one function, so the tile cannot show a flat list
  // where the tree shows sections.
  const renderProjectChildren = (children: SidebarItem[], pp: string, depth: number) => {
    const channelRows = children.filter((child) => child.type === 'channel');
    const channelsKey = `channels:${pp}`;
    const { base, sections } = groupProjectChildrenByWorktree(channelRows.length > 0 ? children.filter((child) => child.type !== 'channel') : children, worktreesById);
    const row = (child: SidebarItem, d: number, inSection: boolean) => {
      if (child.type === 'chat') return renderChatItem(child, d, { chip: !inSection, inProject: true });
      if (child.type === 'terminal') return renderTerminalItem(child, d, true);
      if (child.type === 'browser') return renderBrowserItem(child, d, true);
      // A project inside a folder: its whole row, one step in.
      if (child.type === 'project') return renderProjectItem(child);
      if (child.type === 'utility') return renderUtilityItem(child);
      return null;
    };
    const baseGroupId = `project:${pp}:base`;
    return (
      <>
        {channelRows.length > 0 && (
          <ChannelRows channels={channelRows} depth={depth} open={openedSubagents.has(channelsKey)} onToggle={() => toggleSubagents(channelsKey)}
            inFront={inFrontOfAll} whole={!!searchQuery.trim()} renderRow={(child) => renderChannelItem(child, depth)} />
        )}
        {pagedRows(baseGroupId, base, items => items.map(child => row(child, depth, false)))}
        {sections.map(section => (
          <WorktreeSection
            key={`worktree:${section.worktreeId}`}
            worktreeId={section.worktreeId}
            name={section.worktree?.name ?? ''}
            branchName={section.worktree?.branchName ?? null}
            depth={depth}
            onNewTopic={onNewTopicInWorktree ? () => onNewTopicInWorktree(pp, section.worktreeId) : undefined}
          >
            {pagedRows(`project:${pp}:worktree:${section.worktreeId}`, section.items, items => items.map(child => row(child, depth + 1, true)))}
          </WorktreeSection>
        ))}
      </>
    );
  };

  // ── Project item (accordion) ─────────────────────────────────────────────

  /** The questions this row counts, and where a press on them goes (`questionPlaces`). */
  const chipFor = (key: string, onFill?: boolean) => {
    const chats = questionPlaces.get(key);
    return chats && <QuestionsChip topicIds={chats} onOpen={(id) => handleChatRowClick(id, undefined)} onFill={onFill} />;
  };

  // Every question on the drawn row nearest to its chat, once (`questionPlaces`).
  // Read from the same states the rows below are drawn by.
  const isFrontOf = (item: SidebarItem) => (openPanels.includes(createPaneId('project', item.projectPath!)) || focusedTopicId === createPaneId('project', item.projectPath!)
    ? projectActiveTopics?.[item.projectPath!] ?? undefined : undefined);
  const columnState: ColumnState = {
    isOpen: (item) => isAccordionOpen(item.id, openedSubagents, summarizeSubagents(item.subAgents ?? [], subagentIsWorking, subagentIsFocused)),
    isProjectOpen: (item) => expandedProjects.has(item.id),
    isTileOpen: (item) => openTiles.has(item.id) && (item.children?.length ?? 0) > 0,
    frontChatOf: isFrontOf,
  };
  const listed = (items: readonly SidebarItem[]) => items.map((i) => rowOf(i, columnState));
  const sectionsShown = !!stateGroups && STATE_SECTIONS.some(({ key }) => key !== 'rest' && stateGroups[key].length > 0);
  // The tabs of the strip say their own: a chat, or the chats of a project out of sight.
  const inStrip = !stripPaneIds ? [] : filteredItems.filter((i) => stripPaneIds.has(sidebarItemPaneId(i))).flatMap((i) => (
    i.topic ? [i.topic.id]
      : i.type !== 'project' || !i.projectPath ? []
        : focusedTopicId !== sidebarItemPaneId(i) ? projectChatIds(i.projectPath, topics)
          : (projectOpenPanes[i.projectPath] ?? []).filter((id) => id.startsWith('chat:')).map((id) => id.slice('chat:'.length))));
  const columnRows: ColumnRow[] = [
    { ids: inStrip, shown: [], folded: [] },
    ...(spaceScoped
      ? [...spaceCards.map((card) => boxOf(spaceKey(card.id), !collapsedGroups.has(card.id), listed(bySpace.get(card.id) ?? []))), ...listed(loose)]
      : stateGroups && sectionsShown
        ? STATE_SECTIONS.map(({ key }) => boxOf(sectionKeyOf(`state:${key}`), !collapsedSections.has(`state:${key}`), listed(stateGroups[key])))
        : listed(stateGroups ? stateGroups.rest : unpinnedItems)),
    // Last: a pinned chat whose row is drawn too says it there, a narrow tile has no room for the chip.
    ...pinnedBlock.map((i) => tileOf(i, columnState)),
  ];
  const placesText = JSON.stringify([...placeQuestions(columnRows, questions.keys(), climbFrom(topics, mergedParentOf, (id) => (spaceScoped ? paneSpaceById?.get(id) : undefined)))]);
  // A string first, so the rows wake only when a question moves.
  const questionPlaces = useMemo((): QuestionPlaces => new Map(JSON.parse(placesText)), [placesText]);

  const renderProjectItem = (item: SidebarItem) => {
    const pp = item.projectPath!;
    const isExpanded = expandedProjects.has(item.id);
    const projectPaneId = createPaneId('project', pp);
    const isProjectFocused = focusedTopicId === projectPaneId;
    const isProjectOpen = openPanels.includes(projectPaneId);
    const allArchived = item.archived;
    const children = item.children || [];
    const allChats = children.filter(c => c.type === 'chat').map(c => c.topic!);
    // The folder is selected whenever its project is the focused pane — exactly
    // like the project's tab in the tab bar. Its active inner child also lights
    // (below): now that selection is a flat fill (no ring/shadow), folder + child
    // read as one clean nested-selection block, not overlapping rows.
    const folderFilled = isProjectFocused;
    // Attention TIER rolled up from the project's lit children ('needs-you'
    // beats 'error' beats 'done'). A blue or red fill only shows on an
    // UNfocused folder (focus clears it), so the name/badge must switch to the
    // on-fill treatment then — otherwise the hardcoded muted name colour +
    // default blue badge render grey-on-fill / blue-on-blue.
    const projTier = projectAttention(attention, pp, topics, terminalSessions).tier;
    const projectFill = attentionFillFor(projTier, folderFilled);
    const projOnFill = projectFill !== null;
    const questionsChip = chipFor(item.id, projOnFill);
    const ringing = numberBeyondQuestions(item, questions);
    // The project's own board, as a chip on the name's line, open or folded:
    // only when the board holds open cards for it (a project with no tasks shows none).
    const kanbanOpenCards = openCardsByBoardProject.get(boardIdForPath(pp)) ?? 0;
    const boardChipShown = kanbanOpenCards > 0 && !!onAddProjectPane;
    // The empty stretches of the row answer like the name.
    // What the pin already takes of the room the row's commands float over (`.project-yield`).
    const yieldRoom = { '--row-marks': item.pinned ? '20px' : '0px' } as React.CSSProperties;
    const pressName = (e: React.MouseEvent<HTMLElement>) =>
      e.currentTarget.closest(`.${ROW_CARD}`)?.querySelector<HTMLElement>('[data-testid^="project-toggle-"]')?.click();
    // Open, the project and its tabs are ONE card; closed, the same box holds
    // the header alone (`ProjectShell`). The header is flush with it, no margin
    // (card 76c69af7: same left, padding and height, pinned by the island e2e).
    // The rows inside take their inset and their one gap from index.css
    // (`.project-rows`). Inside a folder the row lives on the folder's card: no
    // card of its own.
    const rowsOpen = isExpanded && children.length > 0;
    const islandOpen = !item.inFolder && rowsOpen;
    // Folded, an open project keeps showing the chat in front.
    const activeChild = children.find(inFrontOfAll) ?? (isProjectOpen || isProjectFocused
      ? children.find(c => c.id === projectActiveTopics?.[pp] && c.type === 'chat')
      : undefined);

    return (
      <ProjectShell key={item.id} open={islandOpen}
        member={item.inFolder}
        {...{ [ROW_EXIT_ATTR]: projectPaneId }}
        data-project-folder={boardIdForPath(pp)}
        data-folder-member={item.inFolder ? item.name : undefined}
      >
        <LongPressRow
          // Col dito il menu del progetto non esisteva: il tasto destro ne apre
          // quattro voci — «Segna tutto come letto», «Fissa», «Muta notifiche»,
          // «Archivia» — e da telefono se ne raggiungeva UNA. Tenere premuto apre
          // ORA lo stesso menu del mouse (evento `contextmenu` sintetizzato,
          // stesso `onContextMenu` qui sotto): un menu solo, per costruzione.
          isTouch={isTouch}
          data-tab-state={isProjectOpen ? 'open' : 'closed'}
          // `ROW_PX` su entrambi i lati. Il commento che stava qui descriveva un
          // `pl-1 pr-2` che il codice non porta più da tempo: un'asimmetria
          // documentata e non applicata è peggio di nessun commento, perché il
          // prossimo che legge crede di sapere dove comincia la riga.
          className={`group/proj ${ROW_CARD} ${ROW_WIDTH_SCOPE} flex items-center ${ROW_GAP} ${ROW_H} ${ROW_PX} select-none ${allArchived ? ARCHIVED_ROW : ''} ${
            // "Ho guardato un progetto" vuol dire: ho guardato ciò che stava
            // segnalando — guardarne l'INTESTAZIONE non è aver letto le chat che ci
            // stanno dentro. Quel pezzo ora sta dentro `projectAttentionTier`, che
            // salta i figli già visti: letta la chat, la riga resta spenta anche
            // dopo aver selezionato altro (prima tornava blu, perché la fase Claude
            // resta `awaiting-user` fino al turno dopo). `folderFilled` resta come
            // valvola per i figli che nessuna soglia può raggiungere.
            sidebarRowCard({ focused: folderFilled, attention: projectFill, tab: isProjectOpen ? 'open' : 'closed', inline: true })
          }`}
          data-attention={projTier ?? undefined}
          data-attention-fill={projectFill ?? undefined}
          data-pinned={item.pinned ? 'true' : undefined}
          // La riga di un progetto non è mai stata trascinabile: si potevano
          // trascinare chat, terminali e browser, non il progetto — quindi non
          // c'era modo di portarlo in un gruppo o sui fissati, e l'unica strada
          // era il menu contestuale. Porta la chiave della PANE, che per un
          // progetto è il path CODIFICATO: chi riceve apre o sposta una pane, e
          // con la chiave della riga il drop cadrebbe su una pane inesistente.
          // Su touch il drag nativo si spegne: il lift di HTML5 contende lo
          // stesso gesto del «tieni premuto», e chi vince è il caso.
          draggable={!isTouch}
          onDragStart={(e) => {
            e.dataTransfer.setData(DND_TYPES.PANEL_ID, createPaneId('project', pp));
            rememberDraggedPane(createPaneId('project', pp));
            e.dataTransfer.effectAllowed = 'move';
            // L'anteprima è quella CONDIVISA (`lib/dragPreview`), non una terza
            // copia: erano tre pillole scritte a mano con tre ombre e tre
            // padding diversi, e le tre superfici che trascinano mostravano tre
            // cose leggermente diverse per lo stesso gesto. Sotto il nome sta il
            // percorso, perché due progetti si chiamano quasi sempre come la
            // loro cartella e la cartella è l'unica cosa che li distingue.
            startDragPreview(e, {
              title: item.name,
              subtitle: pp,
              badges: item.notificationCount > 0 ? [String(item.notificationCount)] : [],
            });
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            const unseenSubjects = unseenChatSubjects(allChats.map(t => t.id));
            const muted = (loadSettings().mutedProjects ?? []).includes(pp);
            setProjectContextMenu({
              x: e.clientX, y: e.clientY, projectPath: pp, projectName: item.name, lastActivity: item.lastActivity, allArchived, unseenSubjects, pinned: !!item.pinned, muted,
              // The row's own tab commands: with no circle on a closed row, the
              // menu is where it is archived (10/12).
              closeTab: isProjectOpen && onCloseTab ? () => onCloseTab(projectPaneId) : undefined,
              forgetClosed: item.closed && onForgetClosedTab ? () => onForgetClosedTab(projectPaneId, item.name) : undefined,
            });
          }}
        >
          <ProjectRowPendingOverlay projectPath={pp} paneId={projectPaneId} />
          {/* Chevron is its own control — toggles the accordion ONLY (expand /
              collapse), never moves focus. Separating it from the name button
              means clicking the row to focus a project can't accidentally
              collapse it. */}
          {/* Name button:
              - not selected → FOCUS the project + EXPAND it (show children).
              - already selected → a repeat click TOGGLES the accordion, so
                clicking the current project again closes it (and re-opens it).
              The chevron always toggles regardless of selection.

              SOTTO I 768px IL PRIMO TOCCO NON PORTA VIA. Lì aprire un progetto
              CHIUDE la sidebar (`handleProjectClick`: `setOpenPanels([paneId])`
              + `setSidebarCollapsed(true)`), quindi il gesto per «vedere cosa
              c'è dentro» e quello per «portami dentro» erano lo stesso tocco, e
              vinceva sempre il secondo: la lista spariva prima che si potesse
              leggerla. Attilio, 07/08: «con il primo click aprire l'accordion e
              con il secondo eventualmente aprire il progetto». Il chevron resta
              la scorciatoia per chi vuole solo aprire e chiudere. */}
          <button
            onClick={() => {
              if (isMobile) {
                // Primo tocco su un progetto chiuso: si apre e basta.
                if (!isExpanded) { toggleProject(item); return; }
                // Secondo tocco: si entra. «Se c'è almeno una tab, seleziono la
                // prima» — `onTopicClick` su una chat di progetto apre la pane
                // del progetto E ci atterra sopra (`setPendingProjectFocus`),
                // che è esattamente la richiesta; senza chat si apre il
                // progetto e basta, che è tutto ciò che c'è da aprire.
                if (reopenClosed(item)) return;
                const firstChat = allChats[0];
                if (firstChat) onTopicClick(firstChat.id);
                else onProjectClick?.(pp);
                return;
              }
              if (isProjectFocused) {
                // Already the focused project — repeat click collapses/expands.
                toggleProject(item);
              } else {
                if (!reopenClosed(item) && onProjectClick) onProjectClick(pp);
                if (!isExpanded) toggleProject(item);
              }
            }}
            // Hugs its title (no `flex-1`), so the accordion arrow follows the
            // name instead of landing under the row actions that pass over the
            // trailing rail on hover. The filler after the arrow keeps the rest
            // of the row clickable as the name.
            // With a pointer the hover rail («+» and the circle, two action
            // boxes of up to 36) floats over the row's right end: a long name
            // stops short of it, so the arrow after the title stays clickable.
            // The button starts at the row's own edge (`-ml-2 pl-2`, the row's
            // `ROW_PX`): the 8px left of the name used to answer no click. The
            // name does not move, and the width cap gives the same 8px back.
            className={`flex items-center ${ROW_GAP} h-full min-w-0 -ml-2 pl-2 ${questionsChip ? (isExpanded ? '[@media(hover:hover)]:max-w-[calc(100%-7.5rem)]' : '[@media(hover:hover)]:max-w-[calc(100%-5.5rem)]') : '[@media(hover:hover)]:max-w-[calc(100%-4.75rem)]'} text-left ${TAB_LABEL} transition-colors ${
              // Il colore di base lo porta `TAB_LABEL` (pieno). Resta una sola
              // deroga: il testo su un fill di attenzione.
              //
              // «Archiviato» NON è più un tono del nome: è `ARCHIVED_ROW` sulla
              // riga intera, lo stesso segnale della riga chat. Erano due
              // vocabolari per lo stesso stato — là opacità sulla card, qui un
              // grigio sul solo nome — e il secondo si vedeva anche meno,
              // perché un nome più tenue in una colonna di nomi più tenui non
              // dice niente.
              projOnFill ? `${ON_FILL_TEXT} font-semibold` : ''
            }`}
            title={pp}
            aria-label={tr('sidebar.projectNamed', { name: item.name })}
            data-testid={`project-toggle-${item.name}`}
          >
            {/* The real icon when the folder ships one (favicon, web manifest,
                <link rel=icon>, resolved by /api/projects/icon). A project
                without one gets NOTHING: the "no monograms" decision (the
                owner, 16/07, reconfirmed after the generated-tile experiment)
                says only a REAL icon earns the space - no letters, no tiles, no
                generic glyphs. It is also written at the top of
                {@link ProjectFavicon}.

                THERE WAS A DOT HERE, and it was a leftover. The placeholder (a
                hollow 6px dot) was born on 17/08, when the favicon had a box OF
                ITS OWN: back then it was the only thing reserving the width,
                and without it the name of an icon-less project started 22px
                left of the name of a project with an icon. On 27/08
                (d919c1823) the favicon moved into the shared slot below -
                `w-4.5`, ALWAYS drawn, full or empty - and from that moment
                it is THE BOX that holds the column. The dot was carried over
                unchanged and buys nothing any more: removing it moves no name
                by a pixel, it just leaves the slot empty. Reported on 02/09:
                "I see a random dot for the projects without a favicon". It was
                not random, it was ten days late. */}
            {/* IN THE SHARED SLOT, like every other leading glyph of the
                sidebar, AND ONLY WHEN THERE IS AN ICON (card 058ea722, 03/09:
                "the text and the accordion have a lot of useless space in
                between; it should be the minimum, and move only when there is
                the icon"). The empty box that kept an icon-less project in the
                same name column as one with an icon was that space. See
                `ProjectGlyphSlot` and `rowLeadGlyph.ts`. */}
            <ProjectGlyphSlot path={pp} />
            <ProjectRowName projectPath={pp} name={item.name} lastActivity={item.lastActivity} />
          </button>
          {/* A folder's project with nothing open has nothing to unfold. */}
          {!(item.inFolder && children.length === 0) && (
            <button
              onClick={(e) => { e.stopPropagation(); toggleProject(item); }}
              // To the right of the title, as in the project sidebar's panels.
              // Under a finger the box is 44 wide (the glyph stays 14) and laid over the gaps at its
              // sides: the empty width is the name's.
              // With a mouse the box is 24 (WCAG target size) yet the flow keeps
              // only 2: -ml-2 eats the gap before it, so it starts where the title
              // ends and steals none of it, and -mr-3.5 gives the rest back.
              className={`${ROW_CHEVRON_SLOT_BARE} w-6 -ml-2 -mr-3.5 pointer-coarse:w-11 pointer-coarse:-mr-2 tap-expand-y h-full text-app-text-secondary hover:text-app-text transition-colors`}
              data-testid={`project-chevron-${item.name}`}
              aria-label={tr(isExpanded ? 'sidebar.foldNamed' : 'sidebar.unfoldNamed', { name: item.name })}
              aria-expanded={isExpanded}
            >
              <FoldChevron open={isExpanded} />
            </button>
          )}
          {questionsChip && (
            <span className={`pointer-fine:ml-1.5 flex flex-shrink-0 ${boardChipShown ? 'pointer-fine:@min-[300px]/row:-mr-1.5' : ''}`}>
              {questionsChip}
            </span>
          )}
          {/* Narrow, the board's numbers give their place to the questions: the name could not be read beside both. */}
          {boardChipShown && (
            <span className={questionsChip ? WIDE_ROW_ONLY : 'contents'}>
              <ProjectBoardChip projectPath={pp} name={item.name} onOpen={() => onAddProjectPane(pp, 'kanban')} expanded={isExpanded} onPressRow={pressName} onFill={projOnFill} />
            </span>
          )}
          {(!boardChipShown || questionsChip) && (
            <span className={boardChipShown ? NARROW_ROW_ONLY : 'contents'}>
              <span aria-hidden className="flex-1 self-stretch min-w-0" onClick={pressName} />
            </span>
          )}
          {/* Window-position mini-map: where THIS project's window sits in the
              tiled top-level split (PanelGrid publishes it keyed by project
              path). Only present when more than one window is open — a single
              window has nothing to orient against. Lives on the sidebar row
              only (user preference), never on the top tab bar.
              Fuori dal binario quieto: è un segnale di POSIZIONE, non di stato,
              e sta a sinistra di quanto il comando può coprire. */}
          <ProjectRowSplitMap projectPath={pp} onFill={projOnFill} />
          {/* THE AGGREGATE CUE ONLY WHILE THE FOLDER IS SHUT.
              A project glyph says "something in here is working", and it is the
              only way to know while the accordion is closed. Open it and every
              child that is working draws its OWN loader and its own clock one
              row below: the parent's roll-up then says the same thing a second
              time, one indent up, and the two are impossible to tell apart at a
              glance — which is the confusion this card is about. The same gate
              is on the project TAB (PaneTabBar), where "shut" means the project
              window is not the selected pane, so its inner tabs are not on
              screen either. The loader sits OUTSIDE the quiet rail, as on every
              row. */}
          {/* The spinner, then how long the oldest turn in there has been going,
              in the colour and the motion of the loader: this is the time that
              RUNS, and it must not be read as the grey "agg. X fa" in the
              trailing rail, which is a receipt. */}
          <ShutCues shut={!isExpanded}>
            <ProjectStreamingSpinner projectPath={pp} onFill={projOnFill} />
            <ProjectElapsed projectPath={pp} onFill={projOnFill} />
          </ShutCues>
          {/* What gives its place to the name: the quota with the hub's signals first, then the time
              (`.project-yield` and `RowTail`, index.css). What waits for the person never yields. */}
          <div className="project-yield text-mini" data-yields="first" data-counted={ringing.count > 0 ? '' : undefined} style={yieldRoom} onClick={pressName}>
            <span className="project-yield-quota flex flex-shrink-0 items-center gap-2">
              <ProjectQuotaMeter projectPath={pp} onFill={projOnFill} />
              {hubPresent && <Suspense fallback={null}><ProjectHubMark projectPath={pp} onFill={projOnFill} /></Suspense>}
            </span>
          </div>
          {hubPresent && <Suspense fallback={null}><ProjectHubHint projectPath={pp} expanded={isExpanded} /></Suspense>}
          <div className={`${ROW_TRAIL} flex items-center ${ROW_GAP} flex-shrink-0 empty:hidden`}>
            {item.pinned && (
              <span
                className={`flex-shrink-0 flex items-center ${projOnFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary'}`}
                title={tr('sidebar.pinned')}
                aria-label={tr('sidebar.pinned')}
              >
                <Pin size={12} />
              </span>
            )}
            <ElsewhereGlyph paneId={projectPaneId} />
          </div>
          {/* The project's number is a SUM over its children, and the child that makes it may have no row in sight:
              its tooltip says whose it is, in the words of the project tab's. */}
          <RowTail
            yields
            counted={ringing.count}
            count={ringing.count > 0 && (
              <NotificationBadge count={ringing.count} variant={projOnFill ? 'onFill' : 'default'} title={describeChildAttention(ringing.children)} />
            )}
            style={yieldRoom}
            onClick={pressName}
          >
            <RelativeTime
              at={item.lastActivity}
              suffix={tr('activity.updatedAgo', { label: '{label}' })}
              className={`project-yield-time tabular-nums ${projOnFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary'}`}
            />
          </RowTail>
          <ProjectRowActions
            pp={pp}
            allArchived={allArchived}
            isExpanded={isExpanded}
            isTouch={isTouch}
            onCloseTab={isProjectOpen && onCloseTab ? () => onCloseTab(projectPaneId) : undefined}
            onForgetClosed={item.closed && onForgetClosedTab ? () => onForgetClosedTab(projectPaneId, item.name) : undefined}
            paneId={projectPaneId}
            onArchiveProject={onArchiveProject}
            onNewTopicInProject={onNewTopicInProject}
            onAddProjectPane={onAddProjectPane}
          />
        </LongPressRow>

        {/* Folded, the chat in front stays in sight under the header. It unrolls
            as the rows roll up, so what is below makes one trip. Inside a folder
            the folder's own rows already style what is here. */}
        <DisclosureBody open={!isExpanded && !!activeChild} className={item.inFolder ? 'flex flex-col' : 'project-front flex flex-col'} followContent={false}>
          {() => activeChild && renderItem(activeChild, 1)}
        </DisclosureBody>

        {/* The rows unroll under the header and roll back into it. A flex column:
            in a block the margins of two siblings collapse. Their own changes
            are animated by the column (`useSidebarRowFlip`), hence `followContent`. */}
        <DisclosureBody open={rowsOpen} className={item.inFolder ? 'flex flex-col' : 'project-rows flex flex-col'} followContent={false}>
          {/* The card says these rows belong to the project: the first level starts on the project name's
              column (`rowIndent`, index.css), and only deeper levels step in. */}
          {() => renderProjectChildren(children, pp, item.inFolder ? 2 : 1)}
        </DisclosureBody>
      </ProjectShell>
    );
  };

  // ── Collapsible section for grouped view (mirrors old sidebar design) ────

  const toggleSection = useCallback((section: string) => {
    setCollapsedSections(prev => {
      const next = new Set(prev);
      if (next.has(section)) next.delete(section);
      else next.add(section);
      return next;
    });
  }, []);

  // Generic collapsible section — shared by the per-type groups AND the
  // Fissati pseudo-section. 'pinned' is a SECTION KEY only, never a
  // SidebarItemType (pinning is orthogonal to type; groupSidebarItems and
  // filterSidebarItems must never see it).
  const renderSection = (sectionKey: string, Icon: LucideIcon, label: string, items: SidebarItem[]) => {
    const isCollapsed = collapsedSections.has(sectionKey);
    const totalUnread = items.reduce((sum, item) => sum + numberBeyondQuestions(item, questions).count, 0);
    const page = archivePage(sectionKey, items);

    // Niente `border-t`: la card grammar dichiara di TOGLIERE le linee
    // divisorie, e questa era l'ultima rimasta — a separare proprio la cosa
    // (la sezione) che già si distingue per la sua intestazione.
    return (
      <div key={sectionKey} className="flex-shrink-0">
        {/* L'intestazione è una CARD come ogni altra riga: rientrata di 6px
            (ROW_INSET, via `mx-1.5`), angoli tondi, hover rientrato con lei.
            Prima l'hover era full-bleed da bordo a bordo mentre ogni riga sotto
            ce l'ha rientrato, e il testo partiva da `paddingLeft: 12` inline —
            due px più a sinistra dei 6+8 delle righe con card, cioè un
            disallineamento troppo piccolo per vedersi e abbastanza grande per
            far sembrare storta la colonna. */}
        {/* `ROW_H`, a row's height since 25/11 ("everything consistent"),
            and a row's ground: none at rest, the rows' hover under the pointer.
            A PAINTED header among transparent rows would read as a SELECTED
            row. */}
        <div data-sidebar-flip className={`group flex items-center ${ROW_H} ${ROW_PX} ${sidebarRowCard({})}`}>
          <button
            onClick={() => toggleSection(sectionKey)}
            aria-expanded={!isCollapsed}
            aria-label={tr('names.section', { label })}
            className={`flex items-center ${ROW_GAP} flex-1 min-w-0 h-full text-left`}
          >
            <Icon size={14} className="text-app-text-secondary flex-shrink-0" />
            <span className={TAB_LABEL}>{label}</span>
            {items.length > 0 && (
              <span className="text-mini text-app-text-tertiary">{items.length}</span>
            )}
            <ChevronRight
              size={12}
              aria-hidden="true"
              className={`transition-transform duration-fast text-app-text-tertiary ${!isCollapsed ? 'rotate-90' : ''}`}
            />
          </button>
          {/* Nessun `pr-1`: il padding di destra ora è quello della card
              (ROW_PX), lo stesso che allinea in colonna badge e spinner di
              tutte le righe sotto. */}
          <div className="flex items-center gap-1">
            {chipFor(sectionKeyOf(sectionKey))}
            <NotificationBadge count={totalUnread} />
          </div>
        </div>
        {/* Section content — le righe di PRIMO livello della sezione, quindi
            separate fra loro sotto i 768px come quelle di ogni altra vista. */}
        {!isCollapsed && (
          <SidebarRowList>
            {page.items.map(item => renderItem(item))}
            {showMoreArchived(sectionKey, page.remaining)}
          </SidebarRowList>
        )}
      </div>
    );
  };

  // ── Il blocco dei Fissati, in UN posto solo ──────────────────────────────
  //
  // Prima i quattro modi di vista ripetevano ognuno intestazione +
  // `pinnedBlock.map(renderItem)`, con l'etichetta scritta due volte via i18n e
  // due volte a mano dentro `renderSection`. Ora è una griglia di tessere senza
  // etichetta, la stessa ovunque: cambiare vista non cambia più cosa sono i
  // fissati, cambia solo cosa c'è sotto.

  /** Ciò che solo qui si può sapere: la selezione, e il tier rolled-up di un
   *  progetto (chat e terminali se lo risolvono da soli nella tessera). */
  const pinnedMetaFor = (item: SidebarItem): PinnedTileMeta => {
    if (item.type === 'project' && item.projectPath) {
      const pp = item.projectPath;
      const focused = focusedTopicId === createPaneId('project', pp);
      const tier = projectAttention(attention, pp, topics, terminalSessions).tier;
      return { focused, attention: attentionFillFor(tier, focused) };
    }
    return { focused: focusedTopicId === item.id, attention: null };
  };

  /** Cliccare un fissato ha sempre voluto dire «portami lì»: la fascia è un di
   *  più, non un sostituto. Quindi il click porta là sopra comunque, e per un
   *  progetto apre anche le sue tab qui sotto. */
  const activatePinned = (item: SidebarItem) => {
    // Every tile takes its row's detour to the group its tab lives in, whatever
    // its kind: a project or browser tile left out opened its pane inside a
    // group the window was not showing. The board alone knows its own way to
    // its window (`onOpenBoard`), and a second detour there would be a double.
    const folderId = folderIdOfPin(item.id);
    if (folderId !== null) { void revealSidebarFolder(folderId); return; }
    if (!(item.type === 'utility' && item.id === BOARD_ID && onOpenBoard)) goToHomeSpaceOf(item);
    switch (item.type) {
      case 'project':
        if (item.projectPath) onProjectClick?.(item.projectPath);
        break;
      case 'chat':
        onTopicClick(item.id);
        break;
      case 'channel':
        if (item.channel) openChannel(item.channel.chat);
        break;
      case 'terminal': {
        const sid = getTerminalSessionFromPaneId(item.id);
        if (sid) onTerminalClick?.(sid, item.name);
        break;
      }
      case 'browser':
        if (item.browser) onOpenBrowser?.(item.browser.id);
        break;
      case 'utility':
        // La board porta prima la finestra dov'è la sua tab (è `onOpenBoard` a
        // saperlo); le altre utility passano dal bus che usano i menu «+».
        if (item.id === BOARD_ID && onOpenBoard) onOpenBoard();
        else window.dispatchEvent(new CustomEvent('topics:open-utility', { detail: { type: item.id.slice(2, -2) } }));
        break;
    }
  };

  /**
   * La lista, con dentro l'anteprima di ciò che sta per essere sfissato.
   *
   * La posizione NON è dove hai lasciato il cursore: la lista è ordinata (prima
   * chi ti aspetta, poi per attività), quindi il posto è già deciso e mostrarlo
   * sotto il dito sarebbe una bugia. Lo si calcola con la stessa lista che ci
   * sarà dopo — `filteredItems` senza i fissati, ma con QUESTO dentro — e la
   * riga compare esattamente lì.
   */
  // ── Hand order: a drag inside a list places the row (useHandOrder) ──────
  // Each row is wrapped in a `display: contents` box that names it, so the
  // layout does not change and the drop can ask where the rows are.
  const orderRow = (item: SidebarItem) => (
    <div key={item.id} data-order-id={item.id} style={{ display: 'contents' }}>{renderItem(item)}</div>
  );

  const withUnpinPreview = (list: SidebarItem[]): React.ReactNode[] => {
    const out = list.map(orderRow);
    if (!unpinPreview) return out;
    const tessera = pinnedBlock.find(i => i.id === unpinPreview);
    // A folder is already drawn where it is: unpinned, no row joins the list.
    if (!tessera || folderIdOfPin(tessera.id) !== null) return out;
    // Se il pin è l'unica ancora, la riga di dopo NON esiste, e disegnarla
    // sarebbe la promessa che ha fatto sparire «edm contratto»: si vede la
    // riga posarsi al suo posto, si lascia, e al suo posto non c'è niente.
    // Qui l'anteprima dice l'altra cosa vera — che quella roba esce dai
    // Fissati e in lista non ci sarà — e la mette in cima, dove si legge come
    // un avviso e non come un punto d'inserimento.
    if (tessera.pinOnly) {
      out.unshift(
        <div
          key="unpin-preview"
          data-testid="unpin-preview"
          data-vanish="true"
          className="mx-1.5 mb-1 px-2.5 rounded-lg pointer-events-none flex items-center gap-1.5 text-mini font-medium
                     bg-amber-500/12 text-amber-700 dark:text-amber-300 ring-1 ring-inset ring-amber-500/30"
          style={{ height: ROW_PX }}
        >
          <PinOff size={12} className="flex-shrink-0 opacity-80" />
          <span className="truncate">{tr('sidebar.unpinVanishes', { nome: tessera.name })}</span>
        </div>,
      );
      return out;
    }
    const dopo = filteredItems.filter(i => !i.pinned || i.id === unpinPreview);
    const at = dopo.findIndex(i => i.id === unpinPreview);
    out.splice(Math.max(0, Math.min(at === -1 ? out.length : at, out.length)), 0, (
      <div key="unpin-preview" data-testid="unpin-preview" className="opacity-60 pointer-events-none">
        {renderItem(tessera)}
      </div>
    ));
    return out;
  };

  const renderFolders = () => (
    <SidebarFolders
      nodes={folderRows.roots}
      countsOf={folderRows.countsOf}
      searching={!!searchQuery.trim()}
      pinned={pinnedIds}
      onTogglePin={onTogglePin}
      renderRow={(item) => (item.type === 'project' ? renderProjectItem(item) : renderItem(item, 1))}
    />
  );

  const renderPinnedTiles = () => (
    <PinnedTiles
      expanded={openTiles}
      setExpanded={setOpenTiles}
      items={pinnedBlock}
      layout={pinnedLayout}
      onLayoutChange={next => onPinnedLayoutChange?.(next)}
      metaFor={pinnedMetaFor}
      onToggleItem={activatePinned}
      // Fissare una cosa lasciata cadere qui dentro. `isPinned` fa da guardia:
      // `togglePin` è un interruttore, e su una cosa già fissata questo drop la
      // TOGLIEREBBE dai fissati — il contrario di quello che il gesto dice.
      // Con una cella sotto il cursore serve l'operazione ATOMICA: fissare e
      // piazzare in due passi si annullano a vicenda (vedi `pinAt`).
      onPinItem={(key, at, griglia) => {
        if (pinnedIds.has(key)) return;
        if (at) onPinAt?.(key, at, griglia);
        else onTogglePin?.(key);
      }}
      // IL GESTO INVERSO, COL DITO. Gli stessi due stati del mouse — l'anteprima
      // in lista mentre trascini, lo sfissaggio al rilascio — accesi dal punto
      // invece che dagli eventi di trascinamento. Da qui in poi non c'è un
      // secondo percorso: è `sfissaConRete`, la stessa di tutte le altre porte.
      onTouchDragPoint={(key, p) => {
        if (!p) { setUnpinPreview(null); return; }
        setUnpinPreview(sfissaDalDito(p.x, p.y) ? key : null);
      }}
      externalTouch={versoIFissati}
      onTouchDropOutside={(key, x, y) => {
        setUnpinPreview(null);
        const sfissa = onUnpinToList ?? onTogglePin;
        if (!sfissa || !sfissaDalDito(x, y) || !pinnedIds.has(key)) return;
        sfissaConRete(key, sfissa);
      }}
      // Il «+» della tessera: lo STESSO tasto della riga del progetto,
      // con gli stessi callback. Solo per i progetti — sono l'unica cosa
      // fissabile che contiene tab: un «+» su una chat fissata non avrebbe
      // niente da creare dentro. Su touch niente, come per la riga: lì il menu
      // arriva dalla pressione lunga.
      renderActions={(item, _apertaTessera) => {
        if (item.type !== 'project' || !item.projectPath) return null;
        if (isTouch || (!onNewTopicInProject && !onAddProjectPane)) return null;
        /**
         * QUI IL «+» RESTA anche a tessera chiusa, ed è una deroga MOTIVATA
         * alla regola «solo quando aperto» che vale per la riga.
         *
         * Per una tessera «aperta» non vuol dire «espansa»: vuol dire
         * `expanded ∧ apribili`, e `apribili` sono i progetti che hanno GIÀ
         * delle tab aperte (`renderExpanded !== null`). Un progetto fissato con
         * tutte le tab chiuse non è apribile per definizione — e quello è
         * esattamente il caso in cui questo «+» è l'UNICA strada per creare la
         * prima tab, perché a tab chiuse la riga nell'albero può non esserci
         * (è la ragione per cui TILE-17 esiste). Gatarlo qui non lo
         * nasconderebbe: lo spegnerebbe per sempre proprio dove serve.
         *
         * Il riposo resta comunque pulito: il «+» è rivelato dal passaggio del
         * mouse, non sempre acceso.
         */
        const pp = item.projectPath;
        return (
          <NewTabButton onNewTab={() => { onAddProjectPane?.(pp, 'browser'); }} triggerTitle={tr('sidebar.newInProject')} />
        );
      }}
      // Serve a disegnare l'anteprima con la cosa VERA, e quindi deve cercare
      // fra TUTTE le righe, non fra i fissati: quella in volo, per definizione,
      // fissata non è ancora. Anche fra i figli di un progetto e fra i suoi
      // sotto-agenti, che sono righe come le altre ma non stanno al livello
      // superiore. E la board, che una riga nell'albero non ce l'ha.
      resolveItem={key => {
        if (key === BOARD_ID) return boardSidebarItem(boardTaskCount);
        const folder = folderTree.folders.find((f) => folderPinKey(f.id) === key);
        if (folder) return folderItem(folder);
        const stack = [...filteredItems];
        while (stack.length > 0) {
          const item = stack.pop()!;
          if (item.id === key) return item;
          if (item.children) stack.push(...item.children);
          if (item.subAgents) stack.push(...item.subAgents);
        }
        return null;
      }}
      // Il menu contestuale della tessera è quello della RIGA, per ogni tipo.
      // Dimenticarne uno vuol dire che quella cosa, una volta fissata, non si
      // può più togliere dai Fissati: la riga con «Rimuovi dai Fissati» non
      // esiste più, e la tessera sarebbe l'unico posto da cui farlo.
      onContextMenu={(item, e) => {
        if (item.type === 'project' && item.projectPath) {
          e.preventDefault();
          const pp = item.projectPath;
          const unseenSubjects = unseenChatSubjects((item.children ?? []).filter(c => c.type === 'chat').map(c => c.id));
          const muted = (loadSettings().mutedProjects ?? []).includes(pp);
          setProjectContextMenu({
            x: e.clientX, y: e.clientY, projectPath: pp, projectName: item.name,
            allArchived: item.archived, unseenSubjects, pinned: true, muted,
          });
          return;
        }
        if (item.type === 'chat' && item.topic) {
          onTopicContextMenu(e, item.topic);
          return;
        }
        if (item.type === 'terminal' || item.type === 'browser' || item.type === 'utility') {
          // Terminali, browser e utility non hanno un menu di riga proprio: il
          // loro «Rimuovi dai Fissati» sta qui, ed è l'unica voce che serve
          // perché una tessera fissata torni una riga come le altre. Senza
          // questo, fissare la board sarebbe a senso unico.
          e.preventDefault();
          // A pinned calendar page also carries the calendar feed's form.
          const calendarTile = item.type === 'browser' && isCalendarPageUrl(item.browser?.url)
            ? e.currentTarget as HTMLElement
            : undefined;
          setPinOnlyMenu({ x: e.clientX, y: e.clientY, id: item.id, name: item.name, calendarTile });
        }
      }}
      // La fascia porta le TAB del progetto — chat, terminali, browser — con lo
      // stesso `renderItem` delle righe dell'albero: nessun renderer nuovo,
      // quindi nessun modo di divergere da come quelle righe si comportano.
      // The small hover/focus preview of a pinned calendar tile (card
      // 25775e23): a screenshot of the browser pane ALREADY open for that
      // pin, never the ICS feed -- that is the tile menu's form. Any other
      // pinned page has nothing to preview here.
      renderHoverPreview={item => {
        if (item.type !== 'browser' || !isCalendarPageUrl(item.browser?.url) || !item.browser) return null;
        return <CalendarTilePreview browserId={item.browser.id} active={openBrowserContextIds.has(item.browser.id)} />;
      }}
      renderExpanded={item => {
        // La board non ha «tab figlie», e i suoi task NON si aprono qui sotto:
        // il riassunto per stato sta sulla riga, dove si legge senza gesti, e
        // la lista dei titoli sta nella board. Due liste degli stessi task in
        // due superfici possono dire cose diverse; una sola non può.
        // `null` ⇒ la tessera non si espande e il click porta alla board.
        if (item.id === BOARD_ID) return null;
        // A pinned calendar no longer opens a click-expand band here (card
        // 25775e23): it gets a hover/focus preview instead, wired below via
        // `renderHoverPreview`. `browser` items never have a band.
        if (item.type !== 'project') return null;
        const children = item.children ?? [];
        // Zero tab aperte ⇒ NIENTE fascia, e quindi niente chevron sulla
        // tessera: una riga che dice «non c'è niente» è una riga in più per
        // dire un vuoto che si vedeva già dal fatto che non si apre nulla.
        //
        // Il prezzo è dichiarato: il segno «si apre» compare e sparisce col
        // primo e l'ultimo tab di quel progetto. È il compromesso scelto
        // (Attilio, 06/08) fra un'affordance sempre presente e una fascia che a
        // volte si apre sul vuoto.
        if (children.length === 0) return null;
        // Depth 1, non 0: dentro la fascia il progetto È il contenitore, e le
        // sue tab stanno un livello dentro — lo stesso passo che hanno
        // nell'albero e sotto un terminale orchestratore.
        // A flex column like the accordion in the tree: in a plain block the
        // `my-[3px]` of two neighbouring rows collapse to 3px instead of 6, so
        // a project's tabs sat closer here than in the tree (25/11).
        return <div className="flex flex-col">{renderProjectChildren(children, item.projectPath ?? '', 1)}</div>;
      }}
    />
  );

  // ── Render ───────────────────────────────────────────────────────────────

  // La riga della board, disegnata una volta e piazzata dove appartiene: dentro
  // la card del suo gruppo se la sua tab è aperta, in cima se non lo è.
  // Fissata, la board NON ha una riga: vive come tessera nella griglia (vedi
  // `pinnedBlock`). La stessa cosa in due posti non è una scorciatoia, è un
  // doppione — la regola che vale già per le righe dentro le card dei gruppi.
  const boardRow = onOpenBoard && !pinnedIds.has(BOARD_ID) && showBoardRow ? (
          // A door row like Automations and Agents (DoorRow): the selected card
          // only when the board is in front, the circle that closes its tab,
          // and the menu of a tab with «Fissa» added. It is still dragged like
          // every other row, carrying its pane's PANEL_ID: that is how it is
          // pinned (dropped on the Pinned) and moved into a group.
          <BoardDoorRow
            key="board-row"
            tile
            ariaLabel={BOARD_LABEL}
            title={BOARD_LABEL}
            paneId={BOARD_ID}
            name={BOARD_LABEL}
            testId="sidebar-board-generale"
            focused={focusedTopicId === BOARD_ID}
            open={boardOpen}
            onOpen={onOpenBoard}
            onClose={onCloseTab ? () => onCloseTab(BOARD_ID) : undefined}
            menuExtra={onTogglePin ? [{ id: 'pin', label: tr('tab.menu.pin'), icon: Pin, run: () => onTogglePin(BOARD_ID), testId: 'pin-toggle-item' }] : []}
            rowProps={{
              draggable: !isTouch,
              onDragStart: (e: React.DragEvent<HTMLDivElement>) => {
                e.dataTransfer.setData(DND_TYPES.PANEL_ID, BOARD_ID);
                rememberDraggedPane(BOARD_ID);
                e.dataTransfer.effectAllowed = 'copyMove';
                // Without `setDragImage` macOS falls back on the generic
                // document icon: dragging the board showed a file.
                startDragPreview(e, { title: BOARD_LABEL });
              },
            }}
          >
            {/* A tile of the nav row (NAV_TILE): glyph over name. The per-status
                summary and the project chips left with the row: each project's
                own board chip now says whose tasks they are. */}
            {/* The same two layers as Automazioni and Agenti (card 76c69af7): the glyph with its figures
                beside it, then the name. */}
            <TileGlyph glyph={<BoardGlyph size={ROW_GLYPH} className="text-app-text-secondary" />}>
              <BoardTileWork className={NAV_TILE_SIDE} />
              <BoardTileBadge className={NAV_TILE_BADGE} />
            </TileGlyph>
            <span className={NAV_TILE_LABEL} data-row-name="board">{BOARD_LABEL}</span>
            {/* Its cell in the split, like every row that stands for a pane:
                top left, the closing circle owns the top right. */}
            <span className="nav-tile-split absolute left-1 top-1 flex"><RowSplitMap paneId={BOARD_ID} /></span>
          </BoardDoorRow>
  ) : null;

  return (
    <QuestionPlacesContext.Provider value={questionPlaces}>
    <div role="tree" aria-label={tr('sidebar.tree')} className="flex flex-col h-full min-h-0">
      {/* SOTTO NIENTE, SOPRA L'HEADER: il primo spazio non è come gli altri.
          `sidebar-column` (index.css) azzera il mezzo passo del primo elemento;
          qui si azzera l'altra metà, quella del contenitore. Sopra la lista non
          c'è un bordo, c'è l'header: alto 40 attorno a un contenuto da 28,
          quindi porta già SEI pixel suoi sotto il proprio inchiostro. La lista
          che ne aggiungeva altri sei è la «doppia spaziatura sotto la topbar»
          (Attilio, tre volte fra l'08 e il 09/08). Il perché per esteso — e
          perché a cedere è la lista e non l'header — sta accanto alla regola in
          index.css.

          IN FONDO il mezzo passo resta: là sotto c'è davvero il bordo della
          colonna, e vale la regola normale — metà qui, metà dal margine
          dell'ultima card (`my-0.75` in `sidebarRowCard`), che fa COLUMN_GAP.

          Era `ROW_INSET − 1`, cioè 5, e il commento diceva «+ il my-px della
          card = 6». Quel conto è scaduto quando il margine delle card è passato
          da 1 a 3 (COLUMN_GAP/2, per dare a righe e tessere lo STESSO passo).

          Derivato, non scritto: se COLUMN_GAP cambia, questo lo segue, e a
          tenere in riga la metà scritta in classe Tailwind (`my-0.75`, che
          deve restare un letterale perché il JIT la trova nel sorgente) c'è
          `selectionStyles.test.ts`. */}
      {/* `flex flex-col` sul contenitore che scorre, per la stessa ragione dei
          figli dell'accordion: senza, i margini verticali dei figli DIRETTI
          collassano fra loro e il passo dichiarato (mezzo per lato, sei in
          totale) ne rende tre. La riga della board era la vittima visibile —
          figlia diretta di questo contenitore, quindi 3px dalla vicina mentre
          ogni riga dentro `SidebarRowList` (che è già flex) ne aveva 6. */}
      <div className="relative flex flex-col flex-1 min-h-0">
      <div
        ref={colonna}
        className="flex flex-col flex-1 min-h-0 overflow-y-auto sidebar-scroll sidebar-column"
        // `--sidebar-scroll-top` and not a zero: on a phone the top row of the
        // column has no ground and floats over this list (card 1e015ad6), so
        // the room it needs is the padding of the SCROLLER - inside the scroll,
        // which is what lets the tabs travel behind it and behind the
        // safe-area band. On a desktop the header floats the same way: its height,
        // and what its buttons leave of a step.
        // See `SIDEBAR_SCROLL_TOP_PROPERTY`.
        style={{ paddingTop: `var(${SIDEBAR_SCROLL_TOP_PROPERTY}, 0px)`, paddingBottom: COLUMN_GAP / 2 }}
        // IL GESTO INVERSO: una tessera lasciata sulla LISTA torna una riga.
        //
        // Sta qui, sul contenitore che scorre, e non su ogni vista: le viste
        // sono tre (lista, per stato, a gruppi) e tre bersagli scritti a mano
        // divergono al primo che se ne aggiunge una quarta. Chi cade DENTRO il
        // blocco dei fissati non conta — lì il drop è un riordino, e servirlo
        // due volte vorrebbe dire riordinare e sfissare nello stesso gesto.
        // A project row dragged in or out of a folder (capture: it wins over the rows' own targets).
        onDragStartCapture={personFolderDrag.onDragStartCapture}
        onDragOverCapture={e => { if (personFolderDrag.onDragOver(e)) folderDrag.onDragEndCapture(); else folderDrag.onDragOverCapture(e); }}
        onDropCapture={e => { if (!personFolderDrag.onDrop(e)) folderDrag.onDropCapture(e); }}
        onDragEndCapture={() => { personFolderDrag.onDragEnd(); folderDrag.onDragEndCapture(); }}
        onDragOver={e => {
          if (!(onUnpinToList ?? onTogglePin) || !e.dataTransfer.types.includes(DND_TYPES.PINNED_TILE)) return;
          // Sopra i fissati l'anteprima si SPEGNE, e lo decide questo stesso
          // evento: `dragover` è l'unico che arriva a ogni movimento e sa dove
          // sei davvero. Spegnerla su `dragleave` era la causa del tremolio —
          // vedi sotto.
          if ((e.target as Element | null)?.closest?.('[data-testid="sidebar-pinned-section"]')) {
            if (unpinPreview) setUnpinPreview(null);
            return;
          }
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const key = draggedPaneId();
          const riga = key ? pinKeyFromPaneId(key) : null;
          if (riga && riga !== unpinPreview) setUnpinPreview(riga);
        }}
        // NESSUN `onDragLeave` qui, ed è il punto.
        //
        // Il tremolio: inserire la riga d'anteprima allunga la lista, quindi
        // sotto il cursore finisce un altro elemento e parte un `dragleave`.
        // Con `relatedTarget` valido la guardia lo assorbiva, ma quel campo è
        // `null` ogni volta che si passa sopra a un elemento che il browser non
        // riporta — e allora l'anteprima spariva, la lista si accorciava, il
        // cursore tornava dov'era, `dragenter`, anteprima di nuovo: un ciclo a
        // ~60 colpi al secondo, che è esattamente lo «scatto».
        //
        // Lo spegnimento vive dove non può oscillare: `dragover` quando sei
        // sopra i fissati (qui sopra), `drop`, e il `dragend` globale — che il
        // browser emette SEMPRE, anche su Escape o su un drop fuori finestra.
        onDrop={e => {
          const wasPreviewing = unpinPreview;
          setUnpinPreview(null);
          if (!(onUnpinToList ?? onTogglePin) || !e.dataTransfer.types.includes(DND_TYPES.PINNED_TILE)) return;
          if ((e.target as Element | null)?.closest?.('[data-testid="sidebar-pinned-section"]')) return;
          e.preventDefault();
          const key = e.dataTransfer.getData(DND_TYPES.PINNED_TILE) || wasPreviewing;
          // `onUnpinToList`, non `onTogglePin`: quest'ultimo archivia una chat
          // con la tab chiusa, e qui vuol dire farla sparire dalla lista un
          // istante dopo averla trascinata dentro — e senza più modo di
          // riprenderla. Il ripiego resta per chi non passa la prop nuova.
          const sfissa = onUnpinToList ?? onTogglePin;
          if (!key || !sfissa || !pinnedIds.has(key)) return;
          // Quando in lista non resterà niente, il gesto non SPOSTA: toglie —
          // e la rete è la stessa di ogni altra porta dello sfissaggio.
          sfissaConRete(key, sfissa);
        }}
      >
        {/* Board generale — THE single sidebar row for the board, above the
            Fissati block. Shown when there is active (non-done) work across all
            projects OR while its tab is open, so an open board is never without
            a sidebar presence (the guarantee the generic utility row used to
            provide before it was suppressed as a duplicate — see
            buildSidebarItems §5b). Being the only row, it is tab-aware:
            aria-selected + a selected surface while open, exactly like the tab
            rows below. Position is fixed at the top either way, so opening the
            board never makes its row jump.

            Sta FERMA qui, sopra i fissati e sopra ogni gruppo, anche quando la
            sua tab vive dentro un gruppo: la board generale è di tutti i
            progetti, non di un gruppo, ed è il primo posto dove si guarda. Se
            la sua tab sta altrove, cliccarla porta prima la finestra là (vedi
            `onOpenBoard` in App). */}
        {/* Automations sit above the Board, with how many need fixing (HUBBR-14). */}
        {/* Automazioni, Agenti and Board on ONE row of equal tiles (NAV_ROW); an empty one is not drawn. */}
        <div className={NAV_ROW} data-testid="sidebar-nav-row">
          <AgentsRow open={agentsOpen} focused={AGENTS_TABS.includes(focusedTopicId ?? '')} onClose={onCloseTab ? () => { for (const id of AGENTS_TABS) if (openPanels.includes(id)) onCloseTab(id); } : undefined} />
          {boardRow}
        </div>
        <HeatRow />

        {spaceScoped ? (
          /* I GRUPPI, tutti insieme: ognuno è una card che tiene in mano le sue
             tab e si apre e si chiude per conto suo, come i progetti. Non si
             alternano — vedere cosa c'è nell'altro non costa lasciare questo.

             Dentro una card le righe stanno PIATTE, nell'ordine del builder
             (notifiche prima, poi attività): le viste per tipo e per stato
             restano al ramo senza gruppi. Sezionare due o tre righe per volta,
             card per card, moltiplicherebbe le intestazioni fino a coprire il
             contenuto — e il raggruppamento, qui, lo fa già il gruppo. */
          <>
            {/* I FISSATI stanno sopra ogni gruppo: è esattamente ciò che hai
                chiesto fissandoli — "questo lo voglio sempre a portata", quindi
                sopra anche al gruppo in cui vive. La riga sta qui e non anche
                dentro la sua card: la stessa riga due volte non è una
                scorciatoia, è un doppione. */}
            {pinnedBlock.length > 0 && (
              <>
                {renderPinnedTiles()}
                {/* Il filo rientra come TUTTO il resto della sidebar: 6px
                    (ROW_INSET), gli stessi delle card dei gruppi sotto e delle
                    tessere sopra. A 12px era l'unico elemento su una colonna
                    sua, e il blocco dei fissati sembrava debordare.
                    Anche il respiro è quel numero, sopra e sotto — ma diviso
                    diversamente sui due lati (`mt-1.5 mb-0.75`), perché sotto la
                    prima card porta gia' la sua meta': è
                    lo stesso passo che separa la riga della board dalle tessere
                    e le righe di tessere fra loro, così i quattro spazi che
                    l'occhio legge in fila sono davvero uno. */}
                <div data-testid="pinned-divider" className="h-px bg-app-border mx-1.5 mt-1.5 mb-0.75" />
              </>
            )}
            {/* NIENTE separatori fra le card dei gruppi: quelle un bordo ce
                l'hanno già tutt'attorno (`SpaceGroupCard`), e un filo in mezzo
                sarebbe una seconda linea sopra la prima. I blocchi qui sono già
                delimitati; a mancare è il confine fra le RIGHE dentro la card,
                ed è lì che il separatore va (vedi sotto). */}
            {renderFolders()}
            <div data-testid="sidebar-groups">
            {spaceCards.map(card => {
              const rows = bySpace.get(card.id) ?? [];
              return (
                <SpaceGroupCard
                  key={card.id}
                  card={card}
                  expanded={!collapsedGroups.has(card.id)}
                  onToggle={() => toggleGroup(card.id)}
                >
                  {rows.length > 0
                    ? (
                      <SidebarRowList className="relative" {...orderListProps(`space:${card.id}`, rows)}>
                        {pagedRows(`space:${card.id}`, rows, items => items.map(orderRow))}
                        {orderLine(`space:${card.id}`)}
                      </SidebarRowList>
                    )
                    // With the tabs on top the active group's rows are in the
                    // strip: «no tabs» would be false, so the card says nothing.
                    : !stripPaneIds && <div data-sidebar-flip className="px-3 py-1 text-mini text-app-text-muted">{tr('sidebar.noTabs')}</div>}
                </SpaceGroupCard>
              );
            })}
            </div>
          </>
        ) : viewMode === 'timeline' ? (
          // Timeline: the Fissati block first (user pin order), then the flat
          // list sorted by activity. Pinned rows keep badges/attention fills —
          // they just don't jump position with the notification-first sort.
          <>
            {pinnedBlock.length > 0 && (
              <>
                {renderPinnedTiles()}
                {/* Hairline divider between the pinned block and the timeline
                    (same grammar as POPOVER_DIVIDER). */}
                {unpinnedItems.length > 0 && <div data-testid="pinned-divider" className="h-px bg-app-border mx-1.5 mt-1.5 mb-0.75" />}
              </>
            )}
            {renderFolders()}
            <SidebarRowList data-testid="sidebar-timeline" className="relative" {...orderListProps('timeline', unpinnedItems)}>
              {pagedRows('timeline', unpinnedItems, withUnpinPreview)}
              {orderLine('timeline')}
            </SidebarRowList>
          </>
        ) : null}
        {/* Vista per STATO: le stesse sezioni collassabili, ma i bucket sono
            "di cosa devo occuparmi" invece del tipo di pane. L'ordine è la
            priorità di lettura: chi aspetta una tua risposta in cima, poi chi sta
            lavorando, poi il resto. Una sezione vuota non si disegna. */}
        {!spaceScoped && viewMode === 'state' && stateGroups && (
          <>
            {pinnedBlock.length > 0 && (
              <>
                {renderPinnedTiles()}
                {/* Stesso filo della vista a lista: i fissati si staccano da ciò
                    che c'è sotto allo stesso modo in ogni vista. */}
                {unpinnedItems.length > 0 && <div data-testid="pinned-divider" className="h-px bg-app-border mx-1.5 mt-1.5 mb-0.75" />}
              </>
            )}
            {/* «Il resto» ha senso solo come CONTRASTO: dice «tutto ciò che non
                aspetta te e non sta lavorando». Quando è l'unico bucket pieno
                non contrappone niente — è la lista, e intitolarla «Il resto»
                fa sembrare che ci sia dell'altro fuori. Succede di continuo:
                basta sciogliere i gruppi e ricadere in questa vista con nulla
                di attivo, e ti compare un'intestazione che sembra un gruppo.
                Zero chrome quando non c'è niente da distinguere, come per il
                gruppo unico. */}
            {renderFolders()}
            {(() => {
              const soloIlResto = STATE_SECTIONS.every(({ key }) => key === 'rest' || stateGroups[key].length === 0);
              if (soloIlResto) {
                return (
                  <SidebarRowList data-testid="sidebar-state-section-rest">
                    {pagedRows('state:rest', stateGroups.rest, withUnpinPreview)}
                  </SidebarRowList>
                );
              }
              return (
                <SidebarRowList>
                  {STATE_SECTIONS.map(({ key, icon, labelKey }) => {
                    const items = stateGroups[key];
                    if (items.length === 0) return null;
                    return (
                      <div key={key} data-testid={`sidebar-state-section-${key}`}>
                        {renderSection(`state:${key}`, icon, `${tr(labelKey)} (${items.length})`, items)}
                      </div>
                    );
                  })}
                </SidebarRowList>
              );
            })()}
          </>
        )}

        {/* Ciò che non sta in nessun gruppo: nessuna etichetta, perché non è
            una categoria — è semplicemente roba che non è la tab di nessuno
            (un non letto, un "attende te", un fissato a tab chiusa). Aprirne
            una la fa entrare nel gruppo attivo, e da lì in poi vive lì. */}
        {spaceScoped && looseRows.length > 0 && (
          <div data-testid="sidebar-loose" className="mt-1">
            {pagedRows('space:loose', looseRows, withUnpinPreview)}
          </div>
        )}
        {/* The closed tabs of no project: their own block, after the rest. */}
        {spaceScoped && looseClosedApp.length > 0 && (
          <div data-testid="sidebar-closed-app" className="mt-1.5">
            {pagedRows('space:closed-app', looseClosedApp, items => items.map(orderRow))}
          </div>
        )}

        {filteredItems.length === 0 && folderRows.roots.length === 0 && (
          <div className="px-4 py-8 text-center text-compact text-app-text-muted">
            {tr(searchQuery ? 'sidebar.noResults' : 'sidebar.empty')}
          </div>
        )}

        {/* The room for the phone's button row, as the LAST CHILD and not as
            padding-bottom: the end padding of a flex column is not counted in
            the scrollable overflow on WebKit (measured 01/10: the list ended
            under the buttons and could not be scrolled clear of them). On a
            desktop it is the height of the column's floating foot. */}
        <div aria-hidden="true" className="flex-none" style={{ height: `var(${SIDEBAR_SCROLL_BOTTOM_PROPERTY}, 0px)` }} />
      </div>
      <ScrollThumb />
      </div>

      {/* Righe e tessere senza un menu proprio (terminale, browser, board): una
          voce sola, quella che porta dentro o fuori dai Fissati. Il verso lo
          decide lo stato attuale — la stessa voce fissa una riga e sfissa una
          tessera, e leggere «Rimuovi» su una cosa non fissata sarebbe una
          bugia. */}
      {tabMenu && createPortal(
        <Menu
          items={tabMenu.entries.map((e) => e.item)}
          x={tabMenu.x}
          y={tabMenu.y}
          ariaLabel={tabMenu.name}
          onSelect={(id) => tabMenu.entries.find((e) => e.item.id === id)?.run()}
          onClose={() => setTabMenu(null)}
        />,
        document.body,
      )}
      {pinOnlyMenu && (
        <ContextMenuPortal
          open
          x={pinOnlyMenu.x}
          y={pinOnlyMenu.y}
          onClose={() => setPinOnlyMenu(null)}
        >
          {onTogglePin && (() => {
            const isPinned = pinnedIds.has(pinOnlyMenu.id);
            return (
              <button
                onClick={() => {
                  // Stessa rete del drop: fissare è sempre reversibile, ma
                  // SFISSARE una tessera il cui unico appiglio era il pin la
                  // cancella — e la voce di menu, da sola, non lo dice.
                  if (isPinned) sfissaConRete(pinOnlyMenu.id, onTogglePin);
                  else onTogglePin(pinOnlyMenu.id);
                  setPinOnlyMenu(null);
                }}
                className={POPOVER_ITEM}
                data-testid="pin-toggle-item"
              >
                {isPinned ? <PinOff size={14} /> : <Pin size={14} />}
                <span>{isPinned ? tr('tab.menu.unpin') : tr('tab.menu.pin')}</span>
              </button>
            );
          })()}
          {pinOnlyMenu.calendarTile !== undefined && (
            <Suspense fallback={null}>
              <CalendarMenuRow tile={pinOnlyMenu.calendarTile} onPicked={() => setPinOnlyMenu(null)} />
            </Suspense>
          )}
        </ContextMenuPortal>
      )}

      {/* Project context menu */}
      <FolderDialogHost />
      {projectContextMenu && (
        <ContextMenuPortal
          open
          // One width for the menu and the level it opens, which holds a form.
          width="list"
          x={projectContextMenu.x}
          y={projectContextMenu.y}
          onClose={() => setProjectContextMenu(null)}
        >
          <ProjectFolderMenu projectPath={projectContextMenu.projectPath} onDone={() => setProjectContextMenu(null)} />
          {projectContextMenu.unseenSubjects.length > 0 && (
            <button
              onClick={() => {
                sendAttentionSeen(projectContextMenu.unseenSubjects);
                setProjectContextMenu(null);
              }}
              className={POPOVER_ITEM}
            >
              <CheckCheck size={14} />
              <span>{tr('sidebar.markAllRead')}</span>
            </button>
          )}
          {/* CONDIVIDI IL PROGETTO: una riga sola, e i suoi task la ereditano
              in lettura. `boardIdForPath` E' la funzione del server, importata
              da `shared/board.ts`, quindi l'id qui e' per costruzione lo stesso
              su cui il server scrive la concessione. */}
          <button
            data-testid="project-share"
            onClick={() => {
              setProgettoDaCondividere({
                id: boardIdForPath(projectContextMenu.projectPath),
                nome: projectContextMenu.projectName,
              });
              setProjectContextMenu(null);
            }}
            className={POPOVER_ITEM}
          >
            <Share2 size={14} />
            <span>{tr('sidebar.shareProject')}</span>
          </button>
          {onTogglePin && (
            <button
              onClick={() => {
                // Pin key = the sidebar item id form (`project:<rawPath>`),
                // NOT the encodeURIComponent pane id.
                const key = `project:${projectContextMenu.projectPath}`;
                // Il caso di «edm contratto»: un progetto con tutte le chat
                // archiviate e nessuna tab non ha una riga in lista dove
                // tornare. Sfissarlo lo toglie di scena — con l'annulla.
                if (projectContextMenu.pinned) sfissaConRete(key, onTogglePin);
                else onTogglePin(key);
                setProjectContextMenu(null);
              }}
              className={POPOVER_ITEM}
            >
              {projectContextMenu.pinned ? <PinOff size={14} /> : <Pin size={14} />}
              <span>{projectContextMenu.pinned ? 'Rimuovi dai Fissati' : 'Fissa'}</span>
            </button>
          )}
          {/* Mute an entire project: toggles its path in AppSettings.mutedProjects
              (persisted server-side, cross-client). Suppresses completion banners
              for every topic in the project; the badge still counts them. */}
          <button
            onClick={() => {
              const pp = projectContextMenu.projectPath;
              const s = loadSettings();
              const cur = s.mutedProjects ?? [];
              const next = projectContextMenu.muted ? cur.filter(p => p !== pp) : [...cur, pp];
              saveSettings({ ...s, mutedProjects: next });
              setProjectContextMenu(null);
            }}
            className={POPOVER_ITEM}
          >
            {projectContextMenu.muted ? <BellRing size={14} /> : <BellOff size={14} />}
            <span>{projectContextMenu.muted ? 'Riattiva notifiche' : 'Muta notifiche'}</span>
          </button>
          {projectContextMenu.closeTab && (
            <RowMenuItem icon={X} label={tr('common.close')} onClick={() => { projectContextMenu.closeTab?.(); setProjectContextMenu(null); }} />
          )}
          {projectContextMenu.forgetClosed && (
            <RowMenuItem icon={Archive} label={tr('sidebar.archiveRow')} onClick={() => { projectContextMenu.forgetClosed?.(); setProjectContextMenu(null); }} />
          )}
          {onArchiveProject && (
            <button
              onClick={() => {
                onArchiveProject(projectContextMenu.projectPath, !projectContextMenu.allArchived);
                setProjectContextMenu(null);
              }}
              className={POPOVER_ITEM}
            >
              {projectContextMenu.allArchived ? <ArchiveRestore size={14} /> : <Archive size={14} />}
              <span>{projectContextMenu.allArchived ? tr('sidebar.restoreProject') : tr('sidebar.archiveProject')}</span>
            </button>
          )}
          {onArchiveProject && !projectContextMenu.allArchived && <FolderArchiveHint projectPath={projectContextMenu.projectPath} />}
          <MoveToFolderEntries key={`folders:${projectContextMenu.projectPath}`} entry={{ item: `project:${projectContextMenu.projectPath}` }} onDone={() => setProjectContextMenu(null)} />
          <MissingFolderHint key={`missing:${projectContextMenu.projectPath}`} projectPath={projectContextMenu.projectPath} />
          <ProjectUsageLevel key={projectContextMenu.projectPath} projectPath={projectContextMenu.projectPath} lastActivity={projectContextMenu.lastActivity} hub={hubSection} />
          {/* Last, always: what is read after the menu opens is added at the end. */}
          <ProjectFamilyMenu key={`family:${projectContextMenu.projectPath}`} projectPath={projectContextMenu.projectPath} onDone={() => setProjectContextMenu(null)} />
        </ContextMenuPortal>
      )}

      {/* IL PANNELLO DI CONDIVISIONE DI UN PROGETTO.
          Lo STESSO componente di un task e di una chat: «con chi e' condiviso»
          dev'essere una domanda sola con una risposta sola, e un secondo
          pannello scritto qui divergerebbe dal primo alla prima modifica.
          Nessun `deepLink`: un progetto non ha ancora un indirizzo suo da
          aprire, e un bottone «copia il link» che copia il nulla e' peggio di
          un bottone assente. */}
      {progettoDaCondividere && (
        <Dialog width="ask" title={progettoDaCondividere.nome} onClose={closeShareProject} testId="project-share-panel">
          <Suspense fallback={null}>
            <ShareControl resourceType="project" resourceId={progettoDaCondividere.id} />
          </Suspense>
        </Dialog>
      )}
    </div>
    </QuestionPlacesContext.Provider>
  );
}

// ── Terminal sidebar item ──────────────────────────────────────────────────────

interface TerminalSidebarItemProps {
  /** The worktree of the project the row lives in, when it does. */
  worktree?: WorktreeLabel | null;
  session: TerminalSessionInfo;
  /** Currently-viewed terminal → blue accent (mirrors chat rows). */
  isFocused: boolean;
  /** Open as a tab somewhere but not the focused one → subtle "open" styling. */
  isOpen: boolean;
  /** Unified attention count (finished claude-code turn) — rendered as the same
   *  NotificationBadge every other surface uses, instead of a one-off dot. */
  notificationCount?: number;
  isTouch: boolean;
  depth?: number;
  projectName?: string;
  /** Pinned ("Fissati") — renders the trailing Pin glyph and the row survives
   *  tab close (see buildSidebarItems pinnedIds escape for `terminal:<id>`). */
  pinned?: boolean;
  /** Real last-touched timestamp (createdAt, or the Claude session's own
   *  phaseUpdatedAt/updatedAt when more recent — see buildSidebarItems'
   *  terminalLastActivity). Rendered as a relative-time label so it's visible
   *  WHY this row sorts above/below another, mirroring BrowserSidebarItem. */
  lastActivity: number;
  onTerminalClick?: (sessionId: string, sessionName: string) => void;
  onCloseTerminal?: (sessionId: string) => void;
  onOpenAsProject?: (path: string) => void;
  /** Pin/unpin this terminal ("Fissa" / "Rimuovi dai Fissati") — surfaced in
   *  the right-click context menu and the touch overflow menu. */
  onTogglePin?: () => void;
  /** A closed row: the circle archives it (see TabStateRing). */
  onArchiveClosed?: () => void;
  /** A row that stands for a tab (see sidebarRowCard). */
  tab?: 'open' | 'closed';
  /** The terminal launched sub-agents: its chevron is their accordion. */
  subagents?: SubagentsToggleState;
}

function TerminalSidebarItem({ session: s, isFocused, isOpen, notificationCount = 0, isTouch, depth = 0, projectName, pinned, lastActivity, onTerminalClick, onCloseTerminal, onOpenAsProject, onTogglePin, onArchiveClosed, tab, subagents, worktree }: TerminalSidebarItemProps) {
  const tr = useT();
  // UN menu solo, da tutte e tre le porte: tasto destro, «tieni premuto», «...».
  // null = chiuso; posizionato sul cursore, agganciato al viewport come quello
  // del progetto.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  // Il menu esiste se ha almeno una voce. Prima il cancello era il solo
  // `onTogglePin`, quindi senza quello il tasto destro non apriva NIENTE mentre
  // il «...» su touch mostrava lo stesso il «Close»: due porte con due
  // disponibilità diverse per lo stesso menu.
  const hasMenu = !!onTogglePin || !!onCloseTerminal || !!onArchiveClosed || (!!onOpenAsProject && !projectName);
  // v3 sidebar↔topbar sync: also check `close-tab:terminal:<id>` so that
  // closing the terminal pane via the topbar X shows the countdown in
  // the sidebar terminal row too.
  const pendingClose = useTerminalPendingStatus(s.id);
  // Attention TIER: amber 'needs-you' (a permission), red 'error', blue
  // 'done', or null, from the server's attention state. The fill goes when
  // the terminal has been SEEN in any window (ATTN-06), not when the row is
  // selected: the same rule as the chat row.
  const attentionTier = useTerminalAttentionFill(s.id);
  const work = useSubjectWork(s.id);
  const onFill = attentionTier !== null;

  return (
    // Tieni premuto = tasto destro, come ogni altra riga della sidebar. Era
    // l'ULTIMA rimasta senza: su touch il suo menu si raggiungeva solo dal
    // «...», che ne apriva una copia a mano. `LongPressRow` è lo stesso
    // componente della riga di progetto — mangia anche il clic-eco in cattura,
    // che qui serve perché l'`onClick` sta sul bottone DENTRO la riga.
    <LongPressRow
      isTouch={isTouch && hasMenu}
      data-tab-state={tab}
      {...{ [ROW_EXIT_ATTR]: `terminal:${s.id}` }}
      data-sidebar-flip=""
      // Same three-state model as chat (TopicItem) so selection means the SAME
      // thing on every sidebar row: the focused item gets the shared neutral
      // SELECTED_SURFACE (= the focused tab), merely-open is subtle, else quiet.
      // `select-none`: chi monta un long-press lo vuole, o iOS ci mette sopra il
      // proprio callout di selezione mentre tieni premuto.
      className={[
        `group/terminal ${ROW_CARD} flex items-center ${ROW_GAP} ${ROW_H} ${ROW_PX} ${TAB_LABEL_TYPE} select-none`,
        sidebarRowCard({ focused: isFocused, open: isOpen, attention: attentionTier, tab }),
      ].filter(Boolean).join(' ')}
      style={{ marginLeft: rowIndent(depth) }}
      // Dragged into the grid like a tab of the strip: onto a cell, into a
      // group card. Only an open top-level tab, the one the grid can place.
      draggable={!isTouch && depth === 0}
      onDragStart={(e) => startPaneDrag(e, `terminal:${s.id}`, isOpen)}
      data-pinned={pinned ? 'true' : undefined}
      data-terminal-row={s.id}
      data-attention={attentionTier ?? undefined}
      data-attention-fill={attentionTier ?? undefined}
      onContextMenu={hasMenu ? (e) => { e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY }); } : undefined}
    >
      {pendingClose && <PendingActionProgressOverlay status={pendingClose} />}
      {/* The accordion box only when the row opens (LAYOUT-26): an empty one
          pushed a terminal 16px right of the project names above it. */}
      {/* A chat under this terminal, folded away, asks from here. */}
      <QuestionsChip topicIds={useQuestionsHere(`terminal:${s.id}`)} onFill={onFill} onOpen={openChatWithQuestions} />
      {subagents && <SubagentsToggle state={subagents} onFill={onFill} />}
      <button
        onClick={() => onTerminalClick?.(s.id, s.name)}
        className="flex items-center gap-2 flex-1 min-w-0 h-full text-left"
        title={`${s.name} · ${s.cwd}`}
      >
        {/* Nello slot condiviso: tre glifi diversi per lo stesso posto, e senza
            un contenitore fisso il nome partiva da una x diversa a seconda di
            CHI gira dentro quel terminale. */}
        <span className={ROW_GLYPH_SLOT} data-row-glyph-slot="glyph">
          {s.type === 'claude-code'
            ? <ClaudeIcon size={ROW_GLYPH} className="text-[#D97757]" />
            : s.type === 'codex'
              ? <CodexIcon size={ROW_GLYPH} />
              : <TerminalSquare size={ROW_GLYPH} className="text-app-text-tertiary" />}
        </span>
        {/* Name + live "what it's doing" subline (self-hides when idle). */}
        {/* `gap-0.75` invece di `mt-0.75` sulla subline: vedi TopicItem —
            `truncate-tight` usa il margine verticale, e un `mt` sul figlio glielo
            porterebbe via. */}
        <span className="flex-1 min-w-0 flex flex-col justify-center gap-0.75">
          <span data-row-name="terminal" className={`truncate-tight ${onFill ? 'font-semibold' : ''}`}>{s.name}</span>
          <TerminalStatusLine subjectId={s.id} onFill={onFill} />
        </span>
        {projectName && (
          <span className={`text-mini truncate max-w-20 ${onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary'}`} title={s.cwd}>
            {projectName}
          </span>
        )}
        {/* Connected-client count removed from the sidebar — it was almost
            always "1" (one viewer per session) and read as a cryptic grey
            number, same noise we already stripped from the project header
            (see the comment near the project row). The live socket count is
            still available server-side if a surface ever genuinely needs it. */}
        {worktree && <WorktreeChip worktree={worktree} onFill={onFill} />}
      </button>

      {/* Split schematic - same placement and same treatment as every other
          sidebar row: one component decides both (see RowSplitMap). */}
      <RowSplitMap paneId={`terminal:${s.id}`} onFill={onFill} />

      {/* Lo spinner sta fuori dal binario quieto: vedi la riga chat, stessa
          ragione (fermare un turno ≠ chiudere la riga). */}
      <TerminalStreamingSpinner sessionId={s.id} />

      {/* IL BINARIO QUIETO. Erano dentro il `<button>` che occupa il `flex-1`,
          quindi non erano nemmeno figli della riga: il tempo si nascondeva da sé
          (`group-hover/terminal:hidden`) per far posto a un comando che stava in
          un ALTRO elemento, due contenitori più in là. Adesso sono qui, sorelle
          del comando, e sbiadiscono insieme sotto di lui. */}
      <div className={`${ROW_TRAIL} flex items-center ${ROW_GAP} flex-shrink-0 empty:hidden`}>
        {/* Pinned ("Fissato") trailing glyph — mirrors the chat row's rail. */}
        {pinned && (
          <span
            className={`flex-shrink-0 flex items-center ${onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary'}`}
            title={tr('sidebar.pinned')}
            aria-label={tr('sidebar.pinned')}
          >
            <Pin size={12} />
          </span>
        )}
        <ElsewhereGlyph paneId={`terminal:${s.id}`} />
      </div>
      {/* The real last touch, as on every row: it says at a glance why this one sorts where it does. */}
      <RowTail count={<NotificationBadge count={notificationCount} variant={onFill ? 'onFill' : 'default'} />}>
        {work ? <WorkedMinutes work={work} onFill={onFill} /> : <RelativeTime
          at={lastActivity}
          suffix={tr('activity.updatedAgo', { label: '{label}' })}
          className={`flex-shrink-0 text-mini tabular-nums ${onFill ? ON_FILL_TEXT_SOFT : 'text-app-text-tertiary'}`}
        />}
      </RowTail>

      {/* Inline "Open as project" icon removed — it competed with the
          close-button slot for hover attention and made the row noisy.
          The action is still reachable from the row's context menu — che su
          touch si apre tenendo premuto o dal «...» qui accanto, e col mouse col
          tasto destro: è LO STESSO menu. */}

      {/* IL COMANDO, ULTIMO NEL DOM. Erano tre rami — `isTouch`, `pendingClose`,
          hover — con tre wrapper e la stessa identica chiamata dentro, cioè tre
          copie di un componente che aveva già tutti gli stati che servivano.
          Quale dei tre si vede lo decide ora il CSS (vedi ROW_ACTIONS), che è il
          posto dove quella domanda si può fare bene: `hover: hover` è una
          proprietà del dispositivo, non un booleano che React ricalcola. */}
      {onCloseTerminal && (
        <span
          className={`${ROW_ACTIONS} ${ROW_ACTION_BOX}`}
          data-pending={pendingClose ? 'true' : undefined}
        >
          <PendingActionRing
            status={pendingClose}
            size={ROW_ACTION_GLYPH}
            boxClassName={ROW_ACTION_BOX}
            onIdleClick={() => onCloseTerminal(s.id)}
            idleTitle={tr('names.closeTerminal')}
            idleAriaLabel={tr('names.closeTerminalNamed', { name: s.name })}
            pendingTitle={tr('names.undoClose')}
            pendingAriaLabel={tr('names.undoCloseNamed', { name: s.name })}
          />
        </span>
      )}
      {onArchiveClosed && (
        <TabStateRail className={`${ROW_ACTIONS} ${ROW_ACTION_BOX}`} paneId={`terminal:${s.id}`} name={s.name} onForgetClosed={onArchiveClosed} />
      )}

      {/* IL MENU DELLA RIGA — uno solo, per tutte e tre le porte: tasto destro,
          «tieni premuto» (LongPressRow qui sopra) e il «...» su touch, che
          sintetizza lo stesso `contextmenu`. Usa i token condivisi
          (POPOVER_ITEM, 44px col dito) come il menu del progetto. */}
      {ctxMenu && (
          <ContextMenuPortal
            open
            x={ctxMenu.x}
            y={ctxMenu.y}
            onClose={() => setCtxMenu(null)}
          >
            {onTogglePin && (
              <RowMenuItem
                icon={pinned ? PinOff : Pin}
                label={pinned ? 'Rimuovi dai Fissati' : 'Fissa'}
                onClick={() => { onTogglePin(); setCtxMenu(null); }}
              />
            )}
            {onOpenAsProject && !projectName && (
              <RowMenuItem icon={FolderOpen} label={tr('sidebar.terminal.openAsProject')} onClick={() => { onOpenAsProject(s.cwd); setCtxMenu(null); }} />
            )}
            {onCloseTerminal && (
              <RowMenuItem icon={X} label={tr('common.close')} onClick={() => { onCloseTerminal(s.id); setCtxMenu(null); }} />
            )}
            {/* A closed row is archived by its circle, but under the right
                click it only had «Fissa»: it looked impossible to close. */}
            {onArchiveClosed && (
              <RowMenuItem icon={Archive} label={tr('sidebar.archiveRow')} onClick={() => { onArchiveClosed(); setCtxMenu(null); }} />
            )}
          </ContextMenuPortal>
      )}
    </LongPressRow>
  );
}

// ── Il «+» della riga di progetto, su touch ────────────────────────────────────
//
// SI CHIAMA «Add» PERCHÉ È QUELLO, e il nome vecchio (`TouchProjectMenu`) era la
// causa del difetto: sembrava IL menu del progetto su touch, e chi lo guardava
// dava per scontato che ci fosse tutto. Invece il menu del progetto ha quattro
// voci — «Segna tutto come letto», «Fissa», «Muta notifiche», «Archivia» — e da
// qui se ne raggiungeva una sola, cioè proprio le cose che dal telefono si fanno
// di più erano irraggiungibili.
//
// Da oggi le due strade sono distinte e nessuna è un sottoinsieme muto
// dell'altra: il MENU del progetto si apre tenendo premuta la riga ed è lo
// stesso del tasto destro (`LongPressRow`); QUESTO è il gemello del «+» che sul
// desktop compare al passaggio del mouse — aggiungere una chat o una pane — più
// l'archiviazione, che sul desktop sta nel bottone accanto al «+».
//
// L'archiviazione è l'unica voce RIPETUTA: sta anche nel menu della riga
// («Archive Project»), quindi il vecchio «su touch non avrebbe altra porta» non
// è più vero da quando la pressione lunga apre quel menu. Resta come
// scorciatoia, non come unica strada, e resta IDENTICA — stesso token
// POPOVER_ITEM, stessa etichetta, stessa azione: un doppione che non può
// divergere non è il difetto che stiamo chiudendo (due menu con altezze e voci
// diverse lo era).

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
        // Niente `bg-surface` (è il colore delle PANE, un gradino SOPRA il
        // chrome su cui questa riga sta: da lì il bottone sembrava incollato
        // sopra la sidebar invece che dentro la riga) e niente
        // `hover:bg-app-hover`, che è un opaco tarato su quella stessa
        // superficie. A riposo trasparente come ogni controllo della sidebar,
        // in rilievo con SIDEBAR_HOVER.
        //
        // `tap-expand-y`, non `tap-expand`: questo bottone chiude il binario in
        // coda alla riga di progetto, e un'area da 44 di LARGO si prendeva i
        // ~10px del badge e del timestamp che lo precedono. Cresce solo in
        // altezza (44, larghezza 100%); in largo si recupera dal box vero, 36px
        // (`w-9`) dentro la riga da 44. Sopra i 768px la riga torna a 34 e il
        // box a 24, o l'`overflow-hidden` della card lo taglia.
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
        {/* `POPOVER_ITEM`, non le sue classi ricopiate: erano la stessa stringa
            scritta a mano (meno il `text-left`), cioè il modo con cui questa
            voce e il resto dei menu tornano a divergere al primo ritocco del
            token. */}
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

  // TRE RAMI DIVENTANO UNO, e i due che sparivano erano quelli sbagliati.
  //
  // Erano tre `return` con tre wrapper diversi, e ognuno si portava dietro il
  // proprio `hidden group-hover/proj:flex` — compreso quello del CONTO ALLA
  // ROVESCIA. Cioè: archiviavi un progetto, partivano i 3 secondi per
  // ripensarci, toglievi il mouse dalla riga e il cerchio da cui annullare
  // spariva mentre il conto continuava a scorrere. Un ripensamento previsto dal
  // disegno e irraggiungibile appena muovevi il puntatore.
  //
  // E il terzo ramo — «archiviato» — usava `ArchiveRestore` a 12px con un
  // `bg-black/10` di hover che è il doppio di `SIDEBAR_HOVER`: dentro lo stesso
  // binario, un glifo di misura diversa e un rialzo di intensità diversa
  // rispetto ai due fratelli.
  //
  // Adesso il cerchio ha tutti e tre gli stati (vedi PendingActionRing) e la
  // visibilità la decide il CSS del binario: `data-pending` lo tiene acceso
  // finché il conto scorre, ovunque sia il mouse.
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
 * IL BINARIO DEI COMANDI della riga di progetto — il «+» e il cerchio.
 *
 * Sta in un componente suo per la stessa ragione di `ProjectArchiveButton` (le
 * hook non possono vivere dentro il `projects.map(...)` del render), e ne serve
 * uno perché il binario deve sapere se un conto alla rovescia sta scorrendo:
 * `data-pending` è ciò che tiene il cerchio acceso quando il mouse se ne va, e
 * senza quell'attributo l'annullamento tornerebbe irraggiungibile — che era il
 * difetto vero di questa riga.
 *
 * L'ORDINE È FISSO E FINISCE COL CERCHIO: aggiungere sta prima di chiudere,
 * ovunque. «Il tasto di chiusura deve essere sempre a fine tab» vale anche
 * quando in coda ci sono due comandi.
 *
 * Col dito il «+» resta il MENU (`TouchProjectAddMenu`), non il popover del
 * desktop: le sue voci sono le stesse, ma su touch il menu porta anche
 * «Archivia progetto» — cioè la seconda porta, quella dei dropdown, che deve
 * restare aperta accanto al cerchio e non al suo posto.
 */
function ProjectRowActions({
  pp, allArchived, isExpanded, isTouch,
  onArchiveProject, onNewTopicInProject, onAddProjectPane,
  onCloseTab, onForgetClosed, paneId,
}: {
  pp: string;
  allArchived: boolean;
  isExpanded: boolean;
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
  const tr = useT();
  const archiveStatus = usePendingActionStatus(allArchived ? null : `archive-project:${pp}`);
  const forgetStatus = usePendingActionStatus(onForgetClosed ? `forget-closed:${paneId}` : null);
  const status = archiveStatus ?? forgetStatus;
  const hasAdd = !!(onNewTopicInProject || onAddProjectPane);
  if (!hasAdd && !onArchiveProject) return null;
  return (
    <span className={`${ROW_ACTIONS} project-actions`} data-pending={status ? 'true' : undefined}>
      {hasAdd && (
        isTouch ? (
          <TouchProjectAddMenu
            pp={pp}
            allArchived={allArchived}
            onNewTopicInProject={onNewTopicInProject}
            onAddProjectPane={onAddProjectPane}
            onArchiveProject={onArchiveProject}
          />
        ) : (
          // Il «+» compare solo a progetto APERTO: su una cartella chiusa
          // «aggiungi qui dentro» apre una pane che non si vede.
          isExpanded && (
            /* Same canonical add-pane affordance as the top tab bar's "+" —
               single component, single rendering contract. */
            <NewTabButton onNewTab={() => { onAddProjectPane?.(pp, 'browser'); }} triggerTitle={tr('sidebar.newInProject')} />
          )
        )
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
function ProjectRowPendingOverlay({ projectPath, paneId }: { projectPath: string; paneId: string }) {
  const archive = usePendingActionStatus(`archive-project:${projectPath}`);
  // A closed project row archived from its circle (its closed record).
  const forget = usePendingActionStatus(`forget-closed:${paneId}`);
  const status = archive ?? forget;
  if (!status) return null;
  return <PendingActionProgressOverlay status={status} />;
}


/**
 * Browser sidebar item — extracted from the parent's `renderBrowserItem`
 * inline closure so we can call `usePendingActionStatus` per browser.
 * Otherwise hooks live inside a function called conditionally inside the
 * parent's render, which violates the rules of hooks across re-renders.
 */
interface BrowserSidebarItemProps {
  /** The worktree of the project the row lives in, when it does. */
  worktree?: WorktreeLabel | null;
  bc: BrowserContextInfo;
  itemName: string;
  /** Never been anywhere: a «+», not a page's globe. */
  isNewTab: boolean;
  depth: number;
  isFocused: boolean;
  isOpen: boolean;
  pinned?: boolean;
  onOpenBrowser?: (id: string) => void;
  onCloseBrowser?: (id: string) => void;
  onTogglePin?: () => void;
  /** A closed row: the circle archives it (see TabStateRing). */
  onArchiveClosed?: () => void;
  /** A top-level row that stands for a tab (see sidebarRowCard). */
  tab?: 'open' | 'closed';
}

function BrowserSidebarItem({ bc, itemName, isNewTab, depth, isFocused, isOpen, pinned, onOpenBrowser, onCloseBrowser, onTogglePin, onArchiveClosed, tab, worktree }: BrowserSidebarItemProps) {
  const tr = useT();
  // v3 sidebar↔topbar sync: also check `close-tab:browser:<id>` so the
  // sidebar browser row shows the countdown when the close is initiated
  // from the topbar.
  const pendingClose = useBrowserPendingStatus(bc.id);
  // Desktop right-click menu — parity with the chat/terminal rows (which had one
  // while browser rows did not). Cursor-positioned, portaled via ContextMenuPortal.
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const hasMenu = !!onTogglePin || !!onCloseBrowser || !!onArchiveClosed;
  // La riga più scoperta di tutte: qui dentro `isTouch` non esisteva proprio,
  // quindi da iPhone un browser aperto non si chiudeva più dalla sidebar (lo
  // slot della X è rivelato dall'hover, e su touch l'hover non c'è) e le sue due
  // voci — «Fissa», «Chiudi browser» — vivevano solo sotto il tasto destro.
  const { isTouch } = useMobile();
  const press = useLongPress(openContextMenuAt, { enabled: isTouch && hasMenu });
  return (
    <div
      data-sidebar-flip=""
      className={[
        // `select-none`: chi monta un long-press lo vuole, o iOS ci mette sopra
        // il proprio callout di selezione mentre tieni premuto.
        // `TAB_LABEL_TYPE` e non la scala ricopiata a mano: questa riga aveva la
        // misura giusta (14/13) ma NON il peso — `font-medium` mancava, quindi
        // nella stessa colonna, alla stessa dimensione, un browser era più
        // leggero di un progetto. Il peso non è un modo di dire «meno
        // importante», è parte dell'identità del carattere.
        `group ${ROW_CARD} flex items-center ${ROW_GAP} ${ROW_H} cursor-pointer select-none ${TAB_LABEL_TYPE} ${ROW_PX}`,
        sidebarRowCard({ focused: isFocused, open: isOpen, tab }),
      ].filter(Boolean).join(' ')}
      style={{ marginLeft: rowIndent(depth) }}
      draggable={depth === 0}
      onDragStart={(e) => startPaneDrag(e, `browser:${bc.id}`, isOpen || isFocused)}
      data-pinned={pinned ? 'true' : undefined}
      data-tab-state={tab}
      {...{ [ROW_EXIT_ATTR]: `browser:${bc.id}` }}
      {...press.handlers}
      data-pressing={press.pressed || undefined}
      // Its right-click menu is a portal INSIDE this div, and React bubbles a
      // portal's click to its React parent: «Archivia» on a closed row also
      // reached here and reopened the tab it had just archived (10/12). Only a
      // click that happened inside the row's own DOM opens it.
      onClick={(e) => {
        if (!e.currentTarget.contains(e.target as Node)) return;
        if (press.consumeClick()) return;
        onOpenBrowser?.(bc.id);
      }}
      onContextMenu={hasMenu ? (e) => { e.preventDefault(); setCtxMenu({ x: e.clientX, y: e.clientY }); } : undefined}
    >
      {pendingClose && <PendingActionProgressOverlay status={pendingClose} />}
      {/* No accordion box: a browser row never opens (LAYOUT-26). */}
      {/* Lo slot NON porta più `mr-2`: la riga ha ora il `gap` condiviso
          (`ROW_GAP`, 8px) come ogni altra, quindi lo spazio verso il nome è
          quello di tutti. Il margine a mano c'era perché i comandi in coda
          contavano sull'assenza del gap — e non ci contano più, stanno fuori dal
          flusso. */}
      <span className={ROW_GLYPH_SLOT} data-row-glyph-slot="glyph">
        {isNewTab ? <Plus size={ROW_GLYPH} className="opacity-60" /> : <Globe size={ROW_GLYPH} className="opacity-60" />}
      </span>
      <span data-row-name="browser" className="flex-1 truncate" title={bc.url}>
        {itemName}
      </span>
      {worktree && <WorktreeChip worktree={worktree} onFill={false} />}
      {/* Split schematic. It was MISSING here, and a browser is exactly the
          pane one splits the grid for: the row said nothing about where its
          cell is while the chat row next to it did. The pane is published under
          its pane id (`browser:<id>`), the same key the grid opens it with. */}
      <RowSplitMap paneId={`browser:${bc.id}`} />
      {/* Loading spinner — fuori dal binario quieto, come sulle righe sorelle:
          il segnale «sta caricando» non deve sparire per mostrare «chiudi». */}
      <BrowserStreamingSpinner paneId={`browser:${bc.id}`} />
      <div className={`${ROW_TRAIL} flex items-center ${ROW_GAP} flex-shrink-0 empty:hidden`}>
        <ElsewhereGlyph paneId={`browser:${bc.id}`} />
        {/* Pin glyph — same "Fissato" indicator as chat / terminal / project
            rows, nella stessa colonna perché ora sta nello stesso binario. */}
        {pinned && (
          <span
            className="flex-shrink-0 flex items-center text-app-text-tertiary"
            title={tr('sidebar.pinned')}
            aria-label={tr('sidebar.pinned')}
          >
            <Pin size={12} />
          </span>
        )}
      </div>
      <RowTail>
        <RelativeTime
          at={bc.lastActivity}
          suffix={tr('activity.updatedAgo', { label: '{label}' })}
          className="flex-shrink-0 text-mini text-app-text-tertiary tabular-nums"
        />
      </RowTail>
      {onCloseBrowser && (
        <span
          className={`${ROW_ACTIONS} ${ROW_ACTION_BOX}`}
          data-pending={pendingClose ? 'true' : undefined}
        >
          <PendingActionRing
            status={pendingClose}
            size={ROW_ACTION_GLYPH}
            // Il BOX del bottone viene dalle classi (36px col dito, 28 col
            // mouse); il GLIFO resta piccolo: il bersaglio cresce, il disegno no.
            boxClassName={ROW_ACTION_BOX}
            onIdleClick={() => onCloseBrowser(bc.id)}
            idleTitle={tr('names.closeBrowser')}
            idleAriaLabel={tr('names.closeBrowserNamed', { name: itemName })}
            pendingTitle={tr('names.undoClose')}
            pendingAriaLabel={tr('names.undoCloseBrowserNamed', { name: itemName })}
          />
        </span>
      )}
      {onArchiveClosed && (
        <TabStateRail className={`${ROW_ACTIONS} ${ROW_ACTION_BOX}`} paneId={`browser:${bc.id}`} name={itemName} onForgetClosed={onArchiveClosed} />
      )}
      {ctxMenu && (
        <ContextMenuPortal
          open
          x={ctxMenu.x}
          y={ctxMenu.y}
          onClose={() => setCtxMenu(null)}
        >
          {onTogglePin && (
            <RowMenuItem
              icon={pinned ? PinOff : Pin}
              label={pinned ? 'Rimuovi dai Fissati' : 'Fissa'}
              onClick={() => { onTogglePin(); setCtxMenu(null); }}
            />
          )}
          {onCloseBrowser && (
            <RowMenuItem icon={X} label={tr('sidebar.closeBrowser')} onClick={() => { onCloseBrowser(bc.id); setCtxMenu(null); }} />
          )}
          {onArchiveClosed && (
            <RowMenuItem icon={Archive} label={tr('sidebar.archiveRow')} onClick={() => { onArchiveClosed(); setCtxMenu(null); }} />
          )}
        </ContextMenuPortal>
      )}
    </div>
  );
}
