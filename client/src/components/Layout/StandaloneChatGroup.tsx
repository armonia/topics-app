import { UNNAMED_CHAT } from '../../../../shared/chat-name';
import { useState, useCallback, useMemo, useRef, useEffect, useLayoutEffect, lazy, Suspense, type RefObject } from 'react';
import { NavArrow, NavArrows } from '../Shared/NavArrows';
import { InboxCount, useInboxBadge } from '../Sidebar/Inbox';
import { useChatInFront } from '../../state/chatInFront';
import { useT } from '../../hooks/useT';
import { ChevronLeft, Search } from 'lucide-react';
import type { TerminalAgentType } from '../../../../shared/terminal-session-types';
import type { Topic, ChatMessage, WSMessage, UpdateTopicRequest, Pane, PaneType, PanelTab, CompactionMarker } from '../../types';
import type { GestureOptions } from '../../lib/shell/personGesture';
import { useTopics, useTerminalSessions } from '../../contexts/TopicsContext';
import { PaneTabBar } from './PaneTabBar';
import { PhoneProjectCrumb, PhoneTitle } from './PhoneTitle';
import { ChatPanel } from './ChatPanel';
import { LazyPane } from './LazyPane';
import { useShallow } from 'zustand/react/shallow';
import { usePaneStore } from '../../state/pane/store';
import { ProjectToolPane } from './ProjectToolPane';
import { ReattachButton } from './ReattachButton';
import { isStrayProjectPane } from '../../lib/projectPanes';
import { lazyWarm } from '../../lib/lazyWarm';
import { loadBoard, loadAgents, loadChannel, loadSystem, loadAccountQuotas, loadFeatures, loadHomeFile, loadHomeFiles, loadDashboard, loadMachineProcesses, loadProfile, loadSettings, loadTerminal } from '../../state/pane/panePreload';
import { SidebarToggleButton } from '../Shared/SidebarToggleButton';
import { AgentsPhoneBell, AgentsPhoneGlyph } from '../Sidebar/AgentsRow';
import { DND_TYPES, STANDALONE_SCOPE, dragMatchesScope } from '../../lib/dndTypes';
import { CHROME_BAR, CHROME_BAR_H_VAR, CHROME_BAR_PHONE, CHROME_BAR_PHONE_STYLE, CHROME_BAR_SIDE, CHROME_BAR_SIDE_STYLE, CHROME_ROW_ACTION_RESERVE_LEFT, CHROME_ROW_TAB_RESERVE_LEFT, ROW_ACTION_BOX, ROW_INSET, STRIP_TOGGLE_SURFACE, TAB_BUTTON, TAB_GAP_CLASS, tabButton } from '../../lib/selectionStyles';
import { PressArea } from '../../ui/primitives/Bare';
import { usePhoneSettingsPlace } from '../../state/phoneSettingsPlace';
import { CONTENT_CHROME_INSET_PROPERTY } from '../../lib/shell/windowControlsGeometry';
import { isUtilityPanelId, parseUtilityPanelType } from './UtilityPanel';
import { utilityPanelName, utilityPanelSubject } from '../../state/pane/adapters/utilityPanelId';
import {
  PANE_CONFIG,
  getAddableTypesForScope,
  isProjectPaneId,
  isBrowserPaneId,
  isTerminalPaneId,
  getTerminalSessionFromPaneId,
  getProjectPathFromPaneId,
  getBrowserContextFromPaneId,
  isDraftPaneId,
  pinKeyFromPaneId,
} from '../../state/pane/adapters';
import { persistBrowserPaneUrl, persistBrowserPaneTitle, setBrowserPaneUserTitle, useBrowserPaneFacts } from '../../state/pane/browserPaneUrl';
import { TERMINAL_AGENT_LABELS, normalizeTerminalAgent } from '../../lib/terminalAgents';
import { useTabNotifications } from '../../hooks/useTabNotifications';
import { useClaudeSkipPermissions } from '../../hooks/useClaudePrefs';
import { orchestratorSessionsApi } from '../../lib/api';
import { ProjectWindowPane } from './ProjectWindow';
import { hashToColor } from './projectColors';
import { getProjectLabel, useProjectNames } from '../../lib/projectLabel';
import { usePaneOrdering } from './hooks/usePaneOrdering';
import { useActivePaneState } from './hooks/useActivePaneState';
import { usePaneResidency } from './hooks/usePaneResidency';
import { PaneAliveContext, usePaneAlive } from '../../state/paneLiveness';
import { usePaneLifecycle } from './hooks/usePaneLifecycle';
import { resolveStandaloneCrossGroupDrop } from './standaloneDrop';
import { primaryFromSoloCellKey } from './soloCells';
import { canSplitPane, standaloneSplitSurface } from './splitRules';
import { paneCellBg, paneCellTopInset } from '../../lib/paneCellBg';
import { FindPaneContext, openFind, useHasFinder } from '../../state/findRegistry';
import { PaneKeepAlive } from './PaneKeepAlive';
import { PaneEventLevel, StagedPane } from './PaneStage';
import type { ZoomScope } from './zoomScope';
import { TitleCommandsSlot } from './titleCommandsSlot';
import { CellHeaderCommands } from './CellHeader';
import { FOCUSED_CELL_EDGE } from './cellTitleDrag';
import { paneShellOrder } from './paneShellOrder';
import { conversationViewKey } from '../../state/composerHandoff';
import { useRefMirror } from '../../hooks/useRefMirror';
import { DRAG_REGION, NO_DRAG_REGION } from '../../lib/shell/dragRegion';
import { isTauri } from '../../lib/shell';
import { currentWindowLabel } from '../../lib/shell/tauri';
import type { SendMessageOptions } from '@/hooks/useChat';
import { SubjectInFront, useSeenFocusedPane } from '../../state/paneSeen';
import { topicSubject } from '../../../../shared/attention';
import { BrowserIsland } from '../Browser/BrowserIsland';
import { BrowserPanel } from '../Browser/BrowserPanel';

// `lazyWarm`, not `lazy`, for the pane bodies: their chunks are asked for at
// boot from the local pane-store snapshot (`state/pane/panePreload`), and a
// warm chunk renders in the same pass as the group, with no spinner.
/** The title with the tabs at the side: the tab of the pane in front, whose
 *  fill shows under the pointer. The padding stays at rest, so the name does
 *  not move when the fill comes. */
/** The title row's tab adds nothing: its row in the column does that. */
const NO_PANE_TYPES: never[] = [];
/** One tab alone has nowhere to move to. */
const noReorder = () => {};

const SingleTerminalPane = lazyWarm(loadTerminal, (m) => m.SingleTerminalPane);

const TopicSettingsModal = lazy(() => import('../Modals/TopicSettingsModal').then(m => ({ default: m.TopicSettingsModal })));
const DashboardPane = lazyWarm(loadDashboard, (m) => m.DashboardPane);
const KanbanBoardPane = lazyWarm(loadBoard, (m) => m.KanbanBoardPane);
// `lazyWarm` like the four above, and for the same reason: these two were the
// only pane bodies left on a bare `lazy()`, so the fallback was committed on
// every first mount even with the chunk in cache. Their loaders keep the
// destructured `await` form (`panePreload`), which is what stops knip from
// going blind on the module (`check:deadcode-blindspots`).
const ProfilePane = lazyWarm(loadProfile, (m) => m.ProfilePane);
const MachineProcessesPane = lazyWarm(loadMachineProcesses, (m) => m.MachineProcessesPane);
const AccountQuotasPane = lazyWarm(loadAccountQuotas, (m) => m.AccountQuotasPane);
const AgentsPane = lazyWarm(loadAgents, (m) => m.AgentsPane);
const ChannelPane = lazyWarm(loadChannel, (m) => m.ChannelPane);
const AUTOMATIONS_PLACE = { view: 'automations' } as const;
const SystemPane = lazyWarm(loadSystem, (m) => m.SystemPane);
const SettingsPane = lazyWarm(loadSettings, (m) => m.SettingsPane);
const FeaturesPane = lazyWarm(loadFeatures, (m) => m.FeaturesPane);
const HomeFilesPane = lazyWarm(loadHomeFiles, (m) => m.HomeFilesPane);
const HomeFilePane = lazyWarm(loadHomeFile, (m) => m.HomeFilePane);

