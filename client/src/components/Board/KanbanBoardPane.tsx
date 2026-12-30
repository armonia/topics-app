/**
 * KanbanBoardPane — lean, Master-free task board (human surface).
 *
 * Rebuilt after the Master/Board subsystem was removed (42e92c1d): no Crown/lead,
 * no proposal cards, no autopilot. Five columns, drag between columns to change
 * status, a detail drawer with the comment thread, and a human review gate on the
 * Review column (approve → done / reject → in_progress). Talks only to the
 * project-scoped board API (client/src/lib/board.ts).
 */
import '../../lib/i18n-board-words';
import { ProjectPauseStrip } from '../Shared/ProjectPauseStrip';
import { WeeklyBudgetStrip } from '../Shared/WeeklyBudgetStrip';
import { useHeldDraft } from './useHeldDraft';
import { DraftCard } from './DraftCard';
import { useCreatedFlash } from './useCreatedFlash';
import { useWorktreeStatus } from './useWorktreeStatus';
import { EMPTY_WRITES, useBoardDrag, useDragPreview } from './useBoardDrag';
import { DeliveryControl, LoadAdviceChip, MissionsMenu, WorktreeControl } from './BoardToolbarControls';
import { FilterReset, InlineFilters } from './InlineFilters';
import { useTabletBar } from './useTabletBar';
import { BoardFiltersSheet } from './BoardFiltersSheet';
import { ProjectFilterPicker } from './ProjectFilterPicker';
import { useLayoutMobile } from '../../hooks/useMobile';
import { useT } from '../../hooks/useT';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DndContext, DragOverlay } from '@dnd-kit/core';
import { Archive, ChevronRight, Music4, Settings } from 'lucide-react';
import type { Topic, WSMessage } from '../../types';
import { Menu } from '../Shared/Menu';
import { BrakeChip } from './BrakeChip';
import { useTaskModelCatalog } from '../../hooks/useTaskModelCatalog';
import { useTaskDeepLink } from './useTaskDeepLink';
import { useToast } from '../Shared/Toast';
import { useTaskSessionResolver } from '../../hooks/useTaskSession';
import { useBoardFeed } from '../../hooks/useBoardFeed';
import {
  boardApi, boardIdForPath, showsLandingDebt, TASK_STATUSES,
  STAGE_CI, STATUS_LABEL, taskDetailBump, WORKFLOW_COLUMNS, columnOfTask,
  type BoardTask, type TaskStatus, type BoardSettings, type BoardWorkflowView,
} from '../../lib/board';
import { applyPendingWrites, groupByStatus, manualStatusTarget, type OrderScope } from '../../lib/boardOrder';
import { useBoardMotion } from './useBoardMotion';
import { useBoardLiveEvents } from './useBoardLiveEvents';
import { useBoardLanding } from './useBoardLanding';
import { useBoardDrawerSync } from './useBoardDrawerSync';
import { useDrawerPresence } from './useDrawerPresence';
import { useRowSnapHold } from './useRowSnapHold';
import { scrollEdgesRef, trackScrollEdges } from './useScrollEdges';
import { BoardSkeleton } from './BoardSkeleton';
import { DropNotice } from './DropNotice';
import {
  BOARD_FRAME, BOARD_SHOW_DONE_STORAGE_KEY, COLUMNS_LANE_ROW, COLUMNS_ROW_GRID, COLUMNS_ROW_LIST, COLUMNS_ROW_OVERVIEW,
  readBoardShowDone, writeBoardPreference, type BoardLayout,
} from './boardGeometry';
import { laneDropId } from './boardLanes';
import { ColumnsToggle, DensitySlider, DoneToggle, GroupSelectors, ViewSelector } from './BoardViewControls';
import { BoardColumn } from './BoardColumn';
import { BoardOverview } from './BoardOverview';
import { ZoomSlider } from './ZoomSlider';
import { useBoardZoom } from './useBoardZoom';
import { FoldFlightContext } from './foldFlight';
import { MERGED_COLUMN, mergeInColumnOrder, viewHasColumns } from './columnsMode';
import { GroupedBoard } from './GroupedBoard';
import { GoalCard, GoalsLoadError } from './GoalCard';
import { areaByTask, gatheredIds, isLive, looksForCards, squaresByGoal, unversionedIds, versionByTask, type Goal } from './goals';
import { ChainChangedContext, VersionContext } from './versionContext';
import { useGoals } from './useGoals';
import { useTriage } from './useTriage';
import { useGoalGathering } from './useGoalGathering';
import { GoalMenuCommands, GoalToolbar, type GoalCommands } from './GoalToolbar';
import { effectiveLevels, firstLevelFor, groupTasks, leavesOf, NO_VALUE, type GroupKey, type GroupNode } from './boardGrouping';
import { effectiveDensity, useBoardViewState } from './useBoardViewState';
import { draftLaneOf } from './draftPreview';
import { useCollapsedProjects } from './useCollapsedProjects';
import { OriginFilterBar } from './OriginFilterBar';
import { filtersNarrowDone, unloadedInDoneColumn } from './unloadedDone';
import { WorkflowView } from './WorkflowView';
import { BoardTable } from './BoardTable';
import { ownerLabel } from './ownerChip';
import { useOwnerName } from '../../hooks/useOwnerName';
import { useColumnClearance } from './columnClearance';
import { projectNamesForBoard, useBoardFamilies, useBoardProjectLabels } from '../../lib/boardProjectsStore';
import { mergedParentMap } from '../../../../shared/project-family';
import { MergedBoardsContext } from './mergedBoards';
import { useCardBoardSettings } from '../../hooks/useCardBoardSettings';
import { PRIORITY_DOT, PRIORITY_LABEL, TOOLBAR_CONTROL_H, sheetFilterCount, toolbarGlyphClass, type BoardFilters, type OpenTask } from './constants';
import { BOARD_PRESET_STORAGE_KEY, initialBoardFilters, presetFilters, taskMatchesFilters } from './taskFilter';
import { boardCollision } from './boardCollision';
import { FloatingTaskComposer } from './FloatingTaskComposer';
import { Card } from './Card';
import { taskActionWord } from './taskActionWords';
import { TaskDetail } from './TaskDetail';
import { OrchestratorDrawer } from './OrchestratorDrawer';
import { BoardSettingsPanel } from './BoardSettingsPanel';
import { GlobalOnlySettingsPanel } from './BoardSettingsSections';
import type { Mission } from '../../lib/missions';
import { useDevInstall } from '../../hooks/useDevInstall';
import { registerFindFallback, useFindPaneId } from '../../state/findRegistry';
import '../../lib/i18n-card-words';

// A goal's panel is downloaded the first time one is opened.
const GoalPanel = lazy(async () => {
  const { GoalPanel } = await import('./GoalPanel');
  return { default: GoalPanel };
});
const TriagePanel = lazy(async () => {
  const { TriagePanel } = await import('./TriagePanel');
  return { default: TriagePanel };
});
const NewGoalPanel = lazy(async () => {
  const { NewGoalPanel } = await import('./GoalPanel');
  return { default: NewGoalPanel };
});

/** The Plan's cards are not dragged: one stable empty sensor list for its DndContext. */
const NO_SENSORS: never[] = [];

interface Props {
  /** Absent in the global ('Board generale') pane — there is no single project. */
  projectPath?: string;
  /** Global cross-project board: locks to 'all' mode, no project column, no add. */
  global?: boolean;
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
  /**
   * Reads a session's history into the chat store. The drawer needs it for the
   * three moments the live wire cannot cover on its own: mount, waking up, and
   * the end of a turn (persisted blocks and tool rows only come from history).
   */
  loadHistory?: (sessionKey: string) => Promise<boolean>;
  /** Deep-link a task's bound agent tab into focus (wired to handleTopicClick). */
  onOpenTopic?: (topicId: string) => void;
  /**
   * THE COORDINATOR IS A WINDOW OF THIS BOARD, not another tab.
   *
   * The old entry point (`onOpenGlobalOrchestrator`) promoted the conversation
   * to a permanent pane: you left the Kanban to talk about the Kanban, and
   * getting back to the columns meant switching tabs. It now opens as a drawer
   * beside the columns — the same slot the task preview uses, same geometry,
   * same gesture to dismiss it.
   *
   * ONE prop with two halves rather than two separate props: without the
   * second one the button would open an empty drawer, and an invariant you can
   * break by forgetting a line is not an invariant. Only the global board host
   * supplies it; project boards never render the entry point.
   */
  orchestrator?: {
    /** Ensures the server-owned singleton and returns its Topic. */
    ensure: () => Promise<{ topicId: string; topic: Topic }>;
    /** Renders the coordinator chat INSIDE the board's drawer. */
    render: (args: { topic: Topic }) => React.ReactNode;
  };
  /**
   * Consegna una MISSIONE alla sessione laterale del progetto: apre la chat
   * accanto alla board e le mette il testo davanti. Restituisce il motivo per
   * cui non si è potuto fare, o `null` se è andata.
   *
   * Assente = niente missioni: la board generale non ha UN progetto di cui
   * parlare, e senza quello la sessione laterale non esiste.
   */
  onStartMission?: (mission: Mission) => string | null;
}

/* UNA sola porta alle impostazioni, ed e' il ⚙ a destra.
 *
 * Qui, accanto al titolo, viveva un secondo ingresso: un ▾ che apriva un menu
 * con l'interruttore globale e il tetto degli agent. Erano due tasti per la
 * stessa domanda («dove cambio le impostazioni?»), con due copie dello stato
 * dell'auto-dispatch: quello del menu se lo leggeva da solo, e restava indietro
 * quando l'altro pannello lo cambiava. Il pannello del ⚙ contiene gia' quel
 * blocco (`GlobalSettingsSection`: interruttore + `GlobalCapControl`) su ogni
 * board, anche quella generale, quindi togliendo il ▾ non sparisce niente. */