interface StandaloneChatGroupProps {
  topicIds: string[];
  focusedPanelId: string | null;
  onFocusPanel: (topicId: string) => void;
  onClosePanel: (topicId: string, onCommit?: () => void) => void;
  /** Optional bypass-the-countdown close, plumbed to PaneTabBar's
   *  right-click "Close now" entry. Falls back to onClosePanel. */
  onClosePanelImmediate?: (topicId: string) => void;
  // Chat props pass-through
  getSessionMessages: (sk: string) => ChatMessage[];
  getCompactionMarkers?: (sk: string) => CompactionMarker[];
  isSessionLoading: (sk: string) => boolean;
  isSessionStreaming: (sk: string) => boolean;
  wasSessionStopped: (sk: string) => boolean;
  sendMessage: (sk: string, content: string, options?: SendMessageOptions) => Promise<boolean>;
  editMessage?: (sk: string, messageId: string, newContent: string) => Promise<boolean>;
  regenerateMessage?: (sk: string, messageId: string) => Promise<boolean>;
  deleteMessage?: (sk: string, messageId: string) => Promise<boolean>;
  switchBranch?: (sk: string, messageId: string, branchIndex: number) => Promise<boolean>;
  loadHistory: (sk: string) => Promise<boolean>;
  chatError: Record<string, string | null>;
  sendWS: (msg: WSMessage) => void;
  onWSMessage: (handler: (msg: WSMessage) => void) => () => void;
  onUpdateTopic: (id: string, data: UpdateTopicRequest, options?: GestureOptions) => Promise<Topic | null>;
  onToggleSidebar?: () => void;
  /**
   * IL TELEFONO NON DISEGNA LA STRISCIA DELLE TAB.
   *
   * Sotto i 768px la colonna dei topic è a schermo intero ed è GIÀ l'elenco
   * delle superfici aperte: chat, terminali, browser, board, progetti. Una
   * seconda copia di quell'elenco in cima allo schermo non aggiunge una
   * destinazione, ripete quelle che ci sono già e si porta via 46px di altezza
   * su un'area di lettura alta 844 (chi usa la app, dalla PWA: «da mobile la barra
   * delle tab in alto non serve, c'è già la lista delle tab»).
   *
   * Resta la RIGA, non la striscia: il nome della superficie che hai davanti
   * (senza il quale, con una pane sola a schermo, non sapresti dire quale) e
   * il comando che riapre la lista, che è l'unico della riga a non avere un
   * gemello nella fila in basso — il «+» invece ce l'ha (`MobileChromeBar`),
   * quindi qui sparisce insieme alle tab.
   *
   * Lo decide chi ci sta SOPRA e non `useMobile()`: il predicato che conta è
   * quello con cui `PanelGrid` sceglie il suo render (`innerWidth < 768`), e
   * due predicati diversi per la stessa domanda sono due predicati che prima o
   * poi divergono — su un tablet toccabile a 900px `useMobile().isMobile` dice
   * sì mentre la griglia splitta ancora, e la striscia sparirebbe da una
   * superficie che ha davvero due riquadri affiancati da distinguere.
   */
  mobile?: boolean;
  /**
   * The strip of tabs is drawn on top (desktop). Off when the sidebar column
   * holds the tabs (`lib/tabsPlacement.ts`): the row keeps the name of the
   * surface in front, the same row the phone draws.
   */
  tabStrip?: boolean;
  panelInitialTab?: Record<string, PanelTab>;
  onPanelInitialTabConsumed?: (topicId: string) => void;
  // App-level quick-create. May resolve to the new DRAFT pane id (string) —
  // a split cell uses it to re-target the pane into itself (see the wrapper
  // around PaneTabBar's onNewChat below).
  onNewChat?: () => void | Promise<unknown>;
  stopSession: (sessionKey: string) => Promise<boolean>;
  // Pending pane request for project tabs
  pendingProjectPane?: { projectPath: string; type: import('../../types').PaneType; terminalSessionId?: string; terminalType?: TerminalAgentType; nearPaneId?: string } | null;
  onPendingProjectPaneConsumed?: () => void;
  // Create new chat in a project (optional groupId = the tab bar clicked)
  onNewChatInProject?: (projectPath: string, groupId?: string, opts?: { companion?: boolean }) => void;
  // Pending focus for project tabs (navigate to a topic inside a project)
  pendingProjectFocus?: { projectPath: string; topicId: string; targetGroupId?: string; preview?: boolean } | null;
  onPendingProjectFocusConsumed?: () => void;
  // Report which topic is active inside the focused project
  onProjectActiveTopicChange?: (projectPath: string, topicId: string | null) => void;
  // Report all open pane IDs inside each project (for sidebar filtering)
  onProjectOpenPanesChange?: (projectPath: string, paneIds: string[]) => void;
  // Create a new terminal (delegates to App). Returns the new pane id so the
  // "+" on a split cell's tab bar can re-target the pane into that cell.
  onCreateTerminal?: (type: TerminalAgentType, skipPermissions?: boolean) => void | Promise<string | null>;
  // Report whether this group has utility panes (browser/terminal)
  onUtilityPaneChange?: (has: boolean) => void;
  // Pending browser pane request (from sidebar) — contextId or null
  pendingBrowserPane?: string | null;
  onPendingBrowserPaneConsumed?: () => void;
  // Report open browser context IDs to parent
  onOpenBrowserContextIds?: (ids: string[]) => void;
  // Draft chat support
  promoteDraft?: (draftId: string, firstMessage: string, options?: SendMessageOptions) => Promise<void>;
  draftMeta?: Record<string, { projectPath?: string }>;
  // Split a pane into its own grid cell (right or down)
  onSplitPane?: (topicId: string, direction: 'right' | 'down') => void;
  // "Reimposta pannelli" — flatten the surrounding grid back to one row of
  // equal cells. Passed through to PaneTabBar's context menu; undefined when
  // the grid is already flat (PanelGrid hides the entry).
  onResetLayout?: () => void;
  // Only the main standalone group should persist panel order (solo groups skip)
  persistOrder?: boolean;
  // Grid item key — used as groupId in PaneTabBar for cross-group DnD detection.
  // "standalone" for the main group, "solo:<topicId>" for split-out groups.
  gridItemKey?: string;
  // Unsolo: merge a solo topic back into the main group
  onUnsolo?: (topicId: string) => void;
  // Accept a solo topic drop (main group only) — unsolos the dropped topic
  onAcceptSoloDrop?: (topicId: string) => void;
  // Merge a dropped tab INTO this split cell (multi-tab column). `targetPrimary`
  // is this cell's primary topic id; `insertIdx` is the tab slot the drop
  // indicators promised (omitted = append). Enables "drop a tab into a
  // populated cell".
  onMergeIntoCell?: (topicId: string, targetPrimary: string, insertIdx?: number) => void;
  // Persist a tab reorder upstream (main pool only — PanelGrid merges the
  // pool's order back into App.openPanels so it survives reload).
  onPersistReorder?: (newPaneIds: string[]) => void;
  // Sidebar "Fissati" pin toggle + state for a tab's subject (chat topicId or
  // `terminal:<sessionId>`). Forwarded to PaneTabBar's context menu so a tab
  // can be pinned/unpinned like its sidebar row. App-level only.
  onToggleFissato?: (pinKey: string) => void;
  isFissato?: (pinKey: string) => boolean;
  /** View setting: a pinned tab can be closed. Off (the default) its tab has
   *  no close command, the same rule the close funnel applies. */
  pinnedClosable?: boolean;
  /**
   * DOES THIS CELL OCCUPY A RECTANGLE IN THE LAYOUT? Defaults to `true`,
   * because a surface mounted outside a grid has one by definition.
   *
   * It is an axis SEPARATE from residency, and the difference is not cosmetic:
   * `visibleKeys` goes on reading `surfaceAlive` ON ITS OWN, because that list
   * is the floor of the residency cap and zeroing it here would unmount the
   * collapsed cells after a few seconds — leaving the zoom would find cells to
   * rebuild. The signal therefore goes down to the ONE layer that keeps panes
   * alive, where it means «suspend whatever measures», never «unmount».
   */
  hasBox?: boolean;
  /**
   * Zoom the cell that hosts `paneId`, or leave the zoom. `scope` is what the
   * GESTURE asked for: degradation is resolved by `resolveEntryScope`,
   * upstream, and nothing is recomputed here. Passed on to `PaneTabBar` as they
   * are.
   */
  onToggleZoom?: (paneId: string, scope: ZoomScope) => void;
  /** The surface offers the command: more than one live cell, plus the 768px
   *  gate. Structural and surface-wide — decided by whoever owns the cells. */
  canZoom?: boolean;
  /** The zoom is open on this surface. */
  isZoomed?: boolean;
}

type SendMessage = StandaloneChatGroupProps['sendMessage'];

/** A draft has no topic on the server to update yet. */
const ignoreTopicUpdate = async (): Promise<null> => null;

/**
 * One stable `sendMessage` per pane. Built at module level because a closure
 * born inside the component shares its render's context, which holds the whole
 * `topics` map: the chat's memoized callbacks then retained one old map each.
 */
function createPaneSenders(latest: RefObject<{
  pinnedIds: ReadonlySet<string>;
  pin: (paneId: string) => void;
  promoteDraft: StandaloneChatGroupProps['promoteDraft'];
  sendMessage: SendMessage;
}>): (paneId: string) => SendMessage {
  const senders = new Map<string, SendMessage>();
  return (paneId) => {
    let send = senders.get(paneId);
    if (!send) {
      send = async (sk, content, options) => {
        const { pinnedIds, pin, promoteDraft, sendMessage } = latest.current;
        if (isDraftPaneId(paneId)) {
          await promoteDraft?.(paneId, content, options);
          return true;
        }
        // Writing in a preview pane keeps it.
        if (!pinnedIds.has(paneId)) pin(paneId);
        return sendMessage(sk, content, options);
      };
      senders.set(paneId, send);
    }
    return send;
  };
}

export function StandaloneChatGroup({
  topicIds, focusedPanelId,
  onFocusPanel, onClosePanel, onClosePanelImmediate,
  getSessionMessages, getCompactionMarkers, isSessionLoading, isSessionStreaming, wasSessionStopped,
  sendMessage, editMessage, regenerateMessage, deleteMessage, switchBranch, loadHistory, chatError, sendWS, onWSMessage, onUpdateTopic,
  onToggleSidebar, mobile = false, tabStrip = true, panelInitialTab, onPanelInitialTabConsumed,
  onNewChat, stopSession,
  pendingProjectPane, onPendingProjectPaneConsumed,
  onNewChatInProject, pendingProjectFocus, onPendingProjectFocusConsumed,
  onProjectActiveTopicChange, onProjectOpenPanesChange,
  onCreateTerminal,
  onUtilityPaneChange,
  pendingBrowserPane, onPendingBrowserPaneConsumed,
  onOpenBrowserContextIds,
  promoteDraft, draftMeta: _draftMeta,
  onSplitPane,
  onResetLayout,
  persistOrder = true,
  gridItemKey = 'standalone',
  onUnsolo, onAcceptSoloDrop, onMergeIntoCell, onPersistReorder,
  onToggleFissato, isFissato,
  pinnedClosable = true,
  hasBox = true,
  onToggleZoom, canZoom, isZoomed,
}: StandaloneChatGroupProps) {
  const tr = useT();
  const [claudeSkipPermissions] = useClaudeSkipPermissions();
  // The title row (tabs at the side, desktop): its bar is a tab and one step
  // above and below it, 46, where the strip's bar stays 40 (CHROME_ROW_SIDE_PX).
  const titleRow = !mobile && !tabStrip;

  // Topics + terminal sessions from TopicsContext — both used to be
  // drilled here as props.
  const topics = useTopics();
  const terminalSessions = useTerminalSessions();

  // Component-local UI state.
  // Browser navigate URL (from WS) — owned here, mutated by ordering hook via callback.
  const [browserNavigateUrl, setBrowserNavigateUrl] = useState<string | null>(null);

  // Hook 1: pane ordering, pinning, preview-replacement, browser singleton,
  // WS browser:navigate, initialTab, pendingBrowserPane, utility/browser
  // reporters, and Path 4 activePaneId derivation.
  const ordering = usePaneOrdering({
    topicIds,
    persistOrder,
    onClosePanel,
    onFocusPanel,
    onWSMessage,
    pendingBrowserPane,
    onPendingBrowserPaneConsumed,
    onUtilityPaneChange,
    onOpenBrowserContextIds,
    panelInitialTab,
    onPanelInitialTabConsumed,
    focusedPanelId,
    onBrowserNavigateUrl: setBrowserNavigateUrl,
  });
  const { validatedOrderedIds, effectivePinnedIds, activePaneId } = ordering.derived;
  const sendRef = useRefMirror({ pinnedIds: effectivePinnedIds, pin: ordering.ops.pin, promoteDraft, sendMessage });
  const [senderFor] = useState(() => createPaneSenders(sendRef));
  // No pane focused (a new device, after a drop): the tab bar below still draws
  // this group's active tab as focused, so that pane is the one in front and
  // gets the seen dwell (App's `useSeenFocusedPane` has no focus to read). A
  // cell with no box is not drawn at all.
  useSeenFocusedPane(!focusedPanelId && hasBox ? activePaneId : null);

  // Terminal pane labels derived from server sessions. Fall back to the
  // agent-specific label (Shell / Claude Code / Codex) when the roster carries
  // no name yet — the SAME expression the project window uses (useProjectLayout),
  // so a session with no name reads identically in both tab bars (was a generic
  // "Terminal" here vs the agent label there).
  const terminalLabels = useMemo(() => {
    const map: Record<string, string> = {};
    for (const s of terminalSessions) {
      map[`terminal:${s.id}`] = s.name || TERMINAL_AGENT_LABELS[normalizeTerminalAgent(s.type)];
    }
    return map;
  }, [terminalSessions]);

  // Hook 3: pure derivations from validatedOrderedIds + activePaneId + topics.
  const active = useActivePaneState({
    validatedOrderedIds,
    activePaneId,
    topics,
  });
  const {
    // Per-pane type flags are consumed inside `renderPaneBody` directly off
    // pane.id (so hidden panes get the right body too). The active-* flags that
    // the old whole-group early-return checked are gone — a broken active pane
    // now degrades to an error body instead of blanking the group, so those
    // flags are no longer needed here. We keep `activeTopic` (context ring),
    // plus draftTopics + browserContextId for the chat / browser branches.
    activeTopic, browserContextId,
    draftTopics,
  } = active;

  // A browser tab is labelled from the store's url and page title, which move
  // with every navigation. This map rebuilds panes from ids, so those two are
  // SUBSCRIBED here rather than sampled with `getState()` inside the memo: read
  // that way they were as fresh as the render that happened to rebuild the
  // list, and after a navigation the tab kept the previous address (see
  // `useBrowserPaneFacts`).
  //
  // THE FACTS TRAVEL RAW. Until 2026-09-06 this collapsed them here, into
  // `title || tryHostname(url) || 'Browser'`, and that collapse decided the
  // label before the one function whose job it is ever saw the pane: a page
  // with no title reached `browserTabLabel` already renamed to "127.0.0.1",
  // which is strictly less than the address it was supposed to fall back to,
  // and a blank pane arrived as "Browser" so "New tab" could never be reached.
  // `titleSource` was not carried at all, so a DECIDED name was
  // indistinguishable from a page title. The chain now lives in one place.
  const browserPaneIds = useMemo(() => validatedOrderedIds.filter(isBrowserPaneId), [validatedOrderedIds]);
  const browserFacts = useBrowserPaneFacts(browserPaneIds);

  // A project's own tabs that live in this window (WINDOW-06).
  const toolPanes = usePaneStore(useShallow((s) => validatedOrderedIds.map((id) => {
    const p = s.panes[id];
    return isStrayProjectPane(p) && p.type !== 'browser' && p.type !== 'terminal' ? p : null;
  })));

  const projectNames = useProjectNames();

  // Build Pane[] for PaneTabBar (mix of chat topics, utility panes, project panes, browser panes, and terminal panes)
  const panes: Pane[] = useMemo(() => {
    void projectNames;
    return validatedOrderedIds.map(id => {
      const isPreview = !effectivePinnedIds.has(id);
      if (isBrowserPaneId(id)) {
        const facts = browserFacts.get(id);
        const bUrl = facts?.url;
        return {
          id,
          type: 'browser' as PaneType,
          title: facts?.title,
          titleSource: facts?.titleSource,
          preview: false,
          // Seed the persisted URL from the store so renderPaneBody passes it
          // as initialUrl → the tab reopens to its page after a restart instead
          // of about:blank. (This map reconstructs panes from ids, so without
          // this the url never reaches the render.)
          url: bUrl,
        };
      }
      if (isTerminalPaneId(id)) {
        return {
          id,
          type: 'terminal' as PaneType,
          title: terminalLabels[id] || 'Terminal',
          preview: false,
        };
      }
      if (isProjectPaneId(id)) {
        const projectPath = getProjectPathFromPaneId(id)!;
        return {
          id,
          type: 'project' as PaneType,
          // Without projectPath on the pane, PaneTabBar gates out the
          // project-level tab indicators (streaming spinner + notification
          // rollup badge) — they'd only render on the sidebar, which uses the
          // raw path. Set it so the project TAB matches the row.
          projectPath,
          title: getProjectLabel(projectPath),
          preview: false, // project panes are always pinned
          color: hashToColor(projectPath),
        };
      }
      if (isUtilityPanelId(id)) {
        const utilType = parseUtilityPanelType(id);
        const paneType = (utilType || 'board') as PaneType;
        const config = PANE_CONFIG[paneType];
        return {
          id,
          type: paneType,
          title: utilityPanelName(id, config?.label || 'Panel'),
          preview: isPreview,
        };
      }
      const tool = toolPanes[validatedOrderedIds.indexOf(id)];
      if (tool) return { ...tool, title: tool.title || PANE_CONFIG[tool.type]?.label || '', preview: false };
      if (isDraftPaneId(id)) {
        return {
          id,
          type: 'chat' as PaneType,
          // Born of a new tab it keeps that tab's key, which its topic takes too.
          stableKey: conversationViewKey(id),
          title: UNNAMED_CHAT,
          preview: false,
        };
      }
      return {
        id,
        type: 'chat' as PaneType,
        topicId: id,
        // A chat promoted from a draft keeps the draft's key: its shell, and the
        // body mounted in it, are the ones already on screen, and the first
        // send must not rebuild them (`composerHandoff.ts`).
        stableKey: conversationViewKey(id),
        // One placeholder for an as-yet-unnamed chat everywhere ("New Chat" —
        // the server's own default topic name), so a loading/draft tab never
        // flips between "Chat" and "New Chat" across surfaces.
        title: topics[id]?.name || UNNAMED_CHAT,
        preview: isPreview,
      };
    });
  }, [validatedOrderedIds, topics, effectivePinnedIds, terminalLabels, browserFacts, toolPanes, projectNames]);

  const surfaceInFront = panes.find((p) => p.id === activePaneId);
  // On a section of the Settings the row's one arrow goes back to their index.
  const settingsBack = usePhoneSettingsPlace((s) => (surfaceInFront?.type === 'settings' ? s.place?.back : undefined));
  // The Agents page carries its glyph and the bell in the phone's header (HUBBR-14).
  const agentsInFront = !!activePaneId && isUtilityPanelId(activePaneId) && ['agents', 'automations'].includes(parseUtilityPanelType(activePaneId) ?? '');
  // Build tab notification badge map from context. Project tabs inherit their
  // children's badges via the central rollup (getProjectBadgeCount); other
  // panes use their own badge.
  const { getBadgeCount, getProjectBadgeCount } = useTabNotifications();
  const tabNotifications = useMemo(() => {
    const map = new Map<string, number>();
    // «La stai guardando» = attiva E in un gruppo che ha il fuoco: la stessa
    // espressione che `PaneTabBar` riceve come `groupIsFocused` e con cui decide
    // di sopprimere il badge. Passare la sola `pane.id === activePaneId` faceva
    // scattare la scorciatoia di `getBadgeCount` (solo attenzione Claude, senza
    // unread) anche su una superficie che non hai davanti.
    const groupFocused = !focusedPanelId || validatedOrderedIds.includes(focusedPanelId);
    for (const pane of panes) {
      const count =
        pane.type === 'project' && pane.projectPath
          ? getProjectBadgeCount(pane.projectPath)
          : getBadgeCount(pane.id, pane.topicId, pane.id === activePaneId && groupFocused);
      if (count > 0) map.set(pane.id, count);
    }
    return map;
  }, [panes, getBadgeCount, getProjectBadgeCount, activePaneId, validatedOrderedIds, focusedPanelId]);

  // Keep-alive: le pane visitate restano montate attraverso gli switch di tab,
  // così non si perdono scroll, cache di cronologia, buffer del terminale,
  // bozze e tool call espansi. Solo l'attiva è visibile (display:flex; le altre
  // sono display:none e fuori dal layout).
  //
  // Quanto a lungo restano montate lo decide il REGISTRO DI RESIDENZA
  // (`state/pane/residency/`), non più un `Set` locale che cresceva a ogni
  // visita e si svuotava solo alla chiusura della pane. Il tetto è globale al
  // renderer: questa superficie è una delle tante che vi si registrano.
  //
  // Le chiavi sono `stableKey ?? id`, così PANE_ID_REMAP (promozione bozza →
  // topic vero, che cambia l'`id` e conserva lo `stableKey`) non forza un
  // remount del sottoalbero.
  const stableKeyOf = useCallback((p: Pane) => p.stableKey ?? p.id, []);
  // Vedi la nota gemella in `GroupLayout`: una superficie NASCOSTA non ha pane
  // visibili, e dichiararne una come tale la renderebbe pavimento — cioe'
  // esente dal tetto — per sempre.
  const surfaceAlive = usePaneAlive();
  const visibleKeys = useMemo(() => {
    if (!surfaceAlive) return [];
    const p = activePaneId ? panes.find((q) => q.id === activePaneId) : undefined;
    return p ? [stableKeyOf(p)] : [];
  }, [surfaceAlive, panes, activePaneId, stableKeyOf]);
  const isResidentPane = usePaneResidency(panes, visibleKeys);

  // La pane attiva entra comunque, anche se il registro non l'ha ancora
  // ammessa: la registrazione avviene in un effetto, che gira DOPO il render,
  // quindi il primo frame dopo un'attivazione mostrerebbe il vuoto.
  const visitedPanes = useMemo(
    () => panes.filter((p) => isResidentPane(p) || p.id === activePaneId),
    [panes, isResidentPane, activePaneId],
  );

  // Hook 2: action handlers (browser singleton, close, split, settings, etc.)
  // `onMergeIntoCell` lets handleAddPane route a pane created from THIS split
  // cell's "+" into the cell itself instead of the main standalone pool.
  const lifecycle = usePaneLifecycle({
    ordering, active,
    topics, topicIds, gridItemKey,
    onClosePanel, onFocusPanel,
    onSplitPane, onUnsolo,
    onCreateTerminal, onMergeIntoCell, onPersistReorder, claudeSkipPermissions,
    stopSession,
    frontOnlyOnTop: !mobile && !tabStrip,
  });
  const { settingsTopicId, setSettingsTopicId } = lifecycle;
  const {
    handleReorderPanes, handlePinPane, handleAddPane, handleClosePane,
    handleStopStreaming, handleSettings, handlePopOut, handlePopOutGroup,
    handleSplitRight, handleSplitDown, handleDetach, handleUnsolo,
    handleCloseOthers,
  } = lifecycle.handlers;

  // ⌘W on a terminal tab of this group closes it the way its × does: the stop
  // confirm for a working sub-agent, the countdown, the PTY retired at commit.
  // The App fallback closed it on the spot, asked nothing and left the process
  // running behind a tab that was gone.
  const closePaneRef = useRef(handleClosePane);
  const ownIdsRef = useRef(validatedOrderedIds);
  useLayoutEffect(() => {
    closePaneRef.current = handleClosePane;
    ownIdsRef.current = validatedOrderedIds;
  });
  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent<{ panelId?: string }>;
      const id = ce.detail?.panelId;
      if (ce.defaultPrevented || !id || !isTerminalPaneId(id) || !ownIdsRef.current.includes(id)) return;
      ce.preventDefault();
      closePaneRef.current(id);
    };
    window.addEventListener('close-focused-pane', handler);
    return () => window.removeEventListener('close-focused-pane', handler);
  }, []);

  // Inside a split the title of a cell with the tabs at the side says which
  // cell has the focus and drags like the tab in front (SPLIT-03): the grid
  // hands `onResetLayout` only while it is split.
  const inSplit = !mobile && !tabStrip && !!onResetLayout;
  // With the tabs at the side the title IS the tab of the pane in front (25/11),
  // the real one (`renderTabBar(true)`): under the pointer it takes the tab's
  // fill, it drags into a split, and everything a tab shows comes with it. A
  // project's window draws no bar of its own then, and its commands sit on
  // this row (`titleSlot`).
  // The phone too (08/12): there the project window drew its own strip of tabs
  // with a "+", the desktop's top-tabs grammar on a screen that has none. Its
  // panes are reached from the column, as with the tabs at the side, and its
  // commands sit on the title row.
  const projectInTitle = (mobile || !tabStrip) && !!surfaceInFront && isProjectPaneId(surfaceInFront.id);
  const [titleSlot, setTitleSlot] = useState<HTMLDivElement | null>(null);
  const [pageCommandsSlot, setPageCommandsSlot] = useState<HTMLDivElement | null>(null);
  // Inside the project the pane in front puts ITS tab on this row, and the
  // project's becomes the level before it (LAYOUT-TITLE-02): the window draws
  // it into `titleTabSlot` and says so through `setProjectTitleTaken`.
  const [titleTabSlot, setTitleTabSlot] = useState<HTMLDivElement | null>(null);
  const [projectTitleTaken, setProjectTitleTaken] = useState(false);
  // No focused panel still means this one: it is what the person has in front.
  const groupFocused = !focusedPanelId || validatedOrderedIds.includes(focusedPanelId);
  const cellLit = inSplit && !!focusedPanelId && validatedOrderedIds.includes(focusedPanelId);
  // The room under the traffic lights, on the toggle cell only (the header below says why).
  const lightsInset = onToggleSidebar ? { paddingLeft: `var(${CONTENT_CHROME_INSET_PROPERTY}, 0px)` } : undefined;

  // Cross-group drop: accept a tab dragged from another group (solo or project).
  // When a tab is dropped onto another group's tab bar:
  // - Unsolo the dragged topic (returns to standalone)
  // - If the TARGET is also solo, unsolo it too (both merge into standalone)
  const handleCrossGroupDrop = useCallback((sourcePaneId: string, sourceGroupId: string, insertIdx: number) => {
    // All the routing/anti-collapse logic lives in the pure, unit-tested
    // resolver (standaloneDrop.ts). The handler just dispatches its decision.
    const decision = resolveStandaloneCrossGroupDrop({
      sourcePaneId,
      sourceGroupId,
      targetGroupId: gridItemKey,
      targetTopicIds: topicIds,
      canAcceptSolo: !!onAcceptSoloDrop,
      canMergeIntoCell: !!onMergeIntoCell,
      insertIdx,
    });
    switch (decision.kind) {
      case 'noop':
        return;
      case 'merge-into-cell':
        // The dragged tab joins THIS split cell at the indicated tab slot —
        // no collapse, and the drop indicator's promise is honored.
        onMergeIntoCell?.(decision.draggedTopicId, decision.targetPrimary, decision.insertIdx);
        return;
      case 'unsolo-dragged':
        // Dropped on the main pool → un-split the dragged tab back into it.
        onAcceptSoloDrop?.(decision.draggedTopicId);
        return;
    }
  }, [onAcceptSoloDrop, onMergeIntoCell, topicIds, gridItemKey]);

  // Handle drops from solo groups (cross-panel-type)
  const [panelDragOver, setPanelDragOver] = useState(false);

  const handleStandaloneDragOver = useCallback((e: React.DragEvent) => {
    if (!onAcceptSoloDrop && !onMergeIntoCell) return;
    // Accept PANEL_ID drops that also have PANE_TAB (from project tab bars or solo groups)
    if (!e.dataTransfer.types.includes(DND_TYPES.PANEL_ID)) return;
    if (!e.dataTransfer.types.includes(DND_TYPES.PANE_TAB)) return;
    // Don't accept grid item drags
    if (e.dataTransfer.types.includes(DND_TYPES.GRID_ITEM)) return;
    e.preventDefault();
    // WKWebView (Tauri) needs an explicit dropEffect or the source dragend reads
    // 'none', as if the tab had been dropped outside the app.
    e.dataTransfer.dropEffect = 'move';
    // ONE indicator, and this card owns it only when nobody else does. For a tab
    // of the GRID's own scope, PanelGrid already paints this cell's centre
    // region (and its edge regions) from a capture-phase dragover, so the ring
    // on top of it was simply the second feedback. A tab from a PROJECT window
    // is the case the grid deliberately ignores while the drop below still
    // takes it — pulling a chat out into the workspace — and there the ring is
    // the only thing that says the release will land.
    setPanelDragOver(!dragMatchesScope(e.dataTransfer.types, STANDALONE_SCOPE));
  }, [onAcceptSoloDrop, onMergeIntoCell]);

  const handleStandaloneDragLeave = useCallback(() => {
    setPanelDragOver(false);
  }, []);

  const handleStandaloneDrop = useCallback((e: React.DragEvent) => {
    const topicId = e.dataTransfer.getData(DND_TYPES.PANEL_ID);
    if (!topicId) return;
    e.preventDefault();
    e.stopPropagation();
    setPanelDragOver(false);

    // If the topic is already in this group, skip
    if (topicIds.includes(topicId)) return;

    // Dropping onto a split cell's body merges into that cell; onto the main
    // pool un-splits the dropped topic. (Mirrors the tab-bar cross-group drop.)
    if (onMergeIntoCell && gridItemKey.startsWith('solo:')) {
      onMergeIntoCell(topicId, gridItemKey.slice('solo:'.length));
      return;
    }
    if (onAcceptSoloDrop) {
      onAcceptSoloDrop(topicId);
    }
  }, [onAcceptSoloDrop, onMergeIntoCell, topicIds, gridItemKey]);

  // The Context Inspector is a popover owned by the active topic's composer
  // (`ChatInput`), which listens for this event. The header ring just fires it.
  const handleToggleContext = useCallback(() => {
    if (!activeTopic) return;
    window.dispatchEvent(new CustomEvent('chat-input:toggle-context', { detail: { topicId: activeTopic.id } }));
  }, [activeTopic]);

  // Stabile e non un arrow inline sulla board: quella prop scende su OGNI card,
  // e un'identità nuova a ogni render del gruppo (una tab che cambia, un titolo
  // che arriva) manda a vuoto il memo di tutte quante. La board di progetto
  // passa già una callback stabile (`ProjectWindow`), questa no.
  const openTopicFromBoard = useCallback((topicId: string) => {
    window.dispatchEvent(new CustomEvent('topics:open-topic', { detail: { topicId } }));
  }, []);

  // The global board does not own a second chat surface. It asks the server for
  // the durable ordinary Topic, then enters it through the same app-level panel
  // lifecycle as every other standalone chat.
  // THE COORDINATOR IS NO LONGER A TAB. `ensure` guarantees the server-owned
  // singleton and returns the ordinary Topic; the board mounts it in a drawer
  // beside its columns (`OrchestratorDrawer`). The Topic travels inside the
  // response, which closes the WebSocket race: a freshly created coordinator
  // opens immediately even while this window is reconnecting and has not yet
  // seen `topic:created`.
  const ensureGlobalOrchestrator = useCallback(() => orchestratorSessionsApi.ensureGlobal(), []);
  // The BODY of the coordinator chat. It lives here and not in the board
  // because the message-store handles (history, streaming, send, stop) live at
  // this level: the board receives one function instead of twenty props.
  const renderOrchestratorChat = useCallback((topic: Topic, paneId: string, focused: boolean) => (
    <>
      {/* The board pane has no subject of its own: the coordinator in its drawer
          is the pane in front when the board is (focused, or drawn focused with
          no pane focused), and gets the seen dwell from here. */}
      <SubjectInFront subject={focused || (!focusedPanelId && hasBox && paneId === activePaneId) ? topicSubject(topic.id) : null} />
      {/* The coordinator is not the board pane for ⌘F: the board's finds go
          to its filter, the chat's own under the topic's id. */}
      <FindPaneContext.Provider value={null}>
      <ChatPanel
        /* The LIVE projection when there is one: renaming the coordinator, or
           recolouring it, must reach the drawer without reopening it. */
        topic={topics[topic.id] ?? topic}
        isFocused={focused}
        onFocus={() => onFocusPanel(paneId)}
        getSessionMessages={getSessionMessages}
        getCompactionMarkers={getCompactionMarkers}
        isSessionLoading={isSessionLoading}
        isSessionStreaming={isSessionStreaming}
        wasSessionStopped={wasSessionStopped}
        stopSession={stopSession}
        sendMessage={sendMessage}
        editMessage={editMessage}
        regenerateMessage={regenerateMessage}
        deleteMessage={deleteMessage}
        switchBranch={switchBranch}
        loadHistory={loadHistory}
        chatError={chatError}
        sendWS={sendWS}
        onWSMessage={onWSMessage}
        onUpdateTopic={onUpdateTopic}
      />
      </FindPaneContext.Provider>
    </>
  ), [focusedPanelId, hasBox, activePaneId, topics, onFocusPanel, getSessionMessages, getCompactionMarkers, isSessionLoading, isSessionStreaming, wasSessionStopped, stopSession, sendMessage, editMessage, regenerateMessage, deleteMessage, switchBranch, loadHistory, chatError, sendWS, onWSMessage, onUpdateTopic]);

  if (validatedOrderedIds.length === 0) return null;
  // NOTE: we deliberately do NOT bail the whole group when the ACTIVE pane is
  // unrenderable (e.g. a chat whose topic no longer resolves). That old bail —
  // `if (!activeTopic && !activeIsUtility && …) return null` — took down the
  // ENTIRE window (blank screen, only the sidebar left) the moment a single
  // broken pane happened to be active. A broken pane must degrade to an error
  // BODY under a live tab strip, never abbattere la finestra: the tab bar keeps
  // rendering (you can switch away or close the tab) and `renderPaneBody`
  // returns a "Topic non trovato" fallback for the broken pane below.

  // Single source of truth — `addableScopes: ['standalone']` in PANE_CONFIG.
  // Previously this was a hardcoded ['browser', 'terminal'] with a bespoke
  // browser-singleton check; now `getAddableTypesForScope` does both via
  // `singleton` + `addableScopes` flags and the project tab bar derives
  // its list the same way (see useProjectLayout.availableTypesForGroup).
  const availableTypes: PaneType[] = (() => {
    const present = new Set<PaneType>();
    if (validatedOrderedIds.some(id => isBrowserPaneId(id))) present.add('browser');
    const types = getAddableTypesForScope('standalone', present);
    // In una finestra POP-OUT il Browser non si offre nel menu «+».
    //
    // Il difetto strutturale è risolto: `browser_open` ora riceve l'etichetta
    // della finestra e parenta la webview alla finestra ospite (get_window(&label)),
    // quindi una pane browser in un pop-out compare NEL pop-out e viene distrutta
    // con esso. Questo filtro resta come contenimento intenzionale (il pop-out è
    // un thread singolo: niente split/browser nel suo «+»), non più come workaround
    // per un bug del guscio.
    const detached = isTauri && (currentWindowLabel() ?? 'main') !== 'main';
    return detached ? types.filter((t) => t !== 'browser') : types;
  })();

  // Shared split gating (splitRules.ts) — the ONE predicate this group's
  // menu entries, usePaneLifecycle's handlers and the project surface all
  // agree on, so "Split Right/Down" is offered exactly when it works.
  const groupCanSplit = canSplitPane({
    surface: standaloneSplitSurface(gridItemKey),
    groupSize: validatedOrderedIds.length,
  });

  // Pinned tabs with no close command while pins do not close: the strip says
  // the same thing the close funnel enforces (usePanelLifecycle).
  const pinnedTabIds = pinnedClosable || !isFissato
    ? undefined
    : new Set(validatedOrderedIds.filter((id) => isFissato(pinKeyFromPaneId(id))));

  // Split-cell "+ New Chat": app-level creation appends the draft to the MAIN
  // standalone pool, so when this group is a solo cell re-target the fresh
  // draft into the cell, the same routing as terminals/browsers in
  // usePaneLifecycle.handleAddPane. For the strip's "+".
  const newChatInCell = onNewChat ? () => {
    const res = onNewChat();
    const targetPrimary = primaryFromSoloCellKey(gridItemKey);
    if (res instanceof Promise && targetPrimary && onMergeIntoCell) {
      void res.then((created) => {
        if (typeof created === 'string') onMergeIntoCell(created, targetPrimary);
      });
    }
  } : undefined;

  // Tab bar rendered inline in header
  const renameChat = (tid: string, name: string) => { void onUpdateTopic(tid, { name }); };
  const renameBrowser = (id: string, name: string) => setBrowserPaneUserTitle(id, name);
  // `title`: the tab of the surface in front alone, as the row's title (tabs at
  // the side). The same bar with the same handlers, so the title cannot lose
  // what a tab does (25/11: the archive countdown, the browser's icon and
  // commands, the loaders); it only adds nothing and moves nowhere.
  const frontIdx = surfaceInFront ? panes.indexOf(surfaceInFront) : -1;
  const renderTabBar = (title: boolean) => (
    <PaneTabBar
      asTitle={title}
      crumb={title && projectInTitle && projectTitleTaken}
      peers={panes}
      className={title ? 'flex-initial min-w-0 app-drag-region' : 'flex-1 py-1 pr-0 min-w-0 app-drag-region'}
      panes={title && surfaceInFront ? [surfaceInFront] : panes}
      activePaneId={activePaneId}
      // Nessun pannello a fuoco = questa superficie e' comunque quella che hai
      // davanti: qui il gruppo e' UNO, e `focusedPanelId` resta null finche' non
      // clicchi. Trattarlo come «non a fuoco» diceva che non stai guardando
      // niente — e da quel giudizio dipende sia il rilievo della tab attiva sia
      // la soppressione del suo badge.
      groupIsFocused={groupFocused}
      onActivate={(paneId) => {
        onFocusPanel(paneId);
      }}
      onClose={handleClosePane}
      onCloseImmediate={onClosePanelImmediate}
      onAddPane={handleAddPane}
      availableTypes={title ? NO_PANE_TYPES : availableTypes}
      groupId={gridItemKey}
      // Every top-level group (the main standalone group and any solo split
      // cells) shares the standalone scope, so tabs reorder/merge freely among
      // them but a project's tabs can't be dropped here (and vice-versa).
      dndScope={STANDALONE_SCOPE}
      // Split-cell "+ New Chat": app-level creation appends the draft to the
      // MAIN standalone pool, so when this group is a solo cell re-target the
      // fresh draft into the cell — same routing as terminals/browsers in
      // usePaneLifecycle.handleAddPane.
      onNewChat={title ? undefined : newChatInCell}
      onReorderPanes={title ? noReorder : handleReorderPanes}
      // Dropped on the title, a tab lands beside the surface in front.
      onCrossGroupDrop={onAcceptSoloDrop
        ? (title ? (paneId, fromGroup, at) => handleCrossGroupDrop(paneId, fromGroup, frontIdx + at) : handleCrossGroupDrop)
        : undefined}
      onContextRingClick={handleToggleContext}
      // Gated by the SHARED canSplitPane rule (splitRules.ts) — the same
      // predicate usePaneLifecycle's isSplittable guards the handlers with,
      // so an offered entry always works: the pool always splits (single-tab
      // auto-spawns a draft companion), a solo cell splits only when it
      // holds MORE than one tab (a member splits out into its own cell,
      // exactly like the drag path's extractToOwnCell).
      onSplitRight={onSplitPane && groupCanSplit ? handleSplitRight : undefined}
      onSplitDown={onSplitPane && groupCanSplit ? handleSplitDown : undefined}
      onToggleZoom={onToggleZoom}
      canZoom={canZoom}
      isZoomed={isZoomed}
      onResetLayout={onResetLayout}
      // Spazi: every top-level (app-level) group offers "Sposta nello
      // Spazio →" — project-inner tab bars never pass this.
      canMoveToSpace
      onCloseOthers={handleCloseOthers}
      onSettings={handleSettings}
      onPopOut={handlePopOut}
      // "Stacca il gruppo": pop ALL the group's chat topics out into ONE window.
      onPopOutGroup={() => handlePopOutGroup(panes.filter(p => p.type === 'chat' && p.topicId).map(p => p.topicId!))}
      // Tab-level rename parity with terminals: chat tabs go through the
      // canonical topic-update path (optimistic + persisted + broadcast);
      // browser tabs pin pane.title (titleSource='user') so the page-title
      // poll stops overwriting the chosen name.
      onRenameChat={renameChat}
      onRenameBrowser={renameBrowser}
      // 'Detach' = split OUT into an own cell (pool tabs). A solo cell's tab
      // instead offers 'Riporta nel gruppo' (onReattach → unsolo) — the two
      // used to share one 'Detach' label with opposite semantics.
      onDetach={handleUnsolo ? undefined : (onSplitPane && groupCanSplit ? handleDetach : undefined)}
      onReattach={handleUnsolo}
      onStopStreaming={handleStopStreaming}
      onPinPane={handlePinPane}
      onToggleFissato={onToggleFissato}
      isFissato={isFissato}
      nonClosablePaneIds={pinnedTabIds}
      tabNotifications={tabNotifications}
      hasLeftOverlay={!title && !!onToggleSidebar}
    />
  );

  const settingsTopic = settingsTopicId ? topics[settingsTopicId] : null;

  // Renders the BODY of a single pane (no header — the header lives once
  // at the top of the standalone group). All visited panes render their
  // body simultaneously so their React state survives tab switches; only
  // the active body is visible (display:flex), the others are
  // display:none and out of layout. `isPaneActive` lets us thread per-
  // pane focus / browser-navigate-url props without leaking transient
  // signals into hidden siblings.
  const renderPaneBody = (pane: Pane, isPaneActive: boolean): React.ReactNode => {
    const paneId = pane.id;
    if (isTerminalPaneId(paneId)) {
      const sessionId = getTerminalSessionFromPaneId(paneId);
      if (!sessionId) return null;
      return (
        <LazyPane>
          <SingleTerminalPane sessionId={sessionId} isActive={isPaneActive} />
        </LazyPane>
      );
    }
    if (isBrowserPaneId(paneId)) {
      const ctx = getBrowserContextFromPaneId(paneId) || browserContextId;
      return (
        <LazyPane>
          {/* An island on the window's ground with the tabs at the side, as in a
              project (`BrowserIsland`); a split cell keeps its own card. */}
          <BrowserIsland on={!mobile && !tabStrip && !inSplit}>
          <BrowserPanel
            contextId={ctx}
            // Restore the tab to its last page after a window restart (the
            // browser analogue of a chat tab restoring its conversation).
            // pane.url round-trips via the pane snapshot; mount-only in the hook.
            initialUrl={pane.url}
            navigateUrl={isPaneActive && browserNavigateUrl ? browserNavigateUrl : undefined}
            onNavigateConsumed={isPaneActive ? () => setBrowserNavigateUrl(null) : undefined}
            // Persist each navigation onto the pane so the next restart restores it.
            onUrlChange={(u) => persistBrowserPaneUrl(paneId, u)}
            // Persist the live page title so the tab labels with it (gated so a
            // manual rename — titleSource='user' — is never overwritten).
            onTitleChange={(t) => persistBrowserPaneTitle(paneId, t)}
            // Drives WebContentsView visibility — `display:none` on the
            // keep-alive wrapper doesn't reach the OS-level overlay, so
            // we tell it explicitly. Without this, the inactive browser's
            // native view would stay at its last-known bounds and bleed
            // through underneath the active pane.
            isVisible={isPaneActive}
            // Wires the back-to-spawner toolbar button — the panel reads
            // browserSpawner registry internally and only surfaces the
            // button when this browser was opened from a known chat.
            onFocusPanel={onFocusPanel}
            topics={topics}
            // A click inside the native pane never reaches React; activate this
            // pane's tab the same way the tab bar's onActivate does (line ~512).
            onSelfFocus={() => onFocusPanel(paneId)}
            // The focus of THIS pane: a heavy page stays live only with it. No
            // panel focused yet counts as focused, as for the tab strip above.
            hasFocus={isPaneActive && (!focusedPanelId || focusedPanelId === paneId)}
            // A chat-driven pane's context IS its topic: a new-tab note lands
            // in that topic's folder, when it has one (NEWTAB-ARC-04).
            projectPath={topics[ctx]?.projectPath ?? usePaneStore.getState().panes[paneId]?.projectPath}
            newTab={{ paneId }}
          />
          </BrowserIsland>
        </LazyPane>
      );
    }
    if (isProjectPaneId(paneId)) {
      const projectPath = getProjectPathFromPaneId(paneId);
      if (!projectPath) return null;
      return (
        <ProjectWindowPane
          key={projectPath}
          projectPath={projectPath}
          chromeless={mobile || !tabStrip}
          titleSlot={isPaneActive ? titleSlot : null}
          titleTabSlot={isPaneActive ? titleTabSlot : null}
          onTitleTab={isPaneActive ? setProjectTitleTaken : undefined}
          // Same signal the browser pane above gets, for the same reason: the
          // keep-alive wrapper's `display:none` does not reach the panes nested
          // inside this window (nor their OS-level native views), so a window
          // sitting behind another tab has to be TOLD it is off screen.
          isVisible={isPaneActive}
          focusedPanelId={focusedPanelId}
          onFocusPanel={onFocusPanel}
          onClosePanel={onClosePanel}
          getSessionMessages={getSessionMessages}
          getCompactionMarkers={getCompactionMarkers}
          isSessionLoading={isSessionLoading}
          isSessionStreaming={isSessionStreaming}
          wasSessionStopped={wasSessionStopped}
          stopSession={stopSession}
          sendMessage={sendMessage}
          editMessage={editMessage}
          regenerateMessage={regenerateMessage}
          deleteMessage={deleteMessage}
          switchBranch={switchBranch}
          loadHistory={loadHistory}
          chatError={chatError}
          sendWS={sendWS}
          onWSMessage={onWSMessage}
          onUpdateTopic={onUpdateTopic}
          pendingPane={pendingProjectPane && pendingProjectPane.projectPath === projectPath ? pendingProjectPane.type : undefined}
          pendingTerminalSessionId={pendingProjectPane && pendingProjectPane.projectPath === projectPath ? pendingProjectPane.terminalSessionId : undefined}
          pendingTerminalType={pendingProjectPane && pendingProjectPane.projectPath === projectPath ? pendingProjectPane.terminalType : undefined}
          pendingNearPaneId={pendingProjectPane && pendingProjectPane.projectPath === projectPath ? pendingProjectPane.nearPaneId : undefined}
          pendingPaneRequest={pendingProjectPane}
          onPendingPaneConsumed={onPendingProjectPaneConsumed}
          onNewChat={onNewChatInProject ? (groupId?: string, opts?: { companion?: boolean }) => onNewChatInProject(projectPath, groupId, opts) : undefined}
          // Il pin della sidebar scende fin qui: dentro il progetto il menu
          // di una tab può così offrire «Fissa il progetto» e «Fissa questa
          // tab». Senza, `PaneTabBar` nasconde la voce e col dito non resta
          // nessuna strada (su iOS il drag HTML5 non esiste).
          onToggleFissato={onToggleFissato}
          isFissato={isFissato}
          pendingFocusTopicId={pendingProjectFocus && pendingProjectFocus.projectPath === projectPath ? pendingProjectFocus.topicId : null}
          pendingFocusTargetGroupId={pendingProjectFocus && pendingProjectFocus.projectPath === projectPath ? pendingProjectFocus.targetGroupId : undefined}
          pendingFocusPreview={!!(pendingProjectFocus && pendingProjectFocus.projectPath === projectPath && pendingProjectFocus.preview)}
          onPendingFocusConsumed={onPendingProjectFocusConsumed}
          onActiveTopicChange={onProjectActiveTopicChange ? (topicId) => onProjectActiveTopicChange(projectPath, topicId) : undefined}
          onOpenPanesChange={onProjectOpenPanesChange ? (paneIds) => onProjectOpenPanesChange(projectPath, paneIds) : undefined}
        />
      );
    }
    if (isUtilityPanelId(paneId)) {
      const utilityType = parseUtilityPanelType(paneId);
      return (
        <LazyPane kind={utilityType === 'board' || utilityType === 'dashboard' || utilityType === 'profile' ? utilityType : 'spinner'}>
          {utilityType === 'dashboard' && <DashboardPane onMessage={onWSMessage} />}
          {utilityType === 'board' && (
            <KanbanBoardPane
              global
              onMessage={onWSMessage}
              loadHistory={loadHistory}
              onOpenTopic={openTopicFromBoard}
              orchestrator={{
                ensure: ensureGlobalOrchestrator,
                render: ({ topic }) => renderOrchestratorChat(topic, paneId, isPaneActive && focusedPanelId === paneId),
              }}
            />
          )}
          {utilityType === 'profile' && <ProfilePane />}
          {utilityType === 'processes' && <MachineProcessesPane />}
          {utilityType === 'accounts' && <AccountQuotasPane />}
          {/* A tab saved when Automations was a page of its own. */}
          {utilityType === 'automations' && <AgentsPane start={AUTOMATIONS_PLACE} />}
          {utilityType === 'agents' && <AgentsPane />}
          {utilityType === 'channel' && <ChannelPane />}
          {utilityType === 'system-page' && <SystemPane />}
          {utilityType === 'settings' && <SettingsPane />}
          {utilityType === 'features' && <FeaturesPane />}
          {utilityType === 'home-files' && <HomeFilesPane />}
          {utilityType === 'home-file' && <HomeFilePane path={utilityPanelSubject(paneId) ?? ''} />}
        </LazyPane>
      );
    }
    if (isStrayProjectPane(pane)) {
      return <ProjectToolPane pane={pane} projectPath={pane.projectPath} onWSMessage={onWSMessage} loadHistory={loadHistory} onOpenTopic={openTopicFromBoard} />;
    }
    // Chat (real or draft).
    const topic = topics[paneId] || draftTopics[paneId];
    // A chat pane whose topic no longer resolves (deleted/archived topic, a
    // stale id from an external write) degrades to an error body — NOT null,
    // which used to leave a blank cell, and NOT a group-wide bail, which used to
    // blank the whole window. The tab strip above stays live so the user can
    // close this tab or switch away. Mirrors ProjectWindow's chat fallback.
    if (!topic) return <div className="flex-1 flex items-center justify-center text-app-text-muted text-body-lg leading-5">{tr('topic.notFound')}</div>;
    const isDraft = isDraftPaneId(paneId);
    return (
      <ChatPanel
        topic={topic}
        isFocused={isPaneActive && focusedPanelId === paneId}
        onFocus={() => onFocusPanel(paneId)}
        getSessionMessages={getSessionMessages}
        getCompactionMarkers={getCompactionMarkers}
        isSessionLoading={isSessionLoading}
        isSessionStreaming={isSessionStreaming}
        wasSessionStopped={wasSessionStopped}
        stopSession={stopSession}
        sendMessage={senderFor(paneId)}
        editMessage={editMessage}
        regenerateMessage={regenerateMessage}
        deleteMessage={deleteMessage}
        switchBranch={switchBranch}
        loadHistory={loadHistory}
        chatError={chatError}
        sendWS={sendWS}
        onWSMessage={onWSMessage}
        onUpdateTopic={isDraft ? ignoreTopicUpdate : onUpdateTopic}
        initialTab={panelInitialTab?.[paneId]}
        onInitialTabConsumed={onPanelInitialTabConsumed ? () => onPanelInitialTabConsumed(paneId) : undefined}
      />
    );
  };

  // The card's handlers, named once: the element carries them for the events
  // that start on it, its PaneEventLevel hands the same ones to the staged
  // bodies inside it.
  const cardHandlers = {
    onMouseDownCapture: () => {
      if (activePaneId && focusedPanelId !== activePaneId) {
        onFocusPanel(activePaneId);
      }
    },
    onDragOver: handleStandaloneDragOver,
    onDragLeave: handleStandaloneDragLeave,
    onDrop: handleStandaloneDrop,
  };

  return (
    <>
      <div
        data-split-card
        // The pane ⌘⌥ + arrows focuses when it walks into this cell (SPLIT-06).
        data-focus-pane={activePaneId ?? undefined}
        // DOVE CADRA': `into`, perche' il rilascio aggiunge la pane a QUESTO
        // gruppo. Acceso solo per un drag che la griglia ignora e questo
        // gestore accetta: vedi `handleStandaloneDragOver`.
        data-drop-active={panelDragOver ? 'into' : undefined}
        className="relative flex flex-col flex-1 min-h-0 min-w-0 overflow-hidden transition-shadow"
        style={titleRow ? CHROME_BAR_SIDE_STYLE : mobile ? CHROME_BAR_PHONE_STYLE : CHROME_BAR_H_VAR}
        onMouseDownCapture={cardHandlers.onMouseDownCapture}
        onDragOver={cardHandlers.onDragOver}
        onDragLeave={cardHandlers.onDragLeave}
        onDrop={cardHandlers.onDrop}
      >
        {/* The bodies below are staged by the grid (PaneStage): their events
            reach this card's handlers through the level. */}
        <PaneEventLevel selector="[data-split-card]" handlers={cardHandlers}>
        {/* Single shared header — tab bar + (optional) sidebar toggle.
            Previously every pane-type branch rendered its own copy of
            this header; consolidating it lets the body switch underneath
            without re-mounting the tab bar / re-running its hooks. */}
        {/* THE ROOM FOR THE NATIVE LIGHTS, only in the cell that owns the
            sidebar toggle: PanelGrid hands `onToggleSidebar` to the top-left
            cell alone, and that cell is the one whose bar becomes the window's
            top edge when the sidebar collapses. Every cell inherits the custom
            property (it is set on #main-content), so the padding must be
            gated on the prop, not on the variable: a nested cell reading it
            would indent for lights that are not over it. `content-chrome-inset`
            (index.css) eases the padding on the same 200ms as the slide, which
            is what keeps the strip clear of the lights on every frame. */}
        <div
          className={`${titleRow ? CHROME_BAR_SIDE : mobile ? CHROME_BAR_PHONE : CHROME_BAR} pr-0 select-none app-drag-region ${onToggleSidebar ? 'content-chrome-inset' : ''}`}
          style={cellLit ? { ...lightsInset, ...FOCUSED_CELL_EDGE } : lightsInset}
          data-cell-lit={inSplit ? String(cellLit) : undefined}
          {...DRAG_REGION}
        >
          {mobile ? (
            // The surface's name instead of the strip, with the same reserve on
            // the left the strip kept clear of the command: the row empties, it
            // does not move. Inside a project the name is the pane's, and the
            // project stands before it (LAYOUT-TITLE-02).
            <div data-testid="phone-title-row" data-phone-title-row="" className={`flex-1 flex items-center min-w-0 self-stretch overflow-hidden ${onToggleSidebar ? `${CHROME_ROW_ACTION_RESERVE_LEFT} max-md:pl-14 column-toggle-room` : 'pl-1.5'}`}>
              <span className="-ml-1.5 mr-0.5 flex flex-shrink-0">
                {settingsBack ? (
                  <PressArea data-testid="settings-back" aria-label={tr('settingsPage.back')} onClick={settingsBack} className={`${TAB_BUTTON} ${tabButton(false)} select-none app-no-drag`} {...NO_DRAG_REGION}>
                    <ChevronLeft size={16} aria-hidden="true" />
                  </PressArea>
                ) : <NavArrow way="back" />}
              </span>
              {projectInTitle && projectTitleTaken && <PhoneProjectCrumb projectPath={getProjectPathFromPaneId(surfaceInFront.id) ?? ''} />}
              {projectInTitle && <div ref={setTitleTabSlot} className="flex flex-1 items-center min-w-0 empty:hidden" data-testid="title-inner-tab" />}
              {surfaceInFront && !(projectInTitle && projectTitleTaken) && (
                <PhoneTitle
                  pane={surfaceInFront}
                  leading={agentsInFront && <AgentsPhoneGlyph />}
                  actions={{
                    panes, activePaneId, onActivate: onFocusPanel,
                    onClose: handleClosePane, onCloseImmediate: onClosePanelImmediate,
                    onCloseOthers: handleCloseOthers,
                    onSettings: handleSettings, onStopStreaming: handleStopStreaming,
                    onRenameChat: renameChat, onRenameBrowser: renameBrowser,
                    onToggleFissato, isFissato,
                    nonClosablePaneIds: pinnedTabIds,
                  }}
                />
              )}
              {/* The phone's find and bell: on a desktop ⌘F and the view's own
                  bell are already there. */}
              <MobileFindButton paneId={activePaneId} />
              <div ref={setPageCommandsSlot} className="ml-auto mr-1.5 flex flex-shrink-0 items-center empty:hidden app-no-drag" data-testid="title-page-commands" />
              {projectInTitle && <div ref={setTitleSlot} className="ml-auto flex items-center flex-shrink-0 mr-1.5 empty:hidden app-no-drag" data-testid="title-project-tools" />}
              {agentsInFront && <AgentsPhoneBell />}
            </div>
          ) : !tabStrip ? (
            // Tabs at the side: the real tab of the surface in front, alone, is
            // the title (`renderTabBar(true)`), and the row's commands follow it.
            // `self-stretch`: the row is the bar's full height, so the commands'
            // badges hang inside it and are not cut (25/11).
            <div
              data-testid="cell-title-row"
              data-command-row="title"
              className={`@container/title flex-1 flex items-center min-w-0 self-stretch ${onToggleSidebar ? `${CHROME_ROW_TAB_RESERVE_LEFT} column-toggle-room` : 'pl-1.5'}`}
            >
              {surfaceInFront && renderTabBar(true)}
              {projectInTitle && <div ref={setTitleTabSlot} className={`flex items-center min-w-0 empty:hidden ${groupFocused ? 'text-app-text' : 'text-app-text-secondary'}`} data-testid="title-inner-tab" />}
              {/* No "+" here, split or not: with the tabs at the side the only
                  one is at the top of the column (PLUS-01). */}
              <div className={`ml-auto mr-1.5 flex items-center ${TAB_GAP_CLASS} flex-shrink-0 app-no-drag`} {...NO_DRAG_REGION}>
                {/* The commands of the page in front (`TitleCommands`, `PaneCommands`), a project's inner one included. */}
                <div ref={setPageCommandsSlot} className={`${projectInTitle ? 'mr-1.5 ' : ''}flex items-center gap-2 empty:hidden`} data-testid="title-page-commands" />
                {projectInTitle && <div ref={setTitleSlot} className="flex items-center empty:hidden" data-testid="title-project-tools" />}
                {inSplit && activePaneId && (
                  <CellHeaderCommands paneId={activePaneId} canZoom={canZoom} isZoomed={isZoomed} onToggleZoom={onToggleZoom} onReattach={handleUnsolo} />
                )}
              </div>
            </div>
          ) : (
            <div data-command-row="strip" className="flex-1 flex items-center min-w-0 overflow-hidden app-no-drag" {...NO_DRAG_REGION}>
              {renderTabBar(false)}
              <div ref={setPageCommandsSlot} className="strip-commands ml-auto mr-1.5 flex flex-shrink-0 items-center empty:hidden" data-testid="title-page-commands" />
            </div>
          )}
          {/* The window's way back, at its top right (mock-up 3-6). */}
          {(!inSplit || onToggleSidebar) && <ReattachButton paneId={activePaneId} />}
          {onToggleSidebar && (
            // Shown only while the column is away (`.column-toggle`): with the
            // column open it sits in the sidebar header, before the bell.
            // A strip tab's box and colours (25/11: the sidebar's buttons wear
            // the tabs' size and colours), its resting surface opaque enough
            // for the tabs that scroll under it.
            // Absolute, so the bar's padding does not move it: `left` is its
            // own inset (ROW_INSET, the number behind CHROME_ROW_ACTION_INSET_LEFT)
            // plus the same variable, with the same transition.
            <div
              className="column-toggle content-chrome-inset absolute top-1/2 max-md:top-[calc(50%+var(--sat)/2)] -translate-y-1/2 flex items-center app-no-drag z-10"
              style={{ left: `calc(${ROW_INSET}px + var(${CONTENT_CHROME_INSET_PROPERTY}, 0px))` }}
              {...NO_DRAG_REGION}
            >
              {mobile
                ? <PhoneColumnToggle paneId={activePaneId} onClick={onToggleSidebar} />
                : <SidebarToggleButton onClick={onToggleSidebar} size={titleRow ? 'tab' : 'action'} testId="sidebar-reopen" surface={STRIP_TOGGLE_SURFACE} />}
              {/* The arrows left with the column, and a torn-off window starts
                  without it (NAV-TRAIL-02). The phone has back in its title. */}
              <div className="max-md:hidden" style={{ marginLeft: ROW_INSET }}><NavArrows size={titleRow ? 'tab' : 'action'} /></div>
            </div>
          )}
        </div>

        {/* Keep-alive body area — every visited pane stays mounted; only
            the active one is `display: flex`, the rest are `display: none`
            and removed from layout entirely. Preserves chat scroll,
            history caches, terminal buffers, virtuoso state, and form
            drafts across tab switches.
            `chrome-glass`: under Electron-mac this backdrop goes transparent so
            the native vibrancy reads through; each content pane wrapper below
            picks its tier via paneCellBg — `project`/`terminal` transparent,
            chat + kanban + browser frosted (`pane-frost`), the rest opaque `bg-surface`
            (matching GroupLayout so a standalone shell rides the vibrancy like
            one inside a project). Outside Electron, `bg-surface` is the
            backdrop. */}
        <div className="chrome-glass flex-1 flex flex-col min-h-0 min-w-0 bg-surface overflow-hidden relative">
          {visitedPanes.length === 0 ? (
            <div className="flex-1" aria-hidden="true" />
          ) : (
            // The ONE layer that keeps panes alive, and not a per-cell
            // Provider: `visibleKeys` stays on `surfaceAlive` alone (see
            // `hasBox`). `PaneKeepAlive` publishes `parentAlive && isVisible`,
            // so the multiplication with the parent does the rest for free,
            // nested shells included.
            //
            // Inside it, shell order, not tab order: see paneShellOrder. A
            // reposition of the strip must not move these subtrees in the DOM.
            //
            // STAGED (SPLITPERF-01): the body is mounted by the grid's
            // PaneStage and shown here, so moving it to another cell does not
            // rebuild it. `stableKey` (when set by the pane reducer) survives
            // PANE_ID_REMAP — same pattern as PaneTabBar's tab DOM and
            // GroupLayout's keep-alive wrapper. The Provider travels with the
            // body, because the stage mounts it outside this element.
            paneShellOrder(visitedPanes, stableKeyOf).map((pane) => {
              const isPaneActive = pane.id === activePaneId;
              return (
                <StagedPane key={stableKeyOf(pane)} paneKey={stableKeyOf(pane)}>
                  <TitleCommandsSlot.Provider value={pageCommandsSlot}>
                  <PaneAliveContext.Provider value={surfaceAlive && hasBox}>
                    <PaneKeepAlive
                      paneKey={stableKeyOf(pane)}
                      findPaneId={pane.id}
                      isVisible={isPaneActive}
                      className={`flex-1 flex flex-col min-h-0 min-w-0 overflow-hidden ${paneCellBg(pane.type)} ${paneCellTopInset(pane.type, titleRow || mobile)}`}
                    >
                      {renderPaneBody(pane, isPaneActive)}
                    </PaneKeepAlive>
                  </PaneAliveContext.Provider>
                  </TitleCommandsSlot.Provider>
                </StagedPane>
              );
            })
          )}
        </div>
        </PaneEventLevel>
      </div>
      {settingsTopic && (
        <Suspense fallback={null}>
          <TopicSettingsModal
            topic={settingsTopic}
            isOpen={!!settingsTopicId}
            onClose={() => setSettingsTopicId(null)}
            onUpdate={(id, data) => onUpdateTopic(id, data, { personGesture: true })}
          />
        </Suspense>
      )}
    </>
  );
}