export function KanbanBoardPane({ projectPath, global = false, onMessage, loadHistory, onOpenTopic, orchestrator, onStartMission }: Props) {
  const tr = useT();
  // ⌘F on the board puts the cursor in its filter, which is the board's own
  // search (FIND-02): the board registers no finder, only this.
  const findPaneId = useFindPaneId();
  useEffect(() => {
    if (!findPaneId) return;
    return registerFindFallback(findPaneId, () => {
      const input = document.querySelector<HTMLInputElement>(`[data-find-pane="${CSS.escape(findPaneId)}"] [data-testid="filter-token-input"]`);
      input?.focus();
      input?.select();
    });
  }, [findPaneId]);
  // A dead `/task/<id>` has to SAY SO, with the same words a dead `/tab/…`
  // permalink uses: two roads to one destination cannot answer differently. The
  // API of the provider is stable after mount (Toast.tsx keeps senders in their
  // own context), so it can sit in an effect's dependencies without re-running
  // the deep-link race on every toast shown.
  const toast = useToast();
  const projectId = useMemo(() => (projectPath ? boardIdForPath(projectPath) : ''), [projectPath]);
  // The project/all toggle only makes sense inside a project window. The global
  // pane has no project, so it locks to 'all'.
  const canToggle = !!projectPath && !global;
  // La scheda del task esiste sempre; la SESSIONE dell'agente no. Risolto una
  // volta qui e distribuito già deciso a card e drawer, così nessuno dei due
  // deve iscriversi all'indice dei topic. Vedi `lib/taskSession.ts`.
  const resolveSession = useTaskSessionResolver();
  // Per-board dispatch settings only exist for a single project (the global board
  // aggregates many), so the gear only shows inside a project window.
  const hasProject = !!projectPath && !global;
  // Le missioni sono una superficie interna: esistono solo in un'installazione
  // di sviluppo, e solo dentro un progetto (la board generale non ha UNA
  // sessione laterale di cui parlare).
  const devInstall = useDevInstall();
  const canRunMissions = hasProject && devInstall && !!onStartMission;
  // 'project' = this project only · 'all' = the global cross-project board.
  /** The app is one column: the bar folds into a button and a column is a whole slide. */
  const narrow = useLayoutMobile();
  const [mode, setMode] = useState<'project' | 'all'>(canToggle ? 'project' : 'all');
  const [error, setError] = useState<string | null>(null);
  // L'errore di UNA card sta sulla card, non nella barra qui sopra: quella vive
  // in cima al pannello, mentre la card che ha rifiutato il click può essere
  // dieci righe più giù in una colonna scrollata. Ne teniamo uno solo, l'ultimo:
  // due card non falliscono nello stesso istante, e un errore per card che non
  // scade mai diventerebbe arredamento.
  const [cardError, setCardError] = useState<{ taskId: string; message: string } | null>(null);
  const onCardError = useCallback((taskId: string, message: string | null) => {
    setCardError((prev) => (message ? { taskId, message } : prev?.taskId === taskId ? null : prev));
  }, []);
  // A move that did NOT land where it was aimed says so here. Not an error
  // (nothing failed) and not an app-wide toast (it belongs to the board it
  // happened on): a pill over the bottom of this board's columns (`DropNotice`),
  // which leaves by itself after a few seconds.
  //
  // It is also cleared when the NEXT gesture starts, not when the next one ends: a
  // drag that gets cancelled, or lands on a card that vanished under the
  // fingers, used to leave the previous drop's blue line on screen explaining a
  // move that was no longer the last one. And it is cleared again if the write
  // fails, because by then the line claims a destination the card never
  // reached, right next to the red error saying so.
  const [dropNotice, setDropNotice] = useState<string | null>(null);
  const clearDropNotice = useCallback(() => setDropNotice(null), []);
  // The drawer's task, and the deep-link target (from /task/<id> via
  // openTaskLink, or `topics:open-task`): the GLOBAL board owns it, that is
  // what the link opens. With it, the tab or diff file a targeted gesture
  // asked to put in front.
  const {
    selectedId, setSelectedId, pendingSelect, setPendingSelect, pendingPaneId, setPendingPaneId, promote,
  } = useTaskDeepLink(global);
  // THE COORDINATOR, while it is open: its Topic. It sits next to `selectedId`
  // because it answers the same question — what is in the drawer — and the two
  // are mutually exclusive: both are in-flow siblings of the columns, and
  // holding them open together would leave the board a slit, not a board.
  const [orchestratorTopic, setOrchestratorTopic] = useState<Topic | null>(null);
  const [openingOrchestrator, setOpeningOrchestrator] = useState(false);
  const openTask = useCallback<OpenTask>((id, focusPaneId) => {
    setSelectedId(id);
    setPendingPaneId(focusPaneId ?? null);
    setOrchestratorTopic(null);
  }, [setSelectedId, setPendingPaneId]);
  const closeOrchestrator = useCallback(() => { setOrchestratorTopic(null); }, []);
  const openOrchestrator = useCallback(async () => {
    if (!global || !orchestrator || openingOrchestrator) return;
    setOpeningOrchestrator(true);
    try {
      const { topic } = await orchestrator.ensure();
      setOrchestratorTopic(topic);
      setSelectedId(null);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr('board.orchestrator.openError'));
    } finally {
      setOpeningOrchestrator(false);
    }
  }, [global, orchestrator, openingOrchestrator, setSelectedId, tr]);
  // The escape hatch: the same conversation, promoted to a permanent tab. The
  // drawer is its home, not a cage — reading it full-width, or beside a
  // project, goes through here. The drawer closes on the way out, or the same
  // chat would be mounted twice in one window.
  const popOutOrchestrator = useCallback(() => {
    const topic = orchestratorTopic;
    if (!topic) return;
    setOrchestratorTopic(null);
    window.dispatchEvent(new CustomEvent('topics:open-topic', {
      detail: { topicId: topic.id, topic, mode: 'permanent' },
    }));
  }, [orchestratorTopic]);
  const columnsScrollRef = useRef<HTMLDivElement>(null);
  // The row's handle: it keeps `columnsScrollRef` and tracks which edges still have columns past them (the soft edge).
  const setColumnsRow = useCallback((row: HTMLDivElement | null) => {
    columnsScrollRef.current = row;
    if (!row) return undefined;
    const stop = trackScrollEdges(row);
    return () => { columnsScrollRef.current = null; stop(); };
  }, []);
  // The card in hand, if any. Declared here because the snap hold below reads
  // it: the finger that carries a card is not a finger scrolling the row.
  const [activeId, setActiveId] = useState<string | null>(null);
  // The carousel snap, held while the drawer resizes the row or a card is in
  // hand (see `useRowSnapHold`).
  const columnsSnap = useRowSnapHold(columnsScrollRef, activeId !== null);
  const holdColumnsSnap = columnsSnap.hold;
  // Touch-only affordance: the toolbar strip below scrolls horizontally with
  // a hidden scrollbar, so without a visible cue the actions past the right
  // edge are only discoverable by swiping blind. Tracks live scroll position
  // to fade out once the strip reaches its end.
  const toolbarScrollRef = useRef<HTMLDivElement>(null);
  const sheetBtnRef = useRef<HTMLButtonElement>(null);
  const [toolbarOverflowRight, setToolbarOverflowRight] = useState(false);
  // Provider model list for the board-default picker (settings panel). Same
  // hook the composer and the task drawer read, so the three cannot disagree.
  // Opening the drawer shrinks the columns viewport (flex sibling): the card
  // that was just clicked can end up outside it. Bring it back after layout
  // settles — rAF fires post-commit, when the row already has its new width.
  // Scroll the columns row's OWN scrollLeft directly (never
  // element.scrollIntoView(): its automatic ancestor-walk can escape this
  // (horizontal-only) concern onto an unrelated vertical/overflow-hidden
  // ancestor — that's what silently scrolled the whole drawer, header and
  // close button included, out of view on mobile).
  useEffect(() => {
    if (!selectedId) return;
    const raf = requestAnimationFrame(() => {
      const container = columnsScrollRef.current;
      const card = document.querySelector(`[data-task-card="${selectedId}"]`);
      if (!container || !card) return;
      const containerRect = container.getBoundingClientRect();
      const cardRect = card.getBoundingClientRect();
      if (cardRect.left < containerRect.left) {
        container.scrollBy({ left: cardRect.left - containerRect.left, behavior: 'smooth' });
      } else if (cardRect.right > containerRect.right) {
        container.scrollBy({ left: cardRect.right - containerRect.right, behavior: 'smooth' });
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [selectedId]);
  const [showSettings, setShowSettings] = useState(false);
  // ONE door to the settings panel, two handles on it: the gear in the toolbar
  // and the "Settings" line of the load gauge popover. What KANBAN-12 removed
  // was a second entrance holding its OWN copy of the auto-dispatch state; a
  // shared gesture on the shared state is the opposite of that.
  const toggleSettings = useCallback(() => setShowSettings((s) => !s), []);
  /** The ⚙, which the settings dropdown anchors to (KANBAN-75). */
  const settingsBtnRef = useRef<HTMLButtonElement>(null);
  // The gear is in the sheet on a tablet: opened from a column's menu, the settings hang from the sheet's button.
  const [settingsAnchor] = useState(() => ({ get current() { return settingsBtnRef.current ?? sheetBtnRef.current; } }));
  // Per-board dispatch settings, owned HERE (not by the settings panel) so the
  // header can always answer "does moving a task to Todo start an agent?" —
  // the exact feedback that was missing when a task sat in Todo doing nothing.
  const [settings, setSettings] = useState<BoardSettings | null>(null);
  const models = useTaskModelCatalog(settings?.dispatchModel);
  // The START switch is GLOBAL (one for every board) — so the pill lives on
  // every header, including the global board, and clicking it IS the toggle.
  const [dispatchOn, setDispatchOn] = useState<boolean | null>(null);

  // Filters state + localStorage persistence (per board / per 'all' view).
  // The shape lives in `constants.ts` as `BoardFilters`: it used to be declared
  // twice in this file, which is the same shape in two places, i.e. two shapes
  // waiting to drift.
  const storageKey = `board:filters-${mode === 'all' ? 'all' : projectId}`;
  const [filters, setFilters] = useState<BoardFilters>(() => {
    try { return initialBoardFilters(localStorage.getItem(storageKey), localStorage.getItem(BOARD_PRESET_STORAGE_KEY)); }
    catch { return initialBoardFilters(null, null); }
  });
  useEffect(() => {
    try { localStorage.setItem(storageKey, JSON.stringify({ ...filters, v: 2 })); } catch { /* private mode */ }
  }, [filters, storageKey]);
  const personName = useOwnerName();
  // «Show all» on an empty «For you» column: the same as picking «All» in the bar.
  const showAll = useCallback(() => {
    try { localStorage.setItem(BOARD_PRESET_STORAGE_KEY, 'all'); } catch { /* private mode */ }
    setFilters((f) => ({ ...f, ...presetFilters('all') }));
  }, []);

  useEffect(() => {
    let alive = true;
    boardApi.getGlobalDispatch()
      .then((v) => { if (alive) setDispatchOn(v); })
      .catch(() => { /* pill just stays hidden */ });
    return () => { alive = false; };
  }, []);

  const toggleDispatch = useCallback(async () => {
    if (dispatchOn === null) return;
    try { setDispatchOn(await boardApi.setGlobalDispatch(!dispatchOn)); setError(null); }
    catch (e) { setError(e instanceof Error ? e.message : 'dispatch toggle failed'); }
  }, [dispatchOn]);

  useEffect(() => {
    if (!hasProject) { setSettings(null); return; }
    let alive = true;
    boardApi.getSettings(projectId)
      .then((v) => { if (alive) setSettings(v); })
      .catch(() => { /* panel just stays empty */ });
    return () => { alive = false; };
  }, [hasProject, projectId]);

  // THE BOARD'S COLUMNS (`shared/workflow.ts`). Until the answer arrives, and
  // on the global board (cards from many projects, each with its own
  // workflow), the five columns of before: a card is never lost, because every
  // workflow has a default column for each status.
  const [workflow, setWorkflow] = useState<BoardWorkflowView | null>(null);
  useEffect(() => {
    if (!hasProject) { setWorkflow(null); return; }
    let alive = true;
    boardApi.getWorkflow(projectId)
      .then((v) => { if (alive) setWorkflow(v); })
      .catch(() => { /* the default columns stay */ });
    return () => { alive = false; };
  }, [hasProject, projectId]);
  const boardColumns = workflow?.columns ?? WORKFLOW_COLUMNS;

  // L'ARCHIVIO È UNA VISTA, non una colonna: stessa board, stesse colonne, ma
  // popolate da `?archived=1`. Sta nello stato della pane e non nei `filters`
  // perché non è un filtro sull'insieme già scaricato — è un'altra fetch, ed è
  // l'unico modo di rivedere una card archiviata (prima non ce n'era nessuno).
  // Solo su una board di progetto: il feed globale è `listAll`, che di archivio
  // non parla.
  const [showArchived, setShowArchived] = useState(false);
  // The alternative to the kanban: columns stacked vertically instead of side
  // by side, each as wide as the row up to a 48rem reading cap, centred, empty
  // ones skipped (see `Column`, `layout`
  // prop). A preference the person flips on and off between sessions, not a
  // property of the task — localStorage, not the server: no board needs to
  // know which view you're looking at it in.
  // The view and the grouping are kept PER BOARD (the global one and each project).
  const { detail, setDetail, groupBy: groupByPref, thenBy: thenByPref, setGroupBy, setThenBy, density: densityPref, setDensity, columns: columnsPref, setColumns } = useBoardViewState(mode === 'all' ? 'all' : projectId);
  const planVisible = detail === 'plan';
  // The cards view has no columns; the row below it keeps the grid shape.
  const boardLayout: BoardLayout = detail === 'list' ? 'list' : 'grid';
  // «Columns: one»: every status in one column per leaf (with grouping by project, the stacked project cards).
  const single = columnsPref === 'single' && viewHasColumns(detail);
  // The Done column is out of the way until asked for: a board of live work.
  const [showDone, setShowDone] = useState(readBoardShowDone);
  useEffect(() => { writeBoardPreference(BOARD_SHOW_DONE_STORAGE_KEY, String(showDone)); }, [showDone]);
  const { collapsed: collapsedProjects, toggle: toggleProjectCollapsed } = useCollapsedProjects();
  // Le righe non le legge più questa pane: le legge `useBoardFeed`, che in
  // modalità 'all' NON fetcha affatto (il feed globale ha già un proprietario,
  // `useGlobalBoard`) e in modalità progetto raffredda la raffica e scarta le
  // risposte superate. Vedi l'intestazione dell'hook per i numeri.
  // The projects merged into this board, for the feed's frames: known further down.
  const mergedRef = useRef<ReadonlySet<string>>(new Set());
  const onMergedBoard = useCallback((id: string) => mergedRef.current.has(id), []);
  const {
    tasks: feedTasks, loading, refetch, patchTask, beginDrag, endDrag, flushDeferredRead, olderDone, loadOlderDone, requireAllDone,
  } = useBoardFeed({ mode, projectId, showArchived, onError: setError, allDone: detail === 'workflow', onMessage, onBoard: onMergedBoard });
  const [openGoal, setOpenGoal] = useState<{ key: string } | 'new' | null>(null);
  const [proposalsOpen, setProposalsOpen] = useState(false);
  // From the whole board to the whole card: the stop, and the project opened in place.
  const zoom = useBoardZoom({
    boardId: mode === 'all' ? 'all' : projectId, hasProjects: mode === 'all', enabled: viewHasColumns(detail) && !loading, view: `${mode}:${detail}:${loading}`,
    density: effectiveDensity(densityPref, detail), setDensity, rowRef: columnsScrollRef, inHand: activeId !== null,
    blocked: !!selectedId || !!openGoal || proposalsOpen || !!orchestratorTopic || showSettings,
  });
  const { overview, cardDensity } = zoom;
  // The levels the view can really draw (the kanban never groups by status; a project board has no project level).
  // The overviews are a tile per project whatever the board is grouped by; that choice is not touched.
  const groupLevels = useMemo(() => {
    const own = effectiveLevels(groupByPref, thenByPref, detail, mode === 'all');
    return overview && mode === 'all' && own[0] !== 'project' ? ['project' as const] : own;
  }, [groupByPref, thenByPref, detail, mode, overview]);
  // Split by project the lanes keep every card: the versions are a stop of the zoom, not a strip above them.
  const projectLanes = groupLevels[0] === 'project';
  // The room under the last card, measured against the composer that floats
  // over the columns (KANBAN-MOBILE-04, see `columnClearance.ts`).
  useColumnClearance(columnsScrollRef, overview ? 'list' : boardLayout, !loading);
  const { tablet, viewsFit, projectsFit } = useTabletBar(toolbarScrollRef, !loading);

  // LE SCRITTURE ANCORA IN VOLO, sopra qualunque lista atterri.
  //
  // La lettura parcheggiata durante il drag riparte solo quando la PATCH ha
  // risposto (vedi `dropTo`), ma non è l'unica lettura possibile: un evento WS
  // di un altro client, un ritorno di visibilità, o il proprietario del feed
  // globale che risponde a qualcun altro possono far atterrare una lista NEL
  // MEZZO della scrittura. Quella lista è vecchia di un drop, e senza questo
  // strato la card tornerebbe indietro fino alla lettura successiva.
  // Le voci si tolgono quando la PATCH ha finito: da lì in poi il server sa.
  const [pendingWrites, setPendingWrites] = useState<ReadonlyMap<string, Partial<BoardTask>>>(EMPTY_WRITES);
  const tasks = useMemo(() => applyPendingWrites(feedTasks, pendingWrites), [feedTasks, pendingWrites]);
  // Accorpa: the projects merged into another share its lane (global board) and
  // its live updates (project board). Child board id -> parent board id.
  const families = useBoardFamilies();
  const projectParent = useMemo(() => mergedParentMap(families), [families]);
  const mergedChildren = useMemo(
    () => new Set(families.filter((l) => l.mode === 'accorpa' && l.parentProjectId === projectId).map((l) => l.projectId)),
    [families, projectId],
  );
  useEffect(() => { mergedRef.current = mergedChildren; }, [mergedChildren]);

  // Ghost card of what the composer is about to create (card 058ea722), held until the real one arrives.
  const { draft, setDraft, holdCreated } = useHeldDraft(tasks);

  const { justCreated, pinnedIds, clearPinned, flashCreated, scrollTarget, setScrollTarget, keepClearRef, onCreatedHere } = useCreatedFlash(holdCreated, refetch);

  // Live updates. In 'all' mode any task event is relevant; in 'project' mode
  // only events for this project (or project-less broadcasts) trigger a refetch.
  // board:settings keeps the header pill honest when another client toggles it.
  //
  // Che il refetch sia una raffica sola, che la risposta superata non vinca e
  // che le righe restino ferme mentre una card è in mano lo garantisce
  // `useBoardFeed`: qui si dice solo QUANDO rileggere.
  // Live overlays and the re-reads the wire asks for (`useBoardLiveEvents`).
  const { liveUsage, awaitingHuman } = useBoardLiveEvents({
    onMessage, projectId, hasProject, refetch, mode, flashCreated, mergedChildren, setSettings, setDispatchOn,
  });

  // Task chiusi la cui consegna NON risulta su main (verdetto dell'audit
  // periodico). Deliberatamente NON filtrato dai filtri di header: è un allarme
  // sull'integrità della board, non una vista.
  const unlandedTasks = useMemo(
    () => tasks.filter(showsLandingDebt),
    [tasks],
  );

  const { worktreeCount, gcRunning, branchInv, gcResult, runGc } = useWorktreeStatus(projectPath, global);
  // `kanbanOrder` è una chiave PER BOARD: nella board generale i numeri vengono
  // da sequenze indipendenti e non si confrontano. Lo scope lo dice al
  // comparatore (e a `planDrop`, che lì non scrive posizioni).
  const orderScope: OrderScope = mode === 'all' ? 'cross-project' : 'board';

  // The cards every filter lets through. Cards created from this window are
  // exempt until the filters change (see `pinnedIds`): «My work» hides cards
  // in progress, and a card just written must not vanish under the hand.
  const tasksById = useMemo(() => {
    const m = new Map<string, BoardTask>();
    for (const t of tasks) m.set(t.id, t);
    return m;
  }, [tasks]);
  // The open goals of the Plan: their cards, and the linked ones they stand for.
  const { tree: planTree, goals, forecasts, readForecasts, actions: goalActions, loadFailed: goalsFailed, reload: reloadGoals, reloadAll: reloadPlacements } = useGoals({ projectId: mode === 'all' ? undefined : projectId, tasksById, onMessage });
  const areaOf = useMemo(() => areaByTask(planTree), [planTree]);
  const triageBoards = useMemo(() => (mode === 'all' ? (planTree?.projects ?? []).map((p) => p.projectId) : [projectId]), [mode, planTree, projectId]);
  const triage = useTriage(triageBoards, onMessage, reloadPlacements);
  const [gathering, setGathering] = useGoalGathering(mode === 'all' ? 'all' : projectId);
  const goalsShown = viewHasColumns(detail) && !showArchived;
  // Grouping by area is asking for the cards themselves: nothing is hidden then.
  // Only the goals with something to do take room, and only their cards leave
  // the columns: a finished one hides nothing. The open one shows while open.
  const openKey = openGoal && openGoal !== 'new' ? openGoal.key : null;
  const liveGoals = useMemo(() => goals.filter(isLive), [goals]);
  const columnGoals = useMemo(() => goals.filter((g) => isLive(g) || g.key === openKey), [goals, openKey]);
  const hidden = useMemo(
    () => (goalsShown && gathering && !overview && !projectLanes && !groupLevels.includes('area') ? gatheredIds(liveGoals, tasksById) : new Set<string>()),
    [goalsShown, gathering, overview, projectLanes, groupLevels, liveGoals, tasksById],
  );
  // The cards no version holds: counted in the filter row, and shown alone on a tap.
  const unversioned = useMemo(() => unversionedIds(goals, tasks), [goals, tasks]);
  const [unversionedChosen, setUnversionedOnly] = useState(false);
  // Its button shows only where versions exist: elsewhere the choice waits, unapplied.
  const unversionedOnly = unversionedChosen && goals.length > 0;
  const versionOf = useMemo(() => (mode === 'all' ? versionByTask(goals) : new Map<string, string>()), [mode, goals]);
  const matched = useMemo(() => tasks.filter((task) => (unversionedOnly ? unversioned.has(task.id) && taskMatchesFilters(task, filters, { personName }) : pinnedIds.has(task.id) || taskMatchesFilters(task, filters, { personName }))),
    [tasks, filters, pinnedIds, personName, unversionedOnly, unversioned]);
  // A search or a filter looks for cards: the ones inside a goal show too. The «for you» and whose-work presets are a way of reading the board, not a search.
  const gathered = useMemo(() => (unversionedOnly || looksForCards(filters) ? new Set<string>() : hidden), [unversionedOnly, filters, hidden]);
  const visibleTasks = useMemo(() => (gathered.size === 0 ? matched : matched.filter((task) => !gathered.has(task.id))), [matched, gathered]);
  // What the columns leave out stays in sight, as squares in the card of its version.
  const goalSquares = useMemo(() => squaresByGoal(columnGoals, showDone ? matched : matched.filter((t) => t.status !== 'done'), gathered), [columnGoals, matched, gathered, showDone]);
  useEffect(() => { clearPinned(); }, [filters, clearPinned]);
  const byStatus = useMemo(() => groupByStatus(visibleTasks, orderScope), [visibleTasks, orderScope]);

  /**
   * LA FIRMA DELLE COLONNE, e serve al movimento.
   *
   * Il lampo dice DOVE guardare, ma non lega le due posizioni: una card che
   * cambia stato spariva da una colonna e riappariva in un'altra nello stesso
   * fotogramma. Adesso ci VIAGGIA, e le vicine le fanno spazio (vedi
   * `useBoardMotion` e `lib/boardFlight`).
   *
   * Questa stringa e' il segnale che qualcosa PUO' essersi mosso: chi c'e', in
   * che colonna, in che ordine. Non basta guardare `tasks`, perche' la board
   * ri-renderizza ogni 4 secondi per far girare i contatori delle card al
   * lavoro, e ogni giro costerebbe una misura di tutti i rettangoli.
   */
  // The cards of each workflow column: a status's cards split by their stage.
  const byColumn = useMemo(() => {
    const out = new Map<string, BoardTask[]>(boardColumns.map((c) => [c.id, []]));
    for (const s of TASK_STATUSES) {
      for (const t of byStatus[s]) {
        const col = columnOfTask(boardColumns, t);
        if (col) out.get(col.id)?.push(t);
      }
    }
    return out;
  }, [byStatus, boardColumns]);

  const motionKey = useMemo(
    () => TASK_STATUSES.map((s) => byStatus[s].map((t) => t.id).join(',')).join('|'),
    [byStatus],
  );
  // The flash on the column a card landed in, and the scrolls that bring it on screen.
  const justMoved = useBoardLanding({ tasks, columnsScrollRef, scrollTarget, setScrollTarget, keepClearRef });

  // Task lookup by id for the parent chip ("⤴ epic…"). Best effort: a parent
  // not in the current fetch just shows the generic label.
  //
  // Il chip «in attesa di» NON passa più di qui: il bloccante lo risolve il
  // server (`task.blockedBy`), perché questa lista è un progetto solo,
  // `rootsOnly`, non archiviati — e un bloccante fuori da quel taglio faceva
  // sparire il chip da una card che il dispatcher teneva ferma comunque.

  // Project path index, only needed in the cross-project board (per-card
  // favicon — task.projectId is a one-way hash, ProjectFavicon needs a path).
  // Dallo store CONDIVISO: card, filtro e composer devono vedere lo stesso
  // indice nello stesso istante, altrimenti l'icona compare su una superficie
  // e non sull'altra a seconda di chi ha fetchato prima.
  const projectIndex = useBoardProjectLabels(mode === 'all');
  const projectPathById = useMemo(
    () => new Map((projectIndex ?? []).map((p) => [p.projectId, p.path])),
    [projectIndex],
  );

  // THE GROUPS, up to two levels, in every view and mode. The split happens
  // after the column split, so a group keeps the board's order inside each
  // column; the hidden columns (Done) are left out before the counts are made.
  const grouped = groupLevels.length > 0;
  // The archive view keeps every column: what was closed is what it is there to show.
  // The CI column shows only while something is in it: a board without CI rows never fills it.
  const shownColumns = useMemo(
    () => boardColumns.filter((c) => (showDone || showArchived || c.base !== 'done') && (c.id !== STAGE_CI || (byColumn.get(c.id)?.length ?? 0) > 0)),
    [boardColumns, showDone, showArchived, byColumn],
  );
  const groupSource = useMemo(() => shownColumns.flatMap((c) => byColumn.get(c.id) ?? []), [shownColumns, byColumn]);
  const doneUnloaded = unloadedInDoneColumn({ olderDone, doneShown: showDone, detail, grouped: grouped || !!overview, single, filtersNarrow: filtersNarrowDone(filters), doneColumns: shownColumns.filter((c) => c.base === 'done').length });
  // Done on screen where no column can ask for the next page: the view needs them all.
  const needAllDone = showDone && olderDone > 0 && doneUnloaded === 0;
  useEffect(() => { if (needAllDone) requireAllDone(true); }, [needAllDone, requireAllDone]);
  useEffect(() => { if (!showDone) requireAllDone(false); }, [showDone, requireAllDone]);
  // The family label needs the PARENT's name too, and a parent with no task
  // of its own in this view never shows up in `tasks` — so the id set to
  // resolve is every known project (the index), not just the visible ones.
  const projectNameById = useMemo(
    () => projectNamesForBoard(tasks.map((t) => t.projectId), projectParent.values(), projectIndex),
    [tasks, projectIndex, projectParent],
  );
  // Where the composer's ghost sits: in its project's group when the first level is the project, above the groups otherwise.
  const draftPlacement = useMemo(
    () => (grouped && !showArchived ? draftLaneOf(draft ?? null, groupSource.map((t) => t.projectId)) : null),
    [grouped, showArchived, draft, groupSource],
  );
  const draftProject = draftPlacement && draftPlacement.kind !== 'above' && groupLevels[0] === 'project' ? draftPlacement.projectId : null;
  const groups = useMemo(() => (grouped ? groupTasks(groupSource, groupLevels, {
    nameOfProject: (id) => projectNameById.get(id) ?? id,
    statusOrder: TASK_STATUSES,
    keepEmptyProject: draftProject, areaOf,
    personName,
    projectParent,
  }) : []), [grouped, groupSource, groupLevels, projectNameById, draftProject, personName, projectParent, areaOf]);
  // One project's own board has no tile: its versions are the page.
  const overviewGroups = useMemo((): GroupNode[] => (mode === 'all' ? groups : groupSource.length + goals.length === 0 ? []
    : [{ key: projectId, path: projectId, count: groupSource.length, tasks: groupSource, children: [], waiting: false }]), [mode, groups, groupSource, goals.length, projectId]);
  const keepEmptyVersion = useCallback((goal: Goal) => isLive(goal) && !filtersNarrowDone(filters), [filters]);
  const draftLeafPath = useMemo(
    () => (draftProject ? leavesOf(groups.filter((g) => g.key === (projectParent.get(draftProject) ?? draftProject)))[0]?.path ?? null : null),
    [groups, draftProject, projectParent],
  );
  const groupLabel = useCallback((level: GroupKey, key: string): string => {
    if (key === NO_VALUE) return tr('board.group.none');
    switch (level) {
      case 'status': return STATUS_LABEL[key as TaskStatus] ?? key;
      case 'owner': return ownerLabel(key, tr);
      case 'priority': return PRIORITY_LABEL[Number(key)] ?? key;
      default: return key;
    }
  }, [tr]);

  // Il movimento della board si aggancia qui: misura le colonne quando la firma
  // cambia e anima chi si e' spostato. Mentre una card e' IN MANO non anima
  // niente (comanda dnd-kit, che sta gia' muovendo gli stessi nodi), e la card
  // appena lasciata la salta del tutto, perche' e' gia' arrivata dov'e' col
  // dito: vedi `skipFlight` in `onDragEnd`.
  const skipFlight = useBoardMotion(columnsScrollRef, `${overview}:${zoom.open}:${cardDensity}:${motionKey}`, activeId === null, zoom.busy);
  // Hide the floating "Descrivi un task" composer while the human is typing in
  // a field that SITS ON IT: a card's quick-reply / "Scrivi all'agent" box,
  // which opens low in a column, right under the composer.
  //
  // Il gate è ristretto alle COLONNE della board. Prima il listener era su
  // `window` e il predicato «un campo qualsiasi ha il fuoco»: mettere il cursore
  // nella chat di un'altra pane, in un terminale o in una ricerca faceva sparire
  // il composer di qua — un focus-out dalla board non sovrappone proprio niente.
  const [typingElsewhere, setTypingElsewhere] = useState(false);
  useEffect(() => {
    const sync = () => {
      const el = document.activeElement as HTMLElement | null;
      const isField = !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT');
      // Solo i campi DENTRO il carosello delle colonne si sovrappongono al
      // composer. Il composer stesso e i menu portalati su <body> ne sono fuori
      // per costruzione, quindi non serve escluderli a mano.
      const inColumns = !!el && !!columnsScrollRef.current?.contains(el);
      setTypingElsewhere(isField && inColumns);
    };
    window.addEventListener('focusin', sync);
    window.addEventListener('focusout', sync);
    return () => { window.removeEventListener('focusin', sync); window.removeEventListener('focusout', sync); };
  }, []);
  const { sensors, onDragStart, onDragEnd } = useBoardDrag({
    tasks, byStatus, boardColumns, groupLevels, projectParent, orderScope, setActiveId, setDropNotice, setPendingWrites,
    onCardError, patchTask, refetch, beginDrag, endDrag, flushDeferredRead, holdColumnsSnap, skipFlight,
  });
  const activeTask = activeId ? tasks.find((t) => t.id === activeId) ?? null : null;
  // The Plan draws the board's own card, compact: one card, two views (Plan + Kanban).
  const renderPlanCard = useCallback((taskId: string, showProject = false) => {
    const t = tasksById.get(taskId);
    if (!t) return null;
    return (
      <Card
        task={t} onOpen={openTask} showProject={showProject} onRefetch={refetch} onOpenTopic={onOpenTopic}
        error={cardError?.taskId === t.id ? cardError.message : null}
        onError={onCardError}
        sessionState={resolveSession(t.assignedTopicId)}
        paneBoardId={projectId}
        paneSettings={settings}
        projectPath={projectPathById.get(t.projectId)}
        live={liveUsage.get(t.id)}
        awaiting={awaitingHuman.has(t.id) || !!t.awaitingAnswer}
        density={cardDensity}
      />
    );
  }, [tasksById, openTask, refetch, onOpenTopic, cardError, onCardError, resolveSession, projectId, settings, projectPathById, liveUsage, awaitingHuman, cardDensity]);
  const showGoal = useCallback((key: string) => { setSelectedId(null); setOpenGoal({ key }); }, [setSelectedId]);
  const goalCards = useMemo(() => (goalsShown && goalsFailed && goals.length === 0 ? <GoalsLoadError key="goals-failed" onRetry={() => void reloadGoals()} /> : goalsShown && columnGoals.length > 0 ? columnGoals.map((goal) => (
    <GoalCard
      key={goal.key} goal={goal} forecast={forecasts.get(goal.key)} showProject={mode === 'all'}
      open={openGoal !== null && openGoal !== 'new' && openGoal.key === goal.key}
      onOpen={showGoal} squares={goalSquares.get(goal.key)} onOpenTask={openTask} titleOnly={cardDensity === 'title'}
    />
  )) : null), [goalsShown, goalsFailed, reloadGoals, goals.length, columnGoals, forecasts, mode, openGoal, showGoal, goalSquares, openTask, cardDensity]);
  const shownGoal = openGoal && openGoal !== 'new' ? goals.find((g) => g.key === openGoal.key) ?? null : null;
  // Closing gives the focus back to the card that opened the panel.
  const closeGoal = () => {
    const key = openGoal && openGoal !== 'new' ? openGoal.key : null;
    setOpenGoal(null);
    requestAnimationFrame(() => {
      const card = [...document.querySelectorAll<HTMLElement>('[data-goal-key]')].find((el) => el.dataset.goalKey === key);
      (card ?? document.querySelector<HTMLElement>('[data-testid="board-new-goal"]'))?.focus();
    });
  };
  // «For you» leaves most columns empty and Review is where one approves: the empty ones fold to their head and
  // Review gets the room. With every column empty there is nobody to give it to, and the words stay.
  const foldEmpty = !narrow && !!filters.forYou && !showArchived && shownColumns.some((c) => (byColumn.get(c.id)?.length ?? 0) > 0);
  // One workflow column, on the flat board or inside a project lane.
  const renderColumn = (
    { id: columnKey, base: status, label: columnLabel }: (typeof boardColumns)[number],
    columnTasks: BoardTask[],
    lane?: { path: string; projectKnown: boolean },
    merged = false,
  ) => (
    <BoardColumn
      merged={merged ? shownColumns : undefined}
      // With groups on, the goals sit above them instead (a lane per group would repeat them).
      lead={!lane && (merged || (status === 'in_progress' && columnKey === status)) ? goalCards : undefined}
      key={lane ? laneDropId(columnKey, lane.path) : columnKey}
      dropId={lane ? laneDropId(columnKey, lane.path) : undefined}
      inLane={!!lane}
      status={status}
      columnId={columnKey === status ? undefined : columnKey}
      label={columnKey === status ? undefined : columnLabel}
      tasks={columnTasks}
      onOpen={openTask}
      onCreate={(text) => create(status, text)}
      canCreate={mode === 'project' && !showArchived}
      // When a group header already names the project, the eyebrow would repeat it on every card.
      showProject={mode === 'all' && !lane?.projectKnown}
      layout={boardLayout}
      density={cardDensity}
      viewKey={`${mode === 'all' ? 'all' : projectId}:${showArchived ? 'archive' : 'live'}${lane ? `:${lane.path}` : ''}`}
      cardError={cardError}
      onCardError={onCardError}
      onRefetch={refetch}
      onOpenTopic={onOpenTopic}
      onShowAll={filters.forYou ? showAll : undefined}
      foldEmpty={foldEmpty}
      unloaded={status === 'done' && !merged ? doneUnloaded : 0}
      onLoadMore={status === 'done' && !merged ? loadOlderDone : undefined}
      paneBoardId={projectId}
      paneSettings={settings}
      resolveSession={resolveSession}
      tasksById={tasksById}
      projectPathById={projectPathById}
      liveById={liveUsage}
      awaitingHuman={awaitingHuman}
      justMoved={justMoved}
      justCreated={justCreated}
      archived={showArchived}
      onOpenSettings={toggleSettings}
      draft={draft && !showArchived && (merged || (draft.status === status && columnOfTask(boardColumns, { status })?.id === columnKey))
        && (!grouped ? true : lane?.path === draftLeafPath) ? draft : undefined}
    />
  );

  // The composer's ghost: above the groups when it belongs to no group of its own (or the view has no columns to put it in).
  const draftAbove = (grouped || detail === 'table') && !showArchived && draft && (planVisible || detail === 'table' || !draftLeafPath) ? draft : undefined;
  // A group of the kanban/list: the status columns, holding only the group's cards.
  const renderColumnsLeaf = (node: GroupNode) => {
    const ids = new Set(node.tasks.map((t) => t.id));
    const lane = { path: node.path, projectKnown: groupLevels.includes('project') };
    if (single) return renderColumn(MERGED_COLUMN, mergeInColumnOrder(shownColumns, byColumn, ids), lane, true);
    return (
      <div ref={boardLayout === 'list' ? undefined : scrollEdgesRef} data-testid="board-lane-columns-row" className={boardLayout === 'list' ? 'flex flex-col gap-2' : COLUMNS_LANE_ROW}>
        {shownColumns.map((column) => renderColumn(column, (byColumn.get(column.id) ?? []).filter((t) => ids.has(t.id)), lane))}
      </div>
    );
  };
  // A group of the cards view: the cards alone, no status columns.
  const renderCardsLeaf = (node: GroupNode) => (
    <div data-testid="board-cards-grid" className="grid grid-cols-1 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(18rem,1fr))]">
      {node.tasks.map((t) => <div key={t.id} className="min-w-0">{renderPlanCard(t.id, mode === 'all' && !groupLevels.includes('project'))}</div>)}
    </div>
  );

  const dragPreview = useDragPreview(activeTask, mode, projectIndex);
  const create = useCallback(async (status: TaskStatus, text: string) => {
    // A task can't be created directly in Done — land it in Todo instead.
    // In Progress is the same story for a different reason (`manualStatusTarget`):
    // a task being born has no agent by definition, so writing it straight into
    // In Progress creates it already stuck. This is the second of the three
    // doors, and it is the worst of them, because a card that was never
    // dispatched has nothing on it to explain why nobody picks it up.
    const aim = manualStatusTarget(status === 'done' ? 'todo' : status, null);
    // L'id arriva dalla POST, non dal broadcast: è quello che distingue «l'ho
    // creato io» da «è comparso», e solo il primo autorizza a muovere la board.
    try {
      const created = await boardApi.create(projectId, { text, status: aim.status });
      if (aim.redirectedFrom === 'in_progress') setDropNotice(tr('board.drop.inProgressRedirected'));
      onCreatedHere(created.id);
      return true;
    } catch (e) { setError(e instanceof Error ? e.message : 'create failed'); return false; }
  }, [projectId, onCreatedHere, tr]);

  // Il task che il drawer mostra quando l'id NON è nel feed. Il feed è
  // `rootsOnly` — le colonne mostrano le radici, gli step vivono nell'albero del
  // genitore — quindi un id di SOTTOTASK non ci sarà mai, e `tasks.find(...)` da
  // solo restituiva `undefined`: il click su uno step CHIUDEVA il drawer invece
  // di aprirlo, e un deep-link `/task/<id-di-sottotask>` restava appeso per
  // sempre. Lo risolve `boardApi.resolve`, la porta unica «da un id al suo task,
  // a qualunque profondità».
  const [outsider, setOutsider] = useState<BoardTask | null>(null);
  const selected = tasks.find((t) => t.id === selectedId)
    || (outsider && outsider.id === selectedId ? outsider : null);
  // The drawer's entrance and exit, and the carousel snap held across the width
  // change it causes (see `useDrawerPresence`). `drawerTask` is `selected`, or
  // the task still fading out after a close.
  const drawerHostRef = useRef<HTMLDivElement>(null);
  const { shown: drawerTask } = useDrawerPresence(selected, drawerHostRef, columnsSnap);

  // The drawer judges a card (its routing switch, the model the dispatcher
  // runs on Auto) with its own board's defaults. In the all-boards view that
  // board can be another than this pane's, whose settings are loaded above.
  const cardSettings = useCardBoardSettings(selected?.projectId, projectId, settings);

  // Deep-link promotion, the off-feed task and the `/task/<id>` URL: `useBoardDrawerSync`.
  useBoardDrawerSync({
    global, tasks, selected, selectedId, setSelectedId, pendingSelect, setPendingSelect, promote, setOutsider, toast,
  });

  useEffect(() => {
    const el = toolbarScrollRef.current;
    if (!el) return;
    const update = () => {
      setToolbarOverflowRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 1);
    };
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', update);
      ro.disconnect();
    };
  }, [tasks, filters, mode, unlandedTasks.length]);

  const goalCommands: GoalCommands | undefined = goalsShown ? {
    hasGoals: liveGoals.length > 0, others: goals.filter((g) => !isLive(g)), showProject: mode === 'all',
    gathering, onGathering: setGathering,
    onOpen: showGoal,
    onNew: () => { setSelectedId(null); setOpenGoal('new'); },
  } : undefined;

  if (loading) {
    // The same skeleton the lazy chunk shows (`LazyPane kind="board"`): the
    // toolbar strip and the five columns at their real geometry, so the chunk
    // wait and the first read are one continuous shape, not a ring in an empty
    // pane followed by the whole board in one frame.
    return <BoardSkeleton boardId={mode === 'all' ? 'all' : projectId} />;
  }

  // The bar's controls, drawn in a row on a wide window and in one sheet on a phone (`BoardFiltersSheet`): one list, two places.
  // `named` spells out the ones the row draws as a bare glyph.
  //
  // Inside a project the two scope buttons are a CHOICE, so they stay. The general board carries no label saying which board
  // it is (its tab already does), and no spend reading: the figure and the caps live in the gear panel (`SpendCapControl`).
  const scopeControls = canToggle && (
    <>
    <button
      onClick={() => setMode('project')}
      className={`flex ${TOOLBAR_CONTROL_H} items-center rounded px-2 text-compact leading-4 ${mode === 'project' ? 'bg-black/10 dark:bg-white/15 text-app-text' : 'text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/5'}`}
    >{tr('board.toolbar.thisProject')}</button>
    <button
      onClick={() => setMode('all')}
      className={`flex ${TOOLBAR_CONTROL_H} items-center rounded px-2 text-compact leading-4 ${mode === 'all' ? 'bg-black/10 dark:bg-white/15 text-app-text' : 'text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/5'}`}
    >{tr('board.toolbar.allProjects')}</button>
    </>
  );
  // One row on a wide window, wrapped chips in the sheet of a narrow one.
  const originFilters = (wrap: boolean) => (
    <OriginFilterBar tasks={tasks} doneShown={showDone || showArchived} filters={filters} onChange={setFilters} personName={personName} wrap={wrap}
      unversioned={goals.length > 0 ? { count: unversioned.size, on: unversionedOnly, onToggle: () => setUnversionedOnly((on) => !on) } : undefined}
      proposals={triage.modes || triage.items.length > 0 ? { count: triage.items.filter((d) => d.state === 'proposed').length, onOpen: () => { setSelectedId(null); setOpenGoal(null); setProposalsOpen(true); } } : undefined} />
  );
  const loadControls = <>
    <LoadAdviceChip />
    <WorktreeControl
      count={worktreeCount}
      branches={branchInv}
      gcRunning={gcRunning}
      gcResult={gcResult}
      onGc={runGc}
    />
  </>;
  const viewControls = (named: boolean, views = true) => <>
    {/* THE ALTERNATIVE TO THE CLASSIC KANBAN, next to the search: one
        button that swaps side-by-side columns for stacked sections (see
        `boardLayout` above and `layout` on `Column`). Same spot, same
        style as the archive toggle below — not a second menu. */}
    {views && <ViewSelector value={detail} onChange={setDetail} named={named} />}
    {detail !== 'workflow' && <>
      {detail === 'plan' && <DensitySlider value={cardDensity} onChange={setDensity} />}
      {viewHasColumns(detail) && <ColumnsToggle value={columnsPref} onChange={setColumns} named={named} />}
      <GroupSelectors
        view={detail} hasProjects={mode === 'all'}
        groupBy={firstLevelFor(detail, groupByPref)} thenBy={thenByPref} onGroupBy={setGroupBy} onThenBy={setThenBy}
        commands={goalCommands && ((close) => <GoalMenuCommands {...goalCommands} close={close} />)}
      />
    </>}
    <DoneToggle showDone={showDone} onShowDone={setShowDone} named={named} />
  </>;
  const moreControls = (named: boolean) => <>
    {/* L'auto-dispatch (e il tetto) stanno nel pannello del ⚙: una sola porta. */}
    {canRunMissions && (
      <MissionsMenu onStart={(m) => setError(onStartMission!(m))} />
    )}
    {global && orchestrator && (
      <button
        type="button"
        data-testid="board-open-orchestrator"
        aria-pressed={!!orchestratorTopic}
        onClick={() => { if (orchestratorTopic) closeOrchestrator(); else void openOrchestrator(); }}
        disabled={openingOrchestrator}
        title={tr('board.orchestrator.openTitle')}
        aria-label={tr('board.orchestrator.open')}
        // The row's height like every other control (KANBAN-12): with
        // `py-0.5` it was 21px tall, and under a finger the 44px band its
        // `.tap-expand-y` projected ran over the layout toggle beside it.
        className={`flex ${TOOLBAR_CONTROL_H} items-center gap-1 rounded px-2 text-mini disabled:cursor-wait disabled:opacity-60 ${
          orchestratorTopic ? 'bg-black/10 dark:bg-white/15 text-app-text' : 'text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/10 hover:text-app-text'
        }`}
      >
        {/* THE NOTES, not the speech bubble. The bubble said "you can
            type here", which in this app is true of every surface; the
            notes say this is the one that CONDUCTS the others.
            This button and the drawer header are the two places the glyph
            is actually drawn: measured 2026-09-10, `Topic.icon` reaches no
            other chrome in this app — the sidebar row and the tab strip
            draw no per-topic glyph for a chat — so the coordinator's own
            identity lives here, not in that field. */}
        <Music4 className="h-3 w-3 shrink-0" />
        <span className="group-data-[fold=all]/bar:hidden">{openingOrchestrator ? tr('board.orchestrator.opening') : tr('board.orchestrator.open')}</span>
      </button>
    )}
    {/* UN controllo per i due gradini della consegna: «non su main» e «su
        main ma non pubblicato». Erano due bottoni adiacenti, e da fuori si
        leggevano come lo stesso allarme scritto due volte. */}
    <DeliveryControl unlanded={unlandedTasks} onOpen={setSelectedId} />
    {/* L'archivio, accanto alle impostazioni: un interruttore, come la
        lente degli archiviati in sidebar. Acceso = la board mostra ciò che
        è stato archiviato, e da lì lo si può riportare indietro. */}
    {hasProject && mode === 'project' && (
      <button
        data-testid="board-archived-toggle"
        aria-pressed={showArchived}
        onClick={() => setShowArchived((v) => !v)}
        className={`${toolbarGlyphClass(named)} ${showArchived ? 'bg-black/10 dark:bg-white/15 text-primary' : 'text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/5'}`}
        title={showArchived ? tr('board.archive.hide') : tr('board.archive.show')}
        aria-label={named ? tr('board.archive.show') : undefined}
      ><Archive className="h-3.5 w-3.5" />{named && tr('board.archive.label')}</button>
    )}
    {/* Beside the cap's gear: the providers whose cards wait in Todo (HUBBR-20). */}
    {!tablet && <span className="hidden sm:contents"><BrakeChip /></span>}
    {/* On EVERY board, project or not. Without a project there are no
        per-board rows, but the machine-wide cap still applies here — and
        gating this button on `hasProject` is what left the general board
        with the ▾ as its only way to see the limit. */}
    <button
      ref={settingsBtnRef}
      onClick={toggleSettings}
      aria-expanded={showSettings}
      aria-haspopup="menu"
      className={`${toolbarGlyphClass(named)} ${showSettings ? 'bg-black/10 dark:bg-white/15 text-app-text' : 'text-app-text-secondary hover:bg-black/5 dark:hover:bg-white/5'}`}
      title={tr('board.toolbar.dispatchSettings')}
      aria-label={named ? tr('board.toolbar.dispatchSettings') : undefined}
    ><Settings className="h-3.5 w-3.5" />{named && tr('board.toolbar.dispatchLabel')}</button>
  </>;
  return (
    // `reveal-in`: the board fades in once, when `loading` ends (the node is born there); opacity only, the columns do not arrive from anywhere.
    <FoldFlightContext.Provider value={zoom.fold}>
    <MergedBoardsContext.Provider value={mergedChildren}>
    <VersionContext.Provider value={versionOf}>
    <ChainChangedContext.Provider value={refetch}>
    <div className={`reveal-in ${BOARD_FRAME}`} data-testid="kanban-board">
      {/* Header: a project/all toggle inside a project, a static label globally.
          On phone the toolbar is too dense to fit — it becomes a single
          horizontally-scrollable strip (no wrap, hidden scrollbar) so nothing is
          clipped; on desktop it sits inline with the trailing actions ml-auto'd.
          The fade+chevron below is the mobile-only affordance that the strip
          continues past the right edge — it tracks live scroll position and
          disappears once fully scrolled. */}
      {/* `@container`: the view labels follow the PANE's width, not the window's.
          At 1440px with the sidebar and the file pane open the board is ~950px
          wide, and `xl:` (a viewport query) kept the labels on and pushed the
          grouping and the actions past the right edge. */}
      <div className="relative shrink-0 @container">
      {/* `overflow-y-hidden`: a bar is fixed chrome and never scrolls vertically
          (KANBAN-MOBILE-01). `overflow-x: auto` alone turns the other axis into
          `auto` as well (CSS Overflow 3), so any child reaching past the 36px
          row - the 44px area `.tap-expand` projected around a 24px glyph under
          a finger - made the bar scroll up and down by 4px on a phone. */}
      <div ref={toolbarScrollRef} data-testid="board-toolbar" className="group/bar flex items-center gap-1 overflow-x-auto overflow-y-hidden px-2 py-1.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:shrink-0 coarse:py-1">
        {narrow || tablet ? <>
          {tablet
            ? <div className="flex min-w-0 flex-1"><InlineFilters filters={filters} onFiltersChange={setFilters} tasks={tasks} mode={mode} searchOnly={!projectsFit} tablet /></div>
            : <InlineFilters filters={filters} onFiltersChange={setFilters} tasks={tasks} mode={mode} searchOnly />}
          {viewsFit && <ViewSelector value={detail} onChange={setDetail} />}
          <BoardFiltersSheet
            // A new sheet once the proposals open, so it does not stay over them.
            key={String(proposalsOpen)}
            anchorRef={sheetBtnRef}
            panel={JSON.stringify([selectedId, openGoal, proposalsOpen])}
            // A tablet's count adds «For you», which there is in sight nowhere else, and leaves out the projects its bar shows.
            active={sheetFilterCount(projectsFit ? { ...filters, projectId: [] } : filters) + (tablet && filters.forYou ? 1 : 0)}
            show={<>
              {scopeControls}
              {detail !== 'workflow' && originFilters(true)}
              {!projectsFit && <div className="flex w-full empty:hidden"><ProjectFilterPicker tasks={tasks} mode={mode} selectedIds={filters.projectId} onChange={(ids) => setFilters({ ...filters, projectId: ids })} /></div>}
              {tablet && <FilterReset filters={filters} onFiltersChange={setFilters} named />}
            </>}
            view={viewControls(true, !viewsFit)}
            more={<>{loadControls}{moreControls(true)}</>}
          />
        </> : <>
        {scopeControls}
        {loadControls}
        {/* `grow`: la barra dei filtri è anche il posto in cui vive lo spazio
            libero della riga. Quando ce n'è, i progetti ci diventano chip; se
            manca, la striscia resta a zero e restano nel menu — senza che i
            filtri veri perdano un pixel (vedi la nota dentro `InlineFilters`). */}
        <div className="ml-2 flex min-w-0 grow items-center">
          <InlineFilters filters={filters} onFiltersChange={setFilters} tasks={tasks} mode={mode} />
        </div>
        {viewControls(false)}
        {goalCommands && <GoalToolbar {...goalCommands} />}
        <div className="ml-auto flex items-center gap-1">{moreControls(false)}</div>
        </>}
      </div>
      {toolbarOverflowRight && (
        <div
          className="pointer-events-none absolute inset-y-0 right-0 flex w-8 items-center justify-end bg-gradient-to-l from-app-bg to-transparent sm:not-pointer-coarse:hidden"
          data-testid="toolbar-overflow-affordance"
        >
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-app-text-muted" />
        </div>
      )}
      </div>
      <div className={`shrink-0 px-2 pb-1.5 empty:hidden ${tablet ? '' : 'sm:hidden'}`}><BrakeChip band /></div>
      {error && <div className="shrink-0 bg-rose-500/10 px-3 py-1.5 text-compact leading-4 text-rose-800 dark:text-rose-300">{error}</div>}
      {/* The archive strip also says how to bring a card back: an archive one can only look at is where this started. */}
      {hasProject && <ProjectPauseStrip projectPath={projectPath} surface="board" />}
      {hasProject && <WeeklyBudgetStrip projectPath={projectPath} surface="board" />}
      {showArchived && mode === 'project' && (
        <div data-testid="board-archived-banner" className="flex shrink-0 items-center gap-2 bg-amber-400/10 px-3 py-1.5 text-compact leading-4 text-amber-200">
          <Archive className="h-3.5 w-3.5 shrink-0" />
          <span>{tr('board.archive.banner', { count: tasks.length, restore: taskActionWord('restore', tr).label })}</span>
          <button onClick={() => setShowArchived(false)} className="ml-auto rounded px-2 py-0.5 text-amber-100 hover:bg-black/5 dark:hover:bg-white/10">{tr('board.archive.hide')}</button>
        </div>
      )}
      {/* THE SETTINGS ARE A DROPDOWN, anchored to the ⚙ (KANBAN-75), not a band
          under the bar. The band pushed every column down when it opened and
          drew the very line under the toolbar that KANBAN-12 removed; as a
          `Menu` it inherits what every other dropdown here has: flip/clamp to
          the viewport, Escape, outside-press close, one popover at a time,
          focus back on the ⚙, and the bottom sheet on the phone.
          `unmanagedFocus`: the body is a form (sliders, number fields, a
          textarea), so the arrow keys belong to the controls, not to a roving
          menu cursor. Still ONE door: this is the only thing `showSettings`
          opens, on every board, project or not. */}
      <Menu
        open={showSettings}
        anchorRef={settingsAnchor}
        onClose={() => setShowSettings(false)}
        align="right"
        width="table"
        unmanagedFocus
        ariaLabel={tr('board.settings.title')}
        testId="board-settings-menu"
      >
        {hasProject ? (
          <BoardSettingsPanel
            projectId={projectId}
            settings={settings}
            dispatchOn={dispatchOn}
            models={models}
            onToggleDispatch={toggleDispatch}
            onChanged={setSettings}
            onClose={() => setShowSettings(false)}
            onError={setError}
            tasks={tasks}
            onOpenTask={(id) => { setShowSettings(false); openTask(id); }}
            workflow={workflow}
            onWorkflowChanged={setWorkflow}
          />
        ) : (
          <GlobalOnlySettingsPanel
            dispatchOn={dispatchOn}
            onToggleDispatch={toggleDispatch}
            onClose={() => setShowSettings(false)}
            tasks={tasks}
            onOpenTask={(id) => { setShowSettings(false); openTask(id); }}
          />
        )}
      </Menu>
      {/* Board area + drawer share a flex row: an open (narrow) drawer SHRINKS
          the columns viewport instead of covering it, so every column stays
          reachable through the row's own horizontal scroll — nothing is ever
          "cut" behind the drawer. Wide mode opts back into absolute takeover
          (the drawer positions itself; out of flow, the board re-expands). */}
      <div ref={drawerHostRef} className="flex min-h-0 flex-1">
        <div className="relative flex min-w-0 flex-1 flex-col">
          {detail !== 'workflow' && !narrow && !tablet ? (
            <div className="flex shrink-0 flex-wrap items-center gap-x-2 @max-[40rem]/board:pb-1 @min-[40rem]/board:flex-nowrap @min-[40rem]/board:pr-3">
              <div className="min-w-0 flex-1 @max-[40rem]/board:basis-full">{originFilters(false)}</div>
              {viewHasColumns(detail) && <ZoomSlider {...zoom.control} />}
            </div>
          ) : viewHasColumns(detail) && <div className="shrink-0 px-2 pt-0.5 pb-1.5"><ZoomSlider {...zoom.control} fill /></div>}
          {detail === 'workflow' ? (
            <WorkflowView columns={boardColumns} tasks={tasks} rules={workflow?.rules ?? null} onOpenKanban={() => setDetail('grid')} onOpenSettings={hasProject ? toggleSettings : undefined} />
          ) : detail === 'table' ? (
            <BoardTable
              tasks={groupSource} columns={shownColumns} groups={groups} levels={groupLevels}
              collapsed={collapsedProjects} onToggle={toggleProjectCollapsed}
              nameById={projectNameById} pathById={projectPathById} parentOf={projectParent} labelOf={groupLabel}
              draftAbove={draftAbove} showProject={mode === 'all' && !groupLevels.includes('project')}
              personName={personName} onOpen={openTask} onOpenTopic={onOpenTopic} onRefetch={refetch} resolveSession={resolveSession}
            />
          ) : planVisible ? (
            /* A DndContext with no sensors: the board's card is a sortable, and
               here nothing is dragged. The cards are the board's own, compact. */
            <DndContext sensors={NO_SENSORS}>
              <div data-testid="plan-view" className={COLUMNS_ROW_LIST}>
                {grouped ? (
                  <GroupedBoard
                    groups={groups} levels={groupLevels} columns={shownColumns} showColumnCounts={false} wide
                    collapsed={collapsedProjects} onToggle={toggleProjectCollapsed}
                    nameById={projectNameById} pathById={projectPathById} labelOf={groupLabel}
                    draftAbove={draftAbove} renderLeaf={renderCardsLeaf}
                  />
                ) : <>
                  {draftAbove && <div data-testid="board-draft-above" className="mx-auto w-full max-w-3xl shrink-0"><DraftCard draft={draftAbove} /></div>}
                  {renderCardsLeaf({ tasks: groupSource } as GroupNode)}
                </>}
              </div>
            </DndContext>
          ) : <>
          <DndContext sensors={sensors} collisionDetection={boardCollision} onDragStart={onDragStart} onDragEnd={onDragEnd} onDragCancel={() => { setActiveId(null); endDrag(); flushDeferredRead(); setDropNotice(null); }}>
            {/* NO `scroll-smooth` ON A PHONE, and that is the fix for "the
                columns jump instead of gliding" (card 1e015ad6).
                `scroll-behavior: smooth` on a scroll-snap container hands the
                post-swipe snap to the CSS scroll animation instead of leaving
                it to the browser's own fling: on a touch screen the peek of the
                neighbouring column arrived in one step. Nothing is lost by
                dropping it, because every programmatic scroll in this file
                already asks for `behavior: 'smooth'` on its own call, which is
                the only place a smooth scroll was ever wanted.

                IT STAYS ON THE WIDE VIEWPORT (`sm:`), and that is not symmetry:
                there the snap is not a carousel, it is a trap. dnd-kit scrolls
                this container while a card is being dragged towards its edge,
                and an INSTANT mandatory snap moves a whole column under a
                pointer that has not moved. Measured on 2026-09-08: a card
                dropped on In Progress landed in Review, three times out of
                three (BOARD-18), from the moment `scroll-smooth` left. The
                smoothing only slowed the jump down, and under reduced motion
                the scroll is instant again (Done, this time): the trap is now
                closed at its source, the snap is HELD while a card is in hand
                (`useRowSnapHold`, from `onDragStart`). `data-keeps-smooth-scroll`
                also keeps the smoothing under reduced motion, where the global
                rule in index.css turns every other smooth scroll into a jump. */}
            {/* List: one column scrolling vertically (sections capped at a
                48rem reading width, centred), no
                snap-carousel (there's nothing to peek at off to the side).
                The test id is the row's handle for the e2e: its snap classes
                come and go with `useRowSnapHold`, so they cannot name it. */}
            {grouped && !projectLanes && !overview && goalCards && (
              <div data-testid="board-goals-strip" className="grid shrink-0 grid-cols-1 gap-2 px-2 py-2 sm:grid-cols-[repeat(auto-fill,minmax(18rem,1fr))]">{goalCards}</div>
            )}
            <div ref={setColumnsRow} data-testid="kanban-columns-row" data-keeps-smooth-scroll="" className={overview ? COLUMNS_ROW_OVERVIEW : boardLayout === 'list' || grouped || single
              ? COLUMNS_ROW_LIST
              : `${COLUMNS_ROW_GRID} ${columnsSnap.held ? '' : 'snap-x snap-mandatory'} sm:scroll-smooth`}>
              {overview ? (
                <BoardOverview
                  level={overview} groups={overviewGroups} oneProject={mode !== 'all'} open={zoom.open} openLevel={zoom.openLevel} onOpen={zoom.openProject} onClose={zoom.closeProject}
                  goals={goals} forecasts={forecasts} openGoal={openKey} onOpenGoal={showGoal} onOpenCard={openTask} keepEmpty={keepEmptyVersion}
                  parentOf={projectParent} nameById={projectNameById} pathById={projectPathById} draftProject={draftProject}
                  notice={goalsFailed && goals.length === 0 ? <GoalsLoadError onRetry={() => void reloadGoals()} /> : undefined}
                  renderLane={(node) => (node.children.length === 0 ? renderColumnsLeaf(node) : (
                    <GroupedBoard
                      groups={node.children} levels={groupLevels.slice(1)} columns={shownColumns} showColumnCounts wide={boardLayout === 'list' || single}
                      collapsed={collapsedProjects} onToggle={toggleProjectCollapsed}
                      nameById={projectNameById} pathById={projectPathById} labelOf={groupLabel} renderLeaf={renderColumnsLeaf} onOpenCard={openTask}
                    />
                  ))}
                />
              ) : grouped ? (
                <GroupedBoard
                  groups={groups} levels={groupLevels} columns={shownColumns} showColumnCounts wide={boardLayout === 'list' || single} framed={single}
                  collapsed={collapsedProjects} onToggle={toggleProjectCollapsed}
                  forceOpenPath={(node) => node.path === draftLeafPath}
                  nameById={projectNameById} pathById={projectPathById} labelOf={groupLabel}
                  draftAbove={draftAbove} renderLeaf={renderColumnsLeaf} onOpenCard={openTask}
                />
              ) : single ? renderColumn(MERGED_COLUMN, mergeInColumnOrder(shownColumns, byColumn), undefined, true)
                : shownColumns.map((column) => renderColumn(column, byColumn.get(column.id) ?? []))}
            </div>
            {/* Portal to <body>: the overlay is position:fixed, and a transformed
                ancestor (pane translateX, FLIP animations) would re-anchor fixed
                positioning to itself — the ghost card then renders far from the
                pointer. On body there is no transform above it, ever. */}
            {createPortal(
              <DragOverlay dropAnimation={null}>
                {activeTask && dragPreview ? (
                  // THE PREVIEW OF THE CONTRACT (`lib/dragPreview`), hence `data-drag-preview`: who reads the DOM, and the
                  // tests, find it by the attribute every draggable surface carries. dnd-kit draws the node, and the board does
                  // NOT call `startTouchDragPreview`: this ghost already follows the pointer (a second one would read double),
                  // and the board is dragged from the KEYBOARD too, where the event has no `clientX`/`clientY` and a node placed
                  // by them would stay at 0,0. Same choice as `Sidebar/PinnedTile(s)`. Beside the title it says the column it
                  // left (and the project, on the general board) and the priority and label badges: see `dragPreview` above.
                  <div
                    data-drag-preview=""
                    className="w-64 rounded-md border border-app-border bg-surface p-2.5 text-body-lg leading-5 text-app-text shadow-xl"
                  >
                    <div className="flex items-start gap-2">
                      <span className={`mt-1 h-2 w-2 shrink-0 rounded-full ${PRIORITY_DOT[activeTask.priority] ?? PRIORITY_DOT[2]}`} />
                      <div className="min-w-0 flex-1">
                        <div className="leading-snug">{activeTask.text}</div>
                        {dragPreview.subtitle && (
                          <div className="mt-1 truncate text-mini text-app-text-muted">{dragPreview.subtitle}</div>
                        )}
                        {dragPreview.badges.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1">
                            {dragPreview.badges.map((b) => (
                              <span key={b} className="rounded bg-black/5 dark:bg-white/10 px-1.5 py-0.5 text-mini text-app-text-secondary">{b}</span>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                ) : null}
              </DragOverlay>,
              document.body,
            )}
          </DndContext>
          </>}
          {/* New-task composer, anchored to the board AREA. ALWAYS mounted: what is written in it survives a look elsewhere. It
              only hides under something that really covers it: a field open in a column or, below lg, the task drawer. */}
          <FloatingTaskComposer
            projectId={projectId}
            global={mode === 'all'}
            onCreated={onCreatedHere}
            onError={setError}
            hidden={typingElsewhere || (mode === 'all' && planVisible)}
            hiddenBelowLg={!!selected || openGoal !== null || proposalsOpen}
            onDraft={setDraft}
            paneSettings={settings}
          />
          {/* Over the bottom of the columns area, above the composer: see `DropNotice`. */}
          {dropNotice && <DropNotice text={dropNotice} onDone={clearDropNotice} />}
        </div>
        {orchestratorTopic && orchestrator && (
          <OrchestratorDrawer
            topic={orchestratorTopic}
            onClose={closeOrchestrator}
            onPopOut={popOutOrchestrator}
          >
            {orchestrator.render({ topic: orchestratorTopic })}
          </OrchestratorDrawer>
        )}
        {/* Stays mounted under the task drawer: back from a card, the goal is as it was left. */}
        <Suspense fallback={null}>
        {proposalsOpen && openGoal === null && (
          <Suspense fallback={null}>
            <TriagePanel
              triage={triage} versions={goals} hidden={!!drawerTask} onClose={() => setProposalsOpen(false)} onOpenTask={openTask}
              projectName={mode === 'all' ? (id) => planTree?.projects.find((p) => p.projectId === id)?.name : undefined}
            />
          </Suspense>
        )}
        {openGoal === 'new' && (
          <NewGoalPanel
            tree={planTree} projectId={mode === 'all' ? undefined : projectId} actions={goalActions} hidden={!!drawerTask}
            onClose={closeGoal} onCreated={(key) => setOpenGoal({ key })}
          />
        )}
        {shownGoal && (
          <GoalPanel
            key={shownGoal.key} goal={shownGoal} versions={goals} tasksById={tasksById} forecast={forecasts.get(shownGoal.key)} tree={planTree} actions={goalActions}
            hidden={!!drawerTask} onClose={closeGoal} onOpenTask={openTask}
            onMessage={onMessage} onRenamed={(key) => setOpenGoal({ key })} onRetry={() => void readForecasts()}
          />
        )}
        </Suspense>
        {drawerTask && (
          <TaskDetail
            key={drawerTask.id} /* fresh edit/scroll state per task (drawer navigation) */
            projectId={drawerTask.projectId}
            taskId={drawerTask.id}
            initialStatus={drawerTask.status}
            initialTitle={drawerTask.text}
            bump={taskDetailBump(drawerTask)}
            onClose={() => setSelectedId(null)}
            onChanged={refetch}
            onOpenTask={openTask}
            onOpenTopic={onOpenTopic}
            onMessage={onMessage}
            loadHistory={loadHistory}
            sessionState={resolveSession(drawerTask.assignedTopicId)}
            focusPaneId={pendingPaneId ?? undefined}
            boardTopicsRoutingDefault={cardSettings?.dispatchTopicsRouting ?? null}
            boardDispatchModel={cardSettings?.dispatchModel ?? null}
            /* Apertura automatica nel workspace: SOLO dalla board globale, che
               è una superficie a sé. Dentro una finestra di progetto la board è
               una pane di quella stessa finestra, e promuovere lì il risultato
               vorrebbe dire togliere spazio al drawer che stai leggendo — e
               rifare lo split a ogni card. Il bottone «Apri nel workspace»
               resta comunque, in entrambi i casi. */
          />
        )}
      </div>
    </div>
    </ChainChangedContext.Provider>
    </VersionContext.Provider>
    </MergedBoardsContext.Provider>
    </FoldFlightContext.Provider>
  );
}