/**
 * The phone's way back to the list. In a chat the bottom row is off
 * (MOBILE-CHROME-17) and with it the numbers of who waits: this button carries
 * the bell's own, in its name too. Everywhere else the row says it, and a
 * second copy up here would be the same fact twice.
 */
function PhoneColumnToggle({ paneId, onClick }: { paneId: string | null | undefined; onClick: () => void }) {
  const tr = useT();
  const inChat = useChatInFront(paneId);
  const { badge, label } = useInboxBadge();
  const told = inChat && badge.count > 0;
  return (
    <SidebarToggleButton
      onClick={onClick}
      size="action"
      testId="sidebar-reopen"
      surface={STRIP_TOGGLE_SURFACE}
      accessibleName={told ? `${tr('names.toggleColumn')}, ${label}` : undefined}
      badge={told && <InboxCount isMobile testId="sidebar-reopen-count" />}
    />
  );
}

/**
 * The find command on the phone (FIND-04). The phone has no tab strip since the
 * strip gave way to the surface's title, so the tab menu that carries the find
 * item on a desktop is not there: the command sits at the end of the title row, and
 * only for a pane that has a finder.
 *
 * It follows the row's grammar (CHROME-03), as the twin of the command that
 * reopens the column: the shared `ROW_ACTION_BOX` (36 px at phone width, so the
 * same air above and below as that command), `ROW_INSET` from its edge, and
 * `tap-expand-y` for the 44 px touch area. A 44 px box here was taller than
 * the 40 px row itself.
 */
function MobileFindButton({ paneId }: { paneId: string | null | undefined }) {
  const tr = useT();
  const has = useHasFinder(paneId);
  if (!paneId || !has) return null;
  return (
    <button
      type="button"
      data-testid="mobile-pane-find"
      aria-label={tr('find.label')}
      title={tr('find.label')}
      onClick={() => { openFind(paneId); }}
      className={`ml-auto mr-1.5 ${ROW_ACTION_BOX} tap-expand-y flex-shrink-0 flex items-center justify-center rounded text-app-text-muted hover:text-app-text hover:bg-app-hover transition-colors app-no-drag`}
    >
      <Search size={16} aria-hidden />
    </button>
  );
}
