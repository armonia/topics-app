/**
 * useProjectLayout — owns all layout state, refs, effects, and handlers
 * for a `ProjectWindowPane`. Extracted from `ProjectWindow.tsx` during
 * the four-hook refactor (Commit 3).
 *
 * Owns:
 *  - 6 layout state vars: panes, groups, rows, rowHeights, focusedGroupId,
 *    sidebarCollapsed.
 *  - 5 ref mirrors via `useRefMirror`: panesRef, groupsRef,
 *    focusedGroupIdRef, rowsRef, rowHeightsRef.
 *  - 9 effects: terminal-sync, orphan-sync, restore-active-chat,
 *    migration, external-focus, pending-focus, default-focused-group,
 *    pending-pane, preview-close.
 *  - 14 handlers + the file-event handlers (open-file, open-file-diff,
 *    pin-file-pane, reopen-closed-tab) and their `useEffect` listeners.
 *
 * The close/replace handlers live in `useProjectPaneClose`, the chat-pane ones
 * in `useProjectChatPanes`; both are called from here and write this state.
 *
 * Does NOT own:
 *  - The chat-sync effect (Commit 4 — useProjectChatSync).
 *  - The persistence-save effect (Commit 5 — useProjectPersistenceSave).
 *  - The `userEditedRef` flag-flip — that lives in the persistence-save
 *    effect and is NEVER touched by handlers in this hook.
 *
 * `applyChatReconciliation` and `reopenChatPane` are exposed for
 * `useProjectChatSync` to consume in Commit 4. They are unused this commit.
 */
import { UNNAMED_CHAT } from '../../../../../shared/chat-name';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { useStableCallback } from '../../../hooks/useStableCallback';
import type { TerminalAgentType } from '../../../../../shared/terminal-session-types';
import type {
  Pane,
  PaneGroup,
  PaneGroupType,
  PaneType,
  GroupLayoutRow,
  Topic,
  WSMessage,
} from '../../../types';
import {
  createGroupId,
  createPaneId,
  getAddableTypesForScope,
  getPaneConfig,
  getTerminalSessionFromPaneId,
  getBrowserContextFromPaneId,
  isArchivedChatBrowserPane,
  PANE_CONFIG,
  reopenClosedTab,
  clearBrowserTombstone,
  clearViewTombstone,
  getViewTombstones,
  viewTombstoneSubject,
  viewTombstoneKey,
  getBrowserTombstones,
  recordBrowserOrigin,
  drainProjectBrowserReopens,
  drainProjectPaneFocus,
} from '../../../state/pane/adapters';
import type { ClosedTabRecord } from '../../../state/pane/adapters/hooks/useClosedTabs';
import { findPreviewPane, replacePaneInGroup } from '../../../lib/previewTabs';
import { nestsUnderParent } from '../../../lib/parentRow';
import { buildTerminalSessionBody, normalizeTerminalAgent, TERMINAL_AGENT_LABELS } from '../../../lib/terminalAgents';
import { pushUndo } from '../../../contexts/UndoContext';
import { useConfirmTerminalStop } from '../../../lib/subagentStopGuard';
import { useRefMirror } from '../../../hooks/useRefMirror';
import { splitColumnWidths } from '../gridWidths';
import { notifyPaneReflow } from '../paneReflow';
import {
  addGroupToColumnStack,
  isColumnStackFull,
  locateGroup,
} from '../groupLayoutStacks';
import { companionSplitIsFresh } from '../companionSplit';
import { MAX_COLS_PER_ROW, MAX_ROWS } from '../constants';
import type { ChatReconciliation, PersistedSnapshot, PersistenceGateRefs } from './types';
import { stripWrapperPaneId } from './projectPersistence';
import {
  detachPaneFromGroups,
  fallbackFocusedGroupId,
  movePaneBetweenGroups,
  paneTypeToGroupType,
  pendingPaneGroupId,
} from './groupOps';
import { reconcileGroupsWithPanes } from './groupPaneReconcile';
import { useProjectFileOpen } from './useProjectFileOpen';
import { useProjectBrowserPanes } from './useProjectBrowserPanes';
import { useProjectTerminalSync } from './useProjectTerminalSync';
import { useProjectPaneClose } from './useProjectPaneClose';
import { useProjectChatPanes } from './useProjectChatPanes';
import { reconcileRowsWithGroups } from './rowLayoutReconcile';
import { popOutTopic } from '../../../lib/popOutTopic';
import { usePaneStore } from '../../../state/pane/store';
import { useShallow } from 'zustand/react/shallow';
import { isWindowSpace, requestTearOff } from '../../../lib/windowTabs';
import { isProjectTabOut, paneIdInProject, registerProjectPanes, takeAskedInFront } from '../../../lib/projectPanes';
import { releaseStray } from '../spaceHelpers';
import { createTerminalSession } from '../../../lib/terminalActions';
import { useToast } from '../../Shared/Toast';
import { useT } from '../../../hooks/useT';
import { tracePaneAttach } from '../../../lib/paneAttachTrace';
import { createProjectSingletonPaneId, isProjectSingletonPaneType } from '../../../state/pane/adapters/paneConfig';
import { migrateProjectPaneIdentity } from './projectPaneIdentity';
import { CLOSE_PROJECT_INNER_PANE_EVENT, type CloseProjectInnerPaneDetail } from '../../../lib/closedRows';
import { isUnusedNewTab } from '../../../lib/newTabDraft';
import { isPaneClosing } from '../../../contexts/PendingActionContext';
import { PAGE_CLOSED_ELSEWHERE_EVENT } from '../../../state/pane/adapters/tombstoneSync';
import { isInProject } from '../../../state/projectRoots';
import { ADOPT_TABS_EVENT, type AdoptTabsDetail } from './adoptWorktreeTabs';
import '../../../lib/i18n-surface-words';

// --- Module-local helpers (mirrors of ProjectWindow.tsx helpers) ---

function buildDefaultGroups(panes: Pane[]): { groups: PaneGroup[]; rows: GroupLayoutRow[] } {
  if (panes.length === 0) return { groups: [], rows: [] };
  const g: PaneGroup = {
    id: createGroupId(),
    paneIds: panes.map(p => p.id),
    activePaneId: panes[0].id,
    type: 'chat',
  };
  return { groups: [g], rows: [{ groupIds: [g.id], widths: [1] }] };
}

// --- Args / Return types ---

export interface UseProjectLayoutArgs {
  projectPath: string;
  topics: Record<string, Topic>;
  initial: PersistedSnapshot | null;
  // External signals:
  focusedPanelId: string | null;
  pendingPane?: PaneType;
  pendingTerminalSessionId?: string;
  pendingTerminalType?: TerminalAgentType;
  /** The pane the pending one lands beside (the chat that asked). */
  pendingNearPaneId?: string;
  pendingPaneRequest?: object | null;
  onPendingPaneConsumed?: () => void;
  pendingFocusTopicId?: string | null;
  // Group the chat should land in (set when the user clicks a specific tab
  // bar's "+ new chat"). Lets a chat be placed into a non-chat group.
  pendingFocusTargetGroupId?: string;
  /** The pending chat opens as the provisional tab (replaces the previous one). */
  pendingFocusPreview?: boolean;
  onPendingFocusConsumed?: () => void;
  // External APIs:
  onWSMessage: (handler: (msg: WSMessage) => void) => () => void;
  claudeSkipPermissions: boolean;
  onFocusPanel: (paneId: string) => void;
  /** Create a REAL chat of this project, landing in `targetGroupId` when given
   *  (the same door the "+ new chat" of a tab bar uses). */
  onNewChat?: (targetGroupId?: string, opts?: { companion?: boolean }) => void;
  // Closed-tab undo:
  pushClosedTab: (record: ClosedTabRecord) => void;
  removeClosedTab: (paneId: string) => void;
  // Reporting:
  onOpenPanesChange?: (paneIds: string[]) => void;
  // Streaming:
  isSessionStreaming: (sk: string) => boolean;
  stopSession: (sk: string) => Promise<boolean>;
  // For settings modal hop-out:
  onOpenPaneSettings: (topicId: string) => void;
  // Cross-hook gates (read-only here):
  gateRefs: PersistenceGateRefs;
  // Browser navigation outflow — the URL the server (or a local /browser
  // slash command) wants the embedded browser pane to navigate to. The
  // ProjectWindow holds this in component-local state and threads it into
  // `<RemoteBrowserPanel navigateUrl={…} />`. Called from the WS listener
  // installed below.
  /** Push a navigation into a SPECIFIC browser pane (`paneId`). Without the
   *  target, every visible browser pane consumed the same window-level URL —
   *  with splits, N panes navigated in lockstep. */
  onBrowserNavigateUrl?: (url: string, paneId?: string) => void;
  /**
   * The window draws no bar of its own (tabs at the side): with one group the
   * surface in front IS the window's title, and its close
   * keeps it in front while the countdown runs, or the countdown would leave
   * the screen with it. Same rule as the standalone cells' `frontOnlyOnTop`.
   */
  frontOnlyOnTop?: boolean;
}

export interface UseProjectLayoutReturn {
  state: {
    panes: Pane[];
    groups: PaneGroup[];
    rows: GroupLayoutRow[];
    rowHeights: number[];
    focusedGroupId: string | null;
    sidebarCollapsed: boolean;
  };
  setters: {
    setRows: Dispatch<SetStateAction<GroupLayoutRow[]>>;
    setRowHeights: Dispatch<SetStateAction<number[]>>;
    setSidebarCollapsed: Dispatch<SetStateAction<boolean>>;
  };
  refs: {
    panesRef: React.RefObject<Pane[]>;
    groupsRef: React.RefObject<PaneGroup[]>;
    focusedGroupIdRef: React.RefObject<string | null>;
    rowsRef: React.RefObject<GroupLayoutRow[]>;
    rowHeightsRef: React.RefObject<number[]>;
  };
  handlers: {
    activate: (groupId: string, paneId: string) => void;
    /** Soft close — queues a PendingAction toast (3 s countdown). */
    close: (groupId: string, paneId: string) => void;
    /** Immediate close — bypasses the countdown (right-click "Close now"). */
    closeNow: (groupId: string, paneId: string) => void;
    /** Remove a browser pane WITHOUT killing its page (the topic window takes it back). */
    reclaimBrowser: (paneId: string) => boolean;
    addToGroup: (groupId: string, type: PaneType, subType?: string) => Promise<string | undefined>;
    addWhenEmpty: (type: PaneType, subType?: string, paneKey?: string) => Promise<string | undefined>;
    /** A new tab becomes `next` in its place, or leaves with null. */
    replacePane: (paneId: string, next: Pane | null) => void;
    reorderGroupPanes: (groupId: string, newPaneIds: string[]) => void;
    moveBetweenGroups: (sourceGroupId: string, targetGroupId: string, paneId: string, insertIdx: number) => void;
    splitGroup: (sourceGroupId: string, paneId: string, targetGroupId: string, edge: 'left' | 'right' | 'top' | 'bottom') => void;
    reorderRows: (newRowOrder: number[]) => void;
    pinPane: (groupId: string, paneId: string) => void;
    /** Single-arg pin: marks a pane non-preview by id. Same state transition
     *  as `pinPane` but for callsites that don't have the groupId handy. */
    pinPaneById: (paneId: string) => void;
    stopStreaming: (paneId: string) => void;
    paneSettings: (paneId: string) => void;
    panePopOut: (paneId: string) => void;
    /** Merge a partial update into a project pane (change-gated by caller).
     *  Used to persist a browser pane's `url` so the tab restores its page. */
    updatePane: (paneId: string, updates: Partial<Pane>) => void;
    /** File-event handlers — also wired to window listeners internally. */
    openFile: (path: string) => void;
    openProcessLog: (processId: string, scriptName: string) => void;
    openDiff: (filePath: string, diffProjectPath: string) => void;
  };
  helpers: {
    availableTypesForGroup: (groupType: PaneGroupType, groupId: string) => PaneType[];
  };
  /** Atomic chat-pane diff applied via functional setState updaters.
   *  Order: remove → add → retitle → activateInGroup. */
  applyChatReconciliation: (recon: ChatReconciliation) => void;
  /** Add a chat pane (if missing) and place it into a group via the
   *  fallback chain documented in PLAN section "Hook 2 of 4 / Resolution".
   *  Used by `useProjectChatSync.reopenTopic` in Commit 4. */
  reopenChatPane: (topicId: string, title: string, targetGroupId?: string, preview?: boolean) => void;
}

export function useProjectLayout(args: UseProjectLayoutArgs): UseProjectLayoutReturn {
  const {
    projectPath,
    topics,
    initial,
    focusedPanelId,
    pendingPane,
    pendingTerminalSessionId,
    pendingTerminalType,
    pendingNearPaneId,
    pendingPaneRequest,
    onPendingPaneConsumed,
    pendingFocusTopicId,
    pendingFocusTargetGroupId,
    pendingFocusPreview,
    onPendingFocusConsumed,
    onWSMessage,
    claudeSkipPermissions,
    onFocusPanel,
    onNewChat,
    pushClosedTab,
    removeClosedTab,
    isSessionStreaming: _isSessionStreaming,
    stopSession,
    onOpenPaneSettings,
    onBrowserNavigateUrl,
    frontOnlyOnTop = false,
  } = args;

  // Both doors below can be REFUSED by the server (no PTY bridge in this
  // build, spawn failure, cwd outside a known project), and a refusal that
  // nobody says is a «+» that does nothing.        allow-italian: quoted UI string
  const toast = useToast();
  const tr = useT();

  // The pane id this ProjectWindow renders under at the parent layout level.
  // Computed once; matches the wrapper id in ProjectWindow.tsx.
  const wrapperPaneId = createPaneId('project', projectPath);

  // --- Core state ---
  const [panes, setPanes] = useState<Pane[]>(() => {
    // Skip browser panes the user just closed (tombstone survives reload). The
    // persisted `nonChatPanes` snapshot may still list a browser pane whose
    // close committed at unload — where the React persistence effect never
    // re-ran to drop it — so consult the browser tombstone the same way the
    // terminal-sync effect consults getTerminalTombstones() for terminals.
    const browserTombstones = getBrowserTombstones();
    // Same for the SINGLETON VIEWS (board, git, files, processes...): the
    // persisted snapshot outlives a close that committed at unload, and without
    // this the board tab came back on every reload.
    const viewTombstones = getViewTombstones();
    const seed: Pane[] = stripWrapperPaneId(initial?.nonChatPanes || [], projectPath)
      .filter(p => {
        if (p.type === 'browser') {
          const ctx = getBrowserContextFromPaneId(p.id);
          const tombstoned = (!!ctx && browserTombstones.has(ctx)) || isArchivedChatBrowserPane(p.id, topics);
          if (tombstoned) tracePaneAttach('tombstoned pane dropped at mount', { projectPath, paneId: p.id });
          return !tombstoned;
        }
        if (p.type === 'chat' || p.type === 'terminal') return true;
        return !viewTombstones.has(viewTombstoneKey(projectPath, viewTombstoneSubject(p)));
      });
    const seenIds = new Set(seed.map(p => p.id));
    for (const topicId of initial?.openChatTopicIds || []) {
      // Defensive: a utility-pane id (`__agents__`, `__dashboard__`, …)
      // can never be a topic. If a previous buggy build persisted one
      // here it would resurface as a "Topic not found" pane on every
      // reload — drop it on hydrate.
      if (topicId.startsWith('__') && topicId.endsWith('__')) continue;
      // Cross-project leak guard: a previous buggy build may have persisted
      // standalone or foreign-project topics into this project's
      // openChatTopicIds. Drop them on hydrate so they don't resurface as
      // ghost tabs every time the project loads. If the topic is missing
      // from `topics` (still loading or deleted), keep it — useProjectChatSync
      // will handle reconciliation once topics are populated.
      const t = topics[topicId];
      // Archived ⟺ closed (2-state model): an archived topic must not be
      // re-seeded as an open chat pane on reload. Without this, archiving the
      // project's only topic left a permanent ghost pane — the chat-sync
      // transient-empty guard (useProjectChatSync) skips the removal pass
      // when topicIds is empty, so nothing ever cleaned it up.
      if (t && (!isInProject(t.projectPath, projectPath) || t.archived)) continue;
      // Sub-agents live in the sidebar under their parent, never as a restored tab.
      // One with no parent row to sit under keeps its tab (TOPIC-LISTED-02).
      if (nestsUnderParent(t, topics, [...seenIds, ...(initial?.openChatTopicIds ?? [])])) continue;
      const id = createPaneId('chat', topicId);
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      seed.push({
        id,
        type: 'chat',
        topicId,
        title: topics[topicId]?.name || UNNAMED_CHAT,
        preview: false,
      });
    }
    return migrateProjectPaneIdentity(projectPath, seed, initial?.groups || []).panes;
  });
  const [groups, setGroups] = useState<PaneGroup[]>(() => {
    const migrated = migrateProjectPaneIdentity(projectPath, initial?.nonChatPanes || [], initial?.groups || []);
    return migrated.groups
      .map(g => ({ ...g, paneIds: g.paneIds.filter(id => id !== wrapperPaneId) }))
      .filter(g => g.paneIds.length > 0);
  });
  const pendingPreviewCloseRef = useRef<string | null>(null);
  const [rows, setRows] = useState<GroupLayoutRow[]>(() => initial?.rows || []);
  const [rowHeights, setRowHeights] = useState<number[]>(() => initial?.rowHeights || [1]);
  // Restore the previously-focused split cell so a reload keeps the focused
  // tab instead of snapping to the first cell. Validated by the
  // default-focused-group effect, which only overrides when the id is stale.
  const [focusedGroupId, setFocusedGroupId] = useState<string | null>(
    () => (initial?.focusedGroupId ?? null),
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    if (window.innerWidth < 768) return true;
    return initial?.sidebarCollapsed ?? false;
  });

  // --- Ref mirrors (used by stable callbacks + same-effect reads) ---
  const panesRef = useRefMirror(panes);
  const topicsRef = useRefMirror(topics);
  const groupsRef = useRefMirror(groups);
  const focusedGroupIdRef = useRefMirror(focusedGroupId);
  // Top-level focused PANEL id (which project window owns the focus), distinct
  // from focusedGroupId (the focused group INSIDE this window). Used to scope
  // global file-open events to the targeted project window — see the
  // 'open-file' listener below.
  const focusedPanelIdRef = useRefMirror(focusedPanelId);
  const rowsRef = useRefMirror(rows);
  const rowHeightsRef = useRefMirror(rowHeights);

  // Forward-declared ref so the browser-navigate useEffect (mounted near the
  // top of this hook) can call `handleAddPaneToGroup`, which is itself
  // defined ~500 lines further down. Pure plumbing — no behavior on its own.
  const handleAddPaneToGroupRef = useRef<((groupId: string, type: PaneType, subType?: string, paneKey?: string) => Promise<string | undefined>) | null>(null);
  // Pinned each render so the early-mounted browser-split effect can call the
  // latest handleSplitGroup (defined ~1200 lines below). Same pattern as
  // handleAddPaneToGroupRef.
  const handleSplitGroupRef = useRef<((sourceGroupId: string, paneId: string, targetGroupId: string, edge: 'left' | 'right' | 'top' | 'bottom', opts?: { fullRow?: boolean }) => void) | null>(null);
  // Pinned each render so the early-mounted browser-navigate effect can call the
  // latest updatePane (defined ~1800 lines below) to persist a project browser
  // pane's URL deterministically at open. Same pattern as handleAddPaneToGroupRef.
  const updatePaneRef = useRef<((paneId: string, updates: Partial<Pane>) => void) | null>(null);
  // Stessa plumbing: la chiusura di una pane browser richiesta dalla PAGINA
  // (`window.close()` → `browser:request-close`) entra da `useProjectBrowserPanes`,
  // montato in cima, ma `handleClosePane` nasce ~700 righe più in basso.
  const handleClosePaneRef = useRef<((groupId: string, paneId: string) => void) | null>(null);
  // Stessa plumbing per il progetto SENZA gruppi. `handleAddPaneToGroup` vuole
  // un gruppo che lì non esiste, e senza questo l'unica risposta possibile era
  // «non fare niente»: un progetto con tutte le tab chiuse ingoiava in silenzio
  // l'apertura chiesta dalla board («Apri nel workspace»). Vedi la guardia
  // `if (!fgid)` in `useProjectBrowserPanes`.
  const handleAddPaneWhenEmptyRef = useRef<((type: PaneType, subType?: string, paneKey?: string) => Promise<string | undefined>) | null>(null);

  // Forward-declared ref so the pendingFocusTopicId effect (mounted ~80
  // lines below) can call `reopenChatPane`, which is itself defined
  // ~900 lines further down. Same pattern as handleAddPaneToGroupRef.
  // Without this, the effect was using a thinner `reopenTopicLocal`
  // helper that added the pane to `state.panes` but never placed it in
  // a group → the pane was orphaned (invisible) and focus snapped back
  // to the previously-active pane. `reopenChatPane` has the full
  // fallback chain (focused group → first chat group → create new).
  const reopenChatPaneRef = useRef<((topicId: string, title: string, targetGroupId?: string, preview?: boolean) => void) | null>(null);
  // When the user creates a chat via a SPECIFIC group's "+ new chat" button,
  // reopenChatPane places it into that (possibly non-chat) group. The chat-sync
  // delta-add can materialize the same topic as an ORPHAN pane in the same
  // commit; without this guard the orphan-sync effect would bucket it into a
  // 'chat' group by type-affinity and race our targeted placement. We park the
  // pane id here so orphan-sync skips it for one tick, letting reopenChatPane win.
  const pendingTargetedChatRef = useRef<{ paneId: string } | null>(null);
  // A split asked for on the only pane of its group, waiting for the companion
  // chat to be created (see `handleSplitGroup`). Consumed by the effect that
  // watches the source group fill up, and only while `askedAt` is still fresh
  // (see companionSplit.ts for why it needs a deadline at all).
  const pendingCompanionSplitRef = useRef<{
    sourceGroupId: string;
    paneId: string;
    edge: 'left' | 'right' | 'top' | 'bottom';
    opts?: { fullRow?: boolean };
    askedAt: number;
  } | null>(null);

  // --- Stop streaming (closes pane locally if first-message stop) ---
  // Si toglie la pane solo se la chat è stata davvero buttata via, e a dirlo è
  // il server (`stopSession` risolve sul suo `cleared`).
  // Stable: memoized on `panes` and `topics`, it held the render it was born in,
  // and through it every earlier one with its map of all the chats.
  const handleStopStreaming = useStableCallback((paneId: string) => {
    const pane = panes.find(p => p.id === paneId);
    if (!pane?.topicId) return;
    const topic = topics[pane.topicId];
    if (!topic) return;
    void stopSession(topic.sessionKey).then((discarded) => {
      if (discarded) setPanes(prev => prev.filter(p => p.id !== paneId));
    });
  });

  // --- Sync terminal panes: remove stale, auto-add active terminals ---
  // Roster, prune e dormienti stanno in `useProjectTerminalSync`: possiede le
  // sue tre memorie e scrive SOLO `panes`.
  useProjectTerminalSync({ projectPath, topicsRef, onWSMessage, setPanes });

  // --- Browser panes (open / navigate / focus / close / split) ---
  // Tutto in `useProjectBrowserPanes`. Gli handler che gli servono nascono
  // centinaia di righe più in basso: per questo arrivano come ref.
  useProjectBrowserPanes({
    projectPath,
    topics,
    panes,
    groups,
    panesRef,
    groupsRef,
    focusedGroupIdRef,
    setGroups,
    setFocusedGroupId,
    onWSMessage,
    onBrowserNavigateUrl,
    handleAddPaneToGroupRef,
    handleAddPaneWhenEmptyRef,
    handleSplitGroupRef,
    handleClosePaneRef,
    updatePaneRef,
  });


  // Tabs of a worktree window that moved here (`adoptWorktreeTabs`); orphan-sync places them.
  useEffect(() => {
    const onAdopt = (e: Event) => {
      const detail = (e as CustomEvent<AdoptTabsDetail>).detail;
      if (detail?.projectPath !== projectPath) return;
      setPanes(prev => {
        const ids = new Set(prev.map(p => p.id));
        const add = detail.panes.filter(p => !ids.has(p.id));
        return add.length ? [...prev, ...add] : prev;
      });
    };
    window.addEventListener(ADOPT_TABS_EVENT, onAdopt);
    return () => window.removeEventListener(ADOPT_TABS_EVENT, onAdopt);
  }, [projectPath]);

  // --- Sync groups with panes (orphan-sync, immutable, no mutations) ---
  // La regola sta in `reconcileGroupsWithPanes` (puro, testato); qui resta solo
  // il ponte verso lo stato: leggere il fuoco dalla ref e parcheggiare la chat
  // di anteprima sostituita per l'effetto che la chiude.
  useEffect(() => {
    setGroups(prev => {
      const { groups: next, previewCloseTopicId } = reconcileGroupsWithPanes(
        prev,
        panes,
        focusedGroupIdRef.current,
        // Skip the pane that reopenChatPane is about to place into an explicit
        // target group — see pendingTargetedChatRef. Leaving it orphan for this
        // tick prevents type-affinity from claiming it into a 'chat' group.
        pendingTargetedChatRef.current?.paneId,
      );
      if (previewCloseTopicId) pendingPreviewCloseRef.current = previewCloseTopicId;
      return next;
    });
    // `groups` too, and not only `panes`: a group written by another path
    // (the empty-project migration) can list a pane this pass already placed,
    // and only a pass run AFTER that write can drop the duplicate. With nothing
    // to do the pass returns `prev` itself, so this re-run renders nothing.
  }, [panes, groups, focusedGroupIdRef]);

  // --- The second half of a postponed self-split ---
  // `handleSplitGroup` parks the gesture when the group holds a single pane and
  // asks for a companion chat; the chat is created on the server, so it lands a
  // few frames later. As soon as it has joined the group, replay the split: the
  // group now holds two panes, so it takes the ordinary route and no cell is
  // ever empty in between. The first chat that joins consumes the intent —
  // whichever one it is, splitting the pane out is still what was asked for.
  // An intent that went stale is dropped instead of replayed: see
  // companionSplit.ts for what a deadline-less one did hours later.
  useEffect(() => {
    const pending = pendingCompanionSplitRef.current;
    if (!pending) return;
    if (!companionSplitIsFresh(pending.askedAt, Date.now())) {
      pendingCompanionSplitRef.current = null;
      return;
    }
    const group = groups.find(g => g.id === pending.sourceGroupId);
    if (!group || group.paneIds.length < 2 || !group.paneIds.includes(pending.paneId)) return;
    pendingCompanionSplitRef.current = null;
    handleSplitGroupRef.current?.(
      pending.sourceGroupId,
      pending.paneId,
      pending.sourceGroupId,
      pending.edge,
      pending.opts,
    );
  }, [groups]);

  // --- Sync rows/heights with groups ---
  // Restore-active-chat is owned by `useProjectChatSync` via
  // `applyChatReconciliation.activateInGroup` (Commit 4) — the layout-side
  // effect that used to live here was redundant and has been removed.
  //
  // La regola sta in `reconcileRowsWithGroups` (puro, testato). `rows` e
  // `rowHeights` restano fuori dalle dipendenze perché sono l'OUTPUT di questa
  // passata, non il suo input — ora la firma della funzione lo dice al posto di
  // un commento, e i due `.current` sono i suoi argomenti.
  useEffect(() => {
    const next = reconcileRowsWithGroups(rowsRef.current, rowHeightsRef.current, groups);
    if (!next) return;
    setRows(next.rows);
    if (next.rowHeights) setRowHeights(next.rowHeights);
  }, [groups, rowsRef, rowHeightsRef]);

  // --- Migration: if no groups but we have panes, build defaults ---
  const migrated = useRef(false);
  useEffect(() => {
    if (migrated.current) return;
    if (groups.length === 0 && panes.length > 0) {
      migrated.current = true;
      const { groups: defaultGroups, rows: defaultRows } = buildDefaultGroups(panesRef.current);
      setGroups(defaultGroups);
      setRows(defaultRows);
    }
    // I CONTEGGI, non gli array: la migrazione scatta al più una volta
    // (`migrated.current`) e legge le pane da `panesRef.current`. Dipendere
    // dall'identità degli array rifarebbe partire l'effetto a ogni modifica di
    // una pane, per un lavoro che può accadere una volta sola.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups.length, panes.length]);

  // --- Reopen helper used by external-focus / pending-focus effects ---
  // Mirrors the inline `reopenTopic` in ProjectWindow.tsx (line 781-794):
  // just adds the pane stub if missing; group placement is handled by the
  // calling effect.
  //
  // Refuses to act on ids that don't resolve to a real topic. Without this
  // guard, the external-focus effect below would happily create
  // `chat:__agents__` panes (etc.) when the user clicks an App-level
  // utility tab — those pseudo-ids are NOT colons-prefixed (the only test
  // the caller used to do) so they slipped through and rendered as
  // "Topic not found" inside every open project window.
  // Reads `topicsRef`, not `topics`: a handler rebuilt on every topic update
  // and `focusOpenSingleton` (rebuilt on pane changes) kept each other's old
  // render scopes alive, one dead copy of the whole topics map per update.
  const reopenTopicLocal = useCallback(
    (topicId: string) => {
      const topic = topicsRef.current[topicId];
      if (!topic) return;
      // Cross-project leak guard: a topic that doesn't belong to THIS project
      // (standalone topic, or topic of a different project) must NEVER be
      // injected into this project's inner chat layout. Without this guard,
      // every project's external-focus effect picks up newly-focused topics
      // (e.g. after promoteDraft on a standalone draft) and adds them as
      // chat panes — duplicating the same chat across every open project.
      if (!isInProject(topic.projectPath, projectPath)) return;
      const paneId = createPaneId('chat', topicId);
      setPanes(prev => {
        if (prev.some(p => p.id === paneId)) return prev;
        return [
          ...prev,
          {
            id: paneId,
            type: 'chat' as PaneType,
            topicId,
            title: topic?.name || UNNAMED_CHAT,
            preview: false,
          },
        ];
      });
    },
    [topicsRef, projectPath],
  );

  // --- External focus: when focusedPanelId changes, route to chat pane ---
  // Only act on ids that actually identify a topic. App-level utility
  // panes (`__agents__`, `__dashboard__`, …) and other special pane ids
  // (project / browser / terminal / session-viewer / draft) are not
  // topics and must not trigger an inner chat-pane reopen.
  const lastFocusedPanelRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      focusedPanelId &&
      topics[focusedPanelId] &&
      isInProject(topics[focusedPanelId].projectPath, projectPath) &&
      focusedPanelId !== lastFocusedPanelRef.current
    ) {
      lastFocusedPanelRef.current = focusedPanelId;
      reopenTopicLocal(focusedPanelId);
      const chatPaneId = createPaneId('chat', focusedPanelId);
      const chatPane = panes.find(p => p.id === chatPaneId);
      if (chatPane) {
        const g = groups.find(g => g.paneIds.includes(chatPane.id));
        if (g) {
          setFocusedGroupId(g.id);
          if (g.activePaneId !== chatPane.id) {
            setGroups(prev => {
              const next = prev.map(gg =>
                gg.id === g.id ? { ...gg, activePaneId: chatPane.id } : gg,
              );
              return next.some((gg, i) => gg !== prev[i]) ? next : prev;
            });
          }
        }
      }
    }
  }, [focusedPanelId, topics, projectPath, panes, groups, reopenTopicLocal]);

  // --- Pending focus from external navigation ---
  //
  // Triggered when the App-level layer sets `pendingProjectFocus`
  // (handleQuickCreateTopic, promoteDraft, drag-move-into-project, …). The
  // payload pinpoints which topic should become the active chat pane inside
  // this project window.
  //
  // Previous implementation used `reopenTopicLocal` + an inline group-lookup
  // pass that only worked if the chat pane was already placed in a group.
  // For a freshly-created topic the pane stub was added to `state.panes` but
  // never placed in a group → orphaned/invisible → App-level focus snapped
  // back to whichever pane had it before. Now we delegate to `reopenChatPane`
  // (forward-ref'd at the top of this hook) which already has the full
  // fallback chain: existing-in-group → existing-orphan → fresh add into
  // focused chat group / first chat group / new chat group. The `onPendingFocusConsumed`
  // call fires unconditionally on the next tick so the App-level dispatcher
  // never gets stuck in a loop.
  useEffect(() => {
    if (!pendingFocusTopicId) return;
    const t = topics[pendingFocusTopicId];
    if (!t || !isInProject(t.projectPath, projectPath)) {
      // Cross-project: not for us. Consume to break the App-level loop.
      onPendingFocusConsumed?.();
      return;
    }
    reopenChatPaneRef.current?.(pendingFocusTopicId, t.name || UNNAMED_CHAT, pendingFocusTargetGroupId, pendingFocusPreview);
    onPendingFocusConsumed?.();
  }, [pendingFocusTopicId, pendingFocusTargetGroupId, pendingFocusPreview, topics, projectPath, onPendingFocusConsumed]);

  // --- Default focused group ---
  useEffect(() => {
    const next = fallbackFocusedGroupId(focusedGroupId, groups);
    if (next !== focusedGroupId) setFocusedGroupId(next);
  }, [focusedGroupId, groups]);

  // --- Handlers ---

  const handleActivatePane = useCallback(
    (groupId: string, paneId: string) => {
      setFocusedGroupId(groupId);
      setGroups(prev => prev.map(g => (g.id === groupId ? { ...g, activePaneId: paneId } : g)));
      onFocusPanel(wrapperPaneId);
    },
    [onFocusPanel, wrapperPaneId],
  );

  // --- Close / replace / reclaim (`useProjectPaneClose`) ---
  const { replacePane, handleClosePaneNow, reclaimBrowserPane, handleClosePane } = useProjectPaneClose({
    projectPath, topics, panes, groups, frontOnlyOnTop, pushClosedTab, removeClosedTab, tr,
    setPanes, setGroups, setRows, setRowHeights, setFocusedGroupId,
    panesRef, groupsRef, rowsRef, rowHeightsRef, focusedGroupIdRef, handleClosePaneRef,
  });

  const restoreClosedRecord = useCallback(async (record: ClosedTabRecord) => {
    try {
      const pane = await reopenClosedTab(record);
      // Id-dedup guard (same pattern as the undo path / reopenChatPane): the
      // pane may already be open (reopened via the sidebar between close and
      // this restore) — re-adding would duplicate the id in panes[] and
      // group.paneIds (React key collision).
      setPanes(prev => (prev.some(p => p.id === pane.id) ? prev : [...prev, pane]));
      // Reopening a project chat restores open == non-archived.
      if (pane.type === 'chat' && pane.topicId) {
        window.dispatchEvent(new CustomEvent('topic-unarchive-on-open', { detail: { topicId: pane.topicId } }));
      }
      setGroups(prev => {
        // Already in a group (reopened meanwhile, or a sidebar click on a pane
        // the window restored as a background tab): what was asked is to see
        // it, so it becomes the active tab. Leaving it where it was is how a
        // click on a project's browser brought up the project and not the page.
        const host = prev.find(g => g.paneIds.includes(pane.id));
        if (host) {
          return host.activePaneId === pane.id
            ? prev
            : prev.map(g => (g.id === host.id ? { ...g, activePaneId: pane.id } : g));
        }
        const targetGroup = prev.find(g => g.id === record.groupId) || prev[0];
        if (!targetGroup) return prev;
        const insertIdx = Math.min(record.groupIndex, targetGroup.paneIds.length);
        const newPaneIds = [...targetGroup.paneIds];
        newPaneIds.splice(insertIdx, 0, pane.id);
        return prev.map(g =>
          g.id === targetGroup.id ? { ...g, paneIds: newPaneIds, activePaneId: pane.id } : g,
        );
      });
    } catch (err) {
      console.warn('[ProjectWindow] Failed to reopen closed tab:', err);
    }
  }, []);

  // Listen for the reopen-closed-tab event (fired by usePanelLifecycle's
  // handleReopenClosedTab — ⌘⇧U pops the GLOBAL stack there and routes the
  // record here). Claim protocol: the event carries the record in detail;
  // only the window whose projectPath matches restores it and
  // preventDefault()s so the dispatcher knows to consume the record off the
  // stack. Previously this handler ignored detail and popped the global top
  // itself — so ANY project window restored its own last-closed tab (often a
  // foreign record), and with N windows open N pops raced on one stack.
  useEffect(() => {
    const handler = (e: Event) => {
      const record = (e as CustomEvent<ClosedTabRecord>).detail;
      if (!record || !isInProject(record.projectPath, projectPath)) return; // not ours
      e.preventDefault(); // claim — dispatcher removes the record from the stack
      void restoreClosedRecord(record);
    };
    window.addEventListener('reopen-closed-tab', handler);
    return () => window.removeEventListener('reopen-closed-tab', handler);
  }, [restoreClosedRecord, projectPath]);

  // Focus a pane that ALREADY lives inside this project (sidebar click on a
  // project-owned browser/terminal). usePanelLifecycle can only focus the
  // project PANE — which tab is active inside a group is project-layout state,
  // so the request arrives here via the same claim protocol as
  // reopen-closed-tab: only the window whose projectPath matches AND actually
  // hosts the pane activates it (and preventDefault()s).
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ projectPath?: string; paneId?: string }>).detail;
      if (!detail?.paneId || detail.projectPath !== projectPath) return;
      const owner = groups.find(g => g.paneIds.includes(detail.paneId!));
      if (!owner) return; // not mounted in this window — leave unclaimed
      e.preventDefault();
      // Membership checked again on `prev`: a request replayed at mount (the
      // parked one below) reads the groups of the mount, and a pane that the
      // same mount's reconcile is removing must not become the active tab of a
      // group that no longer holds it.
      setGroups(prev => prev.map(g =>
        g.id === owner.id && g.paneIds.includes(detail.paneId!) && g.activePaneId !== detail.paneId
          ? { ...g, activePaneId: detail.paneId! }
          : g,
      ));
      setFocusedGroupId(owner.id);
    };
    window.addEventListener('topics:focus-project-pane', handler);
    return () => window.removeEventListener('topics:focus-project-pane', handler);
  }, [groups, projectPath]);

  // The same request, parked by openBrowserPane because this window was not
  // mounted when it came. Replayed after the other effects of the mount: the
  // chat sync restores the saved active chat in this same flush, and a pane
  // activated before it loses to it (see the parked navigates in
  // useProjectBrowserPanes).
  useEffect(() => {
    const parked = drainProjectPaneFocus(projectPath);
    if (parked.length === 0) return;
    queueMicrotask(() => {
      for (const paneId of parked) {
        tracePaneAttach('parked focus drained', { projectPath, paneId });
        const request = new CustomEvent('topics:focus-project-pane', { detail: { projectPath, paneId }, cancelable: true });
        window.dispatchEvent(request);
        // Closed somewhere else between the row and the click: the project opens
        // without it, and says so instead of showing another tab in silence.
        if (!request.defaultPrevented && paneId.startsWith('browser:')) toast.info(tr('app.pageGone'));
      }
    });
  }, [projectPath, toast, tr]);

  // Drain any reopen parked for THIS project by openBrowserPane's not-open path:
  // when a pinned browser is reopened while its ProjectWindow is closed, that
  // handler opens the project (handleProjectClick) AND enqueues the synthetic
  // record here. This runs on mount — once the freshly-opened window exists — and
  // restores the browser with its url, closing the async open→mount gap that the
  // one-shot 'reopen-closed-tab' event (dispatched before mount) would have missed.
  useEffect(() => {
    const parked = drainProjectBrowserReopens(projectPath);
    for (const rec of parked) void restoreClosedRecord(rec);
  }, [projectPath, restoreClosedRecord]);

  // Listen for Cmd+W → close-focused-pane: when this project is the App-
  // focused panel, close its inner active sub-tab instead of letting the
  // App-level handler close the whole project. preventDefault marks the
  // event handled so App falls through.
  handleClosePaneRef.current = handleClosePane;
  // ⌘W asks what the tab's × asks: a working sub-agent's terminal is another
  // session's work (SUBAGENT-20). Without this the shortcut closed it silently.
  const confirmTerminalStop = useConfirmTerminalStop();
  const confirmTerminalStopRef = useRef(confirmTerminalStop);
  confirmTerminalStopRef.current = confirmTerminalStop;
  useEffect(() => {
    const handler = (e: Event) => {
      const ce = e as CustomEvent<{ panelId?: string }>;
      if (ce.detail?.panelId !== wrapperPaneId) return;
      const fgid = focusedGroupIdRef.current;
      if (!fgid) return;
      const group = groupsRef.current.find(g => g.id === fgid);
      if (!group?.activePaneId) return;
      ce.preventDefault();
      const paneId = group.activePaneId;
      const sessionId = getTerminalSessionFromPaneId(paneId);
      if (!sessionId) { handleClosePaneRef.current?.(fgid, paneId); return; }
      void confirmTerminalStopRef.current(sessionId).then((ok) => { if (ok) handleClosePaneRef.current?.(fgid, paneId); });
    };
    window.addEventListener('close-focused-pane', handler);
    return () => window.removeEventListener('close-focused-pane', handler);
  }, [wrapperPaneId, focusedGroupIdRef, groupsRef]);

  // The column's circle on a chat open in THIS window: close it here, through
  // the window's own close, so the row and the tab agree (see lib/closedRows).
  useEffect(() => {
    const handler = (e: Event) => {
      const { projectPath: target, paneIds, now } = (e as CustomEvent<CloseProjectInnerPaneDetail>).detail ?? {};
      if (target !== projectPath || !paneIds?.length) return;
      for (const paneId of paneIds) {
        const group = groupsRef.current.find(g => g.paneIds.includes(paneId));
        if (!group) continue;
        e.preventDefault();
        if (now) handleClosePaneNow(group.id, paneId);
        else handleClosePaneRef.current?.(group.id, paneId);
        return;
      }
    };
    window.addEventListener(CLOSE_PROJECT_INNER_PANE_EVENT, handler);
    return () => window.removeEventListener(CLOSE_PROJECT_INNER_PANE_EVENT, handler);
  }, [projectPath, groupsRef, handleClosePaneNow]);

  // The same page was closed in another window or on another device: it goes from here too, with nothing to undo.
  useEffect(() => {
    const handler = (e: Event) => {
      const { contextId } = (e as CustomEvent<{ contextId?: string }>).detail ?? {};
      if (contextId) reclaimBrowserPane(createPaneId('browser', contextId));
    };
    window.addEventListener(PAGE_CLOSED_ELSEWHERE_EVENT, handler);
    return () => window.removeEventListener(PAGE_CLOSED_ELSEWHERE_EVENT, handler);
  }, [reclaimBrowserPane]);

  // A project singleton view has one id per project (PANE-AUTH-04): opening it
  // again focuses the open one instead of minting a second pane with that id.
  // One that sits in no group yet is placed by orphan-sync.
  // Reads the mirrors at the call, so it stays stable: see `reopenTopicLocal`.
  const focusOpenSingleton = useCallback((type: PaneType): string | null => {
    if (!isProjectSingletonPaneType(type)) return null;
    const open = panesRef.current.find(p => p.type === type);
    if (!open) return null;
    const holder = groupsRef.current.find(g => g.paneIds.includes(open.id));
    if (holder) {
      setFocusedGroupId(holder.id);
      setGroups(prev => prev.map(g => (g.id === holder.id ? { ...g, activePaneId: open.id } : g)));
    }
    return open.id;
  }, [panesRef, groupsRef]);

  const handleAddPaneToGroup = useCallback(
    async (groupId: string, type: PaneType, subType?: string, paneKey?: string) => {
      const config = getPaneConfig(type);
      // Reopening one is the ONLY thing that lifts its tombstone. Without this,
      // a view closed once could never be reopened for the tombstone's whole
      // lifetime - the hydrate would keep filtering it straight back out.
      if (type !== 'chat' && type !== 'terminal' && type !== 'browser') {
        clearViewTombstone(projectPath, type);
      }
      const openSingleton = focusOpenSingleton(type);
      if (openSingleton) return openSingleton;
      // One empty new tab per project is enough: the «+» goes to it. One with something written in it is somebody's work.
      const unused = type === 'browser' && !paneKey && panesRef.current.find(p => isUnusedNewTab(p) && !isPaneClosing(p.id));
      const holder = unused && groupsRef.current.find(g => g.paneIds.includes(unused.id));
      if (unused && holder) {
        setFocusedGroupId(holder.id);
        setGroups(prev => prev.map(g => (g.id === holder.id ? { ...g, activePaneId: unused.id } : g)));
        return unused.id;
      }
      if (config.singleton) {
        const targetGroup = groups.find(g => g.id === groupId);
        const groupPaneIds = new Set(targetGroup?.paneIds || []);
        const existingInGroup = panes.find(p => p.type === type && groupPaneIds.has(p.id));
        if (existingInGroup) {
          setFocusedGroupId(groupId);
          setGroups(prev =>
            prev.map(gg => (gg.id === groupId ? { ...gg, activePaneId: existingInGroup.id } : gg)),
          );
          return;
        }
      }

      let paneId: string;
      let paneTitle: string;

      if (type === 'terminal') {
        const termType = normalizeTerminalAgent(subType);
        paneTitle = TERMINAL_AGENT_LABELS[termType];
        const body = buildTerminalSessionBody(termType, { cwd: projectPath, skipPermissions: claudeSkipPermissions });
        const data = await createTerminalSession(body, toast, tr);
        if (!data) return;
        paneId = createPaneId('terminal', data.id);
        paneTitle = data.name || paneTitle;
      } else {
        // paneKey makes the id deterministic (browser panes use it so a
        // terminal-originated open registers its CDP target under the same
        // `term-<id>` the server's observe/act routes resolve to).
        paneId = isProjectSingletonPaneType(type)
          ? createProjectSingletonPaneId(projectPath, type)
          : createPaneId(type, paneKey);
        // A browser with no page has no name yet: the tab says it is new.
        paneTitle = type === 'browser' ? '' : config.label;
        // Re-opening a browser retracts any close tombstone for its context, so
        // the seed filter above won't suppress it on the next reload. Symmetric
        // with clearTerminalTombstone on the terminal reopen path.
        if (type === 'browser') {
          const ctx = getBrowserContextFromPaneId(paneId);
          if (ctx) clearBrowserTombstone(ctx);
        }
      }

      // A browser pane is a DURABLE resource (a live WebContentsView the user —
      // or an agent — drives over many turns), not a throwaway single-click
      // preview like a file. Born non-preview so the persistence-save effect
      // (which drops `preview` panes from nonChatPanes) actually persists it and
      // its url — without this, an agent-opened browser tab vanished on every
      // app reload. Mirrors how `terminal` is treated, and how the standalone
      // path already pins every browser pane (usePaneOrdering effectivePinnedIds).
      const isDurableResource = type === 'terminal' || type === 'browser';
      const newPane: Pane = {
        id: paneId,
        type,
        title: paneTitle,
        preview: isDurableResource ? false : true,
        ...(type === 'terminal' && subType ? { terminalType: normalizeTerminalAgent(subType) } : {}),
      };

      const targetGroup = groups.find(g => g.id === groupId);
      const groupPanes =
        targetGroup?.paneIds.map(id => panes.find(p => p.id === id)).filter((p): p is Pane => !!p) || [];
      const existingPreview =
        !isDurableResource ? findPreviewPane(groupPanes.filter(p => p.type === type), newPane.id) : null;

      if (existingPreview) {
        setPanes(prev => prev.map(p => (p.id === existingPreview.id ? newPane : p)));
        setGroups(prev =>
          prev.map(g =>
            g.id === groupId
              ? {
                  ...g,
                  paneIds: replacePaneInGroup(g.paneIds, existingPreview.id, newPane.id),
                  activePaneId: newPane.id,
                }
              : g,
          ),
        );
      } else {
        setPanes(prev => (prev.some(p => p.id === newPane.id) ? prev : [...prev, newPane]));
        setGroups(prev => {
          const result = prev
            .map(g => {
              if (g.id === groupId) {
                return {
                  ...g,
                  paneIds: g.paneIds.includes(newPane.id) ? g.paneIds : [...g.paneIds, newPane.id],
                  activePaneId: newPane.id,
                };
              }
              if (g.paneIds.includes(newPane.id)) {
                const filtered = g.paneIds.filter(id => id !== newPane.id);
                return {
                  ...g,
                  paneIds: filtered,
                  activePaneId:
                    g.activePaneId === newPane.id ? filtered[0] || g.activePaneId : g.activePaneId,
                };
              }
              return g;
            })
            .filter(g => g.paneIds.length > 0);
          return result;
        });
      }
      setFocusedGroupId(groupId);
      return paneId;
    },
    [panes, groups, projectPath, claudeSkipPermissions, toast, tr, focusOpenSingleton],
  );

  // Pin the latest handleAddPaneToGroup into the forward-declared ref so the
  // browser-navigate listener (mounted earlier in this hook) can invoke it
  // without needing to be re-registered every render.
  handleAddPaneToGroupRef.current = handleAddPaneToGroup;

  const handleAddPaneWhenEmpty = useCallback(
    // `paneKey` come in `handleAddPaneToGroup`: una pane browser deve poter
    // nascere legata al SUO contextId (`browser:<ctx>`), altrimenti chi la
    // apre non la ritrova e l'agente non la sa pilotare. Il menu «+» non lo
    // passa e ottiene l'id casuale di prima.
    async (type: PaneType, subType?: string, paneKey?: string) => {
      const config = PANE_CONFIG[type];
      if (!config || config.fixed) return;
      // The OTHER opening door - a project with no groups yet. It has to lift
      // the tombstone too, or a view closed once stays unopenable from here.
      if (type !== 'chat' && type !== 'terminal' && type !== 'browser') {
        clearViewTombstone(projectPath, type);
      }
      const openSingleton = focusOpenSingleton(type);
      if (openSingleton) return openSingleton;

      let paneId: string;
      let paneTitle: string;

      if (type === 'terminal') {
        const termType = normalizeTerminalAgent(subType);
        paneTitle = TERMINAL_AGENT_LABELS[termType];
        const body = buildTerminalSessionBody(termType, { cwd: projectPath, skipPermissions: claudeSkipPermissions });
        const data = await createTerminalSession(body, toast, tr);
        if (!data) return;
        paneId = createPaneId('terminal', data.id);
        paneTitle = data.name || paneTitle;
      } else {
        paneId = isProjectSingletonPaneType(type)
          ? createProjectSingletonPaneId(projectPath, type)
          : createPaneId(type, paneKey);
        // A browser with no page has no name yet: the tab says it is new.
        paneTitle = type === 'browser' ? '' : config.label;
      }

      const newGroupId = createGroupId();
      const newPane: Pane = {
        id: paneId,
        type,
        title: paneTitle,
        preview: false,
        ...(type === 'terminal' && subType ? { terminalType: normalizeTerminalAgent(subType) } : {}),
      };
      const newGroup: PaneGroup = {
        id: newGroupId,
        type: paneTypeToGroupType(type),
        paneIds: [newPane.id],
        activePaneId: newPane.id,
      };
      setPanes(prev => (prev.some(p => p.id === newPane.id) ? prev : [...prev, newPane]));
      setGroups(prev => {
        const cleaned = prev
          .map(g => {
            if (!g.paneIds.includes(newPane.id)) return g;
            const filtered = g.paneIds.filter(id => id !== newPane.id);
            return {
              ...g,
              paneIds: filtered,
              activePaneId:
                g.activePaneId === newPane.id ? filtered[0] || g.activePaneId : g.activePaneId,
            };
          })
          .filter(g => g.paneIds.length > 0);
        return [...cleaned, newGroup];
      });
      setFocusedGroupId(newGroupId);
      return paneId;
    },
    [projectPath, claudeSkipPermissions, toast, tr, focusOpenSingleton],
  );

  // Pinned each render, come `handleAddPaneToGroupRef`: l'effetto browser è
  // montato in cima a questo hook e questo handler nasce qui, ~700 righe sotto.
  handleAddPaneWhenEmptyRef.current = handleAddPaneWhenEmpty;

  // --- Pending pane request from sidebar ---
  // ONE PANE PER REQUEST. The effect runs again on every new group and on every
  // draw of App (the callback that clears the request is new each time): a draw
  // between the answer and the clearing opened a second tab for one ⌘T.
  const servedRequestRef = useRef<object | null>(null);
  const servePendingPane = useCallback(() => {
    if (pendingPane) {
      if (pendingPaneRequest && servedRequestRef.current === pendingPaneRequest) return;
      servedRequestRef.current = pendingPaneRequest ?? null;
      if (pendingPane === 'terminal' && pendingTerminalSessionId) {
        const paneId = createPaneId('terminal', pendingTerminalSessionId);
        const existing = panes.find(p => p.id === paneId);
        if (existing) {
          const g = groups.find(g => g.paneIds.includes(paneId));
          if (g) {
            setFocusedGroupId(g.id);
            setGroups(prev => prev.map(gg => (gg.id === g.id ? { ...gg, activePaneId: paneId } : gg)));
          }
        } else {
          const newPane: Pane = { id: paneId, type: 'terminal', title: 'Terminal', preview: false };
          setPanes(prev => (prev.some(p => p.id === paneId) ? prev : [...prev, newPane]));
          const targetGroupId = pendingPaneGroupId(groups, focusedGroupId, pendingNearPaneId);
          if (targetGroupId) {
            setFocusedGroupId(targetGroupId);
            setGroups(prev =>
              prev
                .map(g => {
                  if (g.id === targetGroupId) {
                    return {
                      ...g,
                      paneIds: g.paneIds.includes(paneId) ? g.paneIds : [...g.paneIds, paneId],
                      activePaneId: paneId,
                    };
                  }
                  if (g.paneIds.includes(paneId)) {
                    const filtered = g.paneIds.filter(id => id !== paneId);
                    return {
                      ...g,
                      paneIds: filtered,
                      activePaneId:
                        g.activePaneId === paneId ? filtered[0] || g.activePaneId : g.activePaneId,
                    };
                  }
                  return g;
                })
                .filter(g => g.paneIds.length > 0),
            );
          }
        }
        onPendingPaneConsumed?.();
        return;
      }
      const targetGroupId = pendingPaneGroupId(groups, focusedGroupId, pendingNearPaneId);
      const subType = pendingPane === 'terminal' ? pendingTerminalType : undefined;
      if (targetGroupId) {
        handleAddPaneToGroup(targetGroupId, pendingPane, subType);
      } else {
        handleAddPaneWhenEmpty(pendingPane, subType);
      }
      onPendingPaneConsumed?.();
    }
  }, [
    pendingPane,
    pendingTerminalSessionId,
    pendingTerminalType,
    pendingNearPaneId,
    pendingPaneRequest,
    groups,
    focusedGroupId,
    panes,
    handleAddPaneToGroup,
    handleAddPaneWhenEmpty,
    onPendingPaneConsumed,
  ]);
  // A new tab in a window already here is made in the layout phase: a passive
  // effect runs in a later task, and the letter typed right after ⌘T fell into
  // the tab being left. A window that is mounting keeps its order: the effects
  // above settle its groups first.
  const settledRef = useRef(false);
  useLayoutEffect(() => {
    if (settledRef.current && pendingPane === 'browser' && pendingPaneRequest) servePendingPane();
  }, [pendingPane, pendingPaneRequest, servePendingPane]);
  useEffect(() => {
    settledRef.current = true;
    servePendingPane();
  }, [servePendingPane]);

  // --- File-event handlers (refs-only — stable) ---

  // --- File / diff / process-log opening ---
  // Tre handler quasi identici + i loro listener globali stanno in
  // `useProjectFileOpen`; la regola di collocazione è `planOpenPane` (puro).
  const { openFile: handleOpenFile, openDiff: handleOpenDiff, openProcessLog: handleOpenProcessLog } =
    useProjectFileOpen({
      wrapperPaneId,
      panesRef,
      groupsRef,
      focusedGroupIdRef,
      focusedPanelIdRef,
      setPanes,
      setGroups,
      setFocusedGroupId,
    });


  // --- Close replaced preview pane ---
  // Intentionally NO dependency array: this must run AFTER EVERY COMMIT to drain
  // the `pendingPreviewCloseRef` flag that the orphan-sync effect sets during a
  // preview-replace. The set-then-clear guard makes it a no-op on renders where
  // the flag is null, so there's no update loop. `[]` (the lint suggestion)
  // would run it only once at mount and miss every later replace.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- deliberate run-every-commit drain of pendingPreviewCloseRef; guarded by the null check so it doesn't loop
  useEffect(() => {
    if (pendingPreviewCloseRef.current) {
      const id = pendingPreviewCloseRef.current;
      pendingPreviewCloseRef.current = null;
      setPanes(prev => prev.filter(p => !(p.type === 'chat' && p.topicId === id)));
    }
  });

  // --- Pin / settings / pop-out ---

  const handlePinPane = useCallback((_groupId: string, paneId: string) => {
    setPanes(prev => prev.map(p => (p.id === paneId ? { ...p, preview: false } : p)));
  }, []);

  // Single-arg variant of `handlePinPane` for callsites that don't have a
  // groupId handy (e.g. renderPane preview-pin in ProjectWindow). Produces
  // the SAME state transition as the inline `setPanes(prev => prev.map(...))`
  // it replaces.
  const pinPaneById = useCallback((paneId: string) => {
    setPanes(prev => prev.map(p => (p.id === paneId ? { ...p, preview: false } : p)));
  }, []);

  const handlePaneSettings = useCallback(
    (paneId: string) => {
      const pane = panes.find(p => p.id === paneId);
      if (pane?.topicId) onOpenPaneSettings(pane.topicId);
    },
    [panes, onOpenPaneSettings],
  );

  // A tab torn off into its own window leaves the project, whatever started it
  // and whether or not this project was mounted then: drawn here as well, it
  // would be two live copies of the same tab (WINDOW-01, WINDOW-06).
  const tornOff = usePaneStore(useShallow((s) => Object.values(s.panes)
    .filter((p) => isInProject(p.projectPath, projectPath) && p.type !== 'project'
      && isWindowSpace(p.spaceId) && s.spaces[p.spaceId!] && !s.spaces[p.spaceId!].deleted)
    .map((p) => p.topicId ?? p.id)));
  useEffect(() => {
    if (tornOff.length === 0) return;
    const away = (p: Pane) => tornOff.includes(p.topicId ?? p.id);
    setPanes(prev => (prev.some(away) ? prev.filter(p => !away(p)) : prev));
  }, [tornOff, panes]);

  // And comes back when its window is gone, or when asked back. In two steps, so
  // the tab is always in one place at least: first it is in this layout, only
  // then it stops being a tab of the main window. Chats too: the store holds it
  // until a project, mounted now or later, has it, so no signal can be missed.
  const strays = usePaneStore(useShallow((s) => (s.groups['group:default']?.paneIds ?? [])
    .map((id) => s.panes[id])
    .filter((p) => isProjectTabOut(p) && isInProject(p.projectPath, projectPath)
      && !(isWindowSpace(p.spaceId) && s.spaces[p.spaceId!] && !s.spaces[p.spaceId!].deleted))));
  useEffect(() => {
    const missing = strays.filter((s) => !panes.some((p) => p.id === paneIdInProject(s)));
    if (missing.length > 0) {
      setPanes(prev => [...prev, ...missing
        .filter((m) => !prev.some((p) => p.id === paneIdInProject(m)))
        .map(({ spaceId: _space, stableKey: _brand, ...pane }): Pane => (pane.type === 'chat'
          ? { id: paneIdInProject(pane), type: 'chat', topicId: pane.id, title: pane.title ?? '', preview: false }
          : { ...pane, title: pane.title ?? '', preview: false }))]);
    }
    for (const s of strays) {
      if (panes.some((p) => p.id === paneIdInProject(s))) releaseStray(s.id);
    }
  }, [strays, panes]);

  // The one asked back comes to the front, once it has a cell.
  useEffect(() => {
    for (const g of groups) {
      for (const id of g.paneIds) {
        if (!takeAskedInFront(id)) continue;
        setGroups(prev => prev.map(gg => (gg.id === g.id ? { ...gg, activePaneId: id } : gg)));
        setFocusedGroupId(g.id);
      }
    }
  }, [groups]);

  useEffect(() => registerProjectPanes(projectPath, () => panesRef.current ?? []), [projectPath, panesRef]);

  const handlePanePopOut = useCallback(
    (paneId: string) => {
      const pane = panes.find(p => p.id === paneId);
      if (!pane) return;
      if (requestTearOff([pane.topicId ?? pane.id])) return;
      if (!pane.topicId) return;
      const topicId = pane.topicId;
      // Remove the source pane only if a window actually opened — see popOutTopic.
      void popOutTopic(topicId).then((opened) => {
        if (opened) setPanes(prev => prev.filter(p => p.id !== paneId));
      });
    },
    [panes],
  );

  // --- Reorder + move + split ---

  const handleReorderGroupPanes = useCallback((groupId: string, newPaneIds: string[]) => {
    setGroups(prev => prev.map(g => (g.id === groupId ? { ...g, paneIds: newPaneIds } : g)));
  }, []);

  const handleMovePaneBetweenGroups = useCallback(
    (sourceGroupId: string, targetGroupId: string, paneId: string, insertIdx: number) => {
      setGroups(prev =>
        movePaneBetweenGroups(prev, sourceGroupId, targetGroupId, paneId, insertIdx),
      );
      setFocusedGroupId(targetGroupId);
    },
    [],
  );

  const handleSplitGroup = useCallback(
    (
      sourceGroupId: string,
      paneId: string,
      targetGroupId: string,
      edge: 'left' | 'right' | 'top' | 'bottom',
      // Vertical (top/bottom) splits default to a SINGLE-COLUMN vertical stack
      // ("in basso a una singola split tab") — the soloed pane lands under just
      // the target's column. `fullRow: true` (the container's full-width drop
      // strips) inserts a new row spanning EVERY column ("in basso a tutte le
      // tab"). Horizontal (left/right) splits ignore this flag.
      opts?: { fullRow?: boolean },
    ) => {
      const pane = panes.find(p => p.id === paneId);
      if (!pane) return;
      const isVertical = edge === 'top' || edge === 'bottom';
      const fullRow = isVertical && !!opts?.fullRow;
      const columnSplit = isVertical && !fullRow;

      // SELF-SPLIT OF A SINGLE-PANE GROUP, and the companion it needs.
      //
      // The pane is about to move into the new group, which would leave the
      // source group empty (the orphan pass then deletes it and the split is
      // undone in the same breath). It used to keep a DRAFT chat there, copying
      // what the standalone pool does — but a draft is a standalone creature:
      // this window has no topic to draw for one (`ProjectWindow.renderPane`
      // showed "Topic not found" in that cell) and nothing persists it, so the
      // whole split collapsed back to one cell on the next reload. Inside a
      // project a new chat is a REAL topic, the same one "+ new chat" creates.
      //
      // It arrives asynchronously, so the split is POSTPONED, not performed
      // with a hole in the layout: the intent is parked and the effect below
      // replays it once the companion has joined the group. The replay then
      // takes the ordinary route (two panes in the group, nothing ever empty).
      // A fullRow move IS still meaningful for a solo group (the pane moves to
      // a new spanning row), so it keeps going without a companion.
      if (sourceGroupId === targetGroupId && !fullRow) {
        const sourceGroup = groups.find(g => g.id === sourceGroupId);
        if (sourceGroup && sourceGroup.paneIds.length <= 1) {
          if (!onNewChat) return;
          pendingCompanionSplitRef.current = { sourceGroupId, paneId, edge, opts, askedAt: Date.now() };
          onNewChat(sourceGroupId, { companion: true });
          return;
        }
      }

      // Enforce the grid limits before any state mutation (setGroups below) so
      // we never strand an orphan group that no row/stack places:
      //  - left/right: cap columns per row (MAX_COLS_PER_ROW)
      //  - column vertical split: cap the target column's stack depth
      //  - full-width row: cap total rows (MAX_ROWS)
      const curRowsForLimit = rowsRef.current;
      if (edge === 'left' || edge === 'right') {
        // Resolve through locateGroup so a STACKED target counts its HOST
        // row — a plain `groupIds.includes` walk misses cellStacks members
        // and skipped the cap entirely for them.
        const targetLoc = locateGroup(curRowsForLimit, targetGroupId);
        const targetRow = targetLoc ? curRowsForLimit[targetLoc.rowIdx] : undefined;
        if (targetRow && targetRow.groupIds.length >= MAX_COLS_PER_ROW) return;
      } else if (columnSplit) {
        if (isColumnStackFull(curRowsForLimit, targetGroupId)) return;
      } else if (curRowsForLimit.length >= MAX_ROWS) {
        return;
      }

      // Split is undoable: snapshot the layout slices (plain data) — ⌘Z
      // after a split used to silently undo the previous CLOSE instead. The
      // orphan-pane / [groups] sync effects re-home anything that changed
      // between split and undo, so a wholesale restore is safe.
      {
        const prevGroupsSnap = groupsRef.current;
        const prevRowsSnap = rowsRef.current;
        const prevHeightsSnap = rowHeightsRef.current;
        const prevFocusedSnap = focusedGroupIdRef.current;
        pushUndo({
          description: tr('layout.undo.splitPane'),
          undo: () => {
            setGroups(prevGroupsSnap);
            setRows(prevRowsSnap);
            setRowHeights(prevHeightsSnap);
            setFocusedGroupId(prevFocusedSnap);
          },
          redo: () => {
            handleSplitGroupRef.current?.(sourceGroupId, paneId, targetGroupId, edge, opts);
          },
        });
      }

      // Dispatched here, past every guard above, so a no-op split never
      // flashes the native browser views. See paneReflow.ts for the full
      // rationale.
      notifyPaneReflow();

      const newGroupId = createGroupId();
      const newGroup: PaneGroup = {
        id: newGroupId,
        paneIds: [paneId],
        activePaneId: paneId,
        type: paneTypeToGroupType(pane.type),
      };

      setGroups(prev => [...detachPaneFromGroups(prev, sourceGroupId, paneId), newGroup]);

      if (edge === 'left' || edge === 'right') {
        setRows(prev => {
          // Locate the target through locateGroup — a group STACKED inside a
          // column's cellStacks is never in row.groupIds, so the old
          // `row.groupIds.indexOf(targetGroupId)` walk touched no row and
          // stranded the new group (the [groups] sync effect then appended
          // it to the END of row 0: "Split Right from a stacked group lands
          // in a far-away corner"). The new column is inserted beside the
          // target's HOST column, mirroring how the columnSplit branch
          // already resolves stacked targets via addGroupToColumnStack.
          const loc = locateGroup(prev, targetGroupId);
          if (!loc) return prev; // sync effect places the orphan (legacy fallback)
          return prev.map((row, i) => {
            if (i !== loc.rowIdx) return row;
            const newGroupIds = [...row.groupIds];
            const insertAt = edge === 'left' ? loc.colIdx : loc.colIdx + 1;
            newGroupIds.splice(insertAt, 0, newGroupId);
            // Split the TARGET column's width with the new group; leave every
            // other column's width untouched. (Was `1/n` — flattened a manual
            // resize on every split. See gridWidths.ts.)
            const newWidths = splitColumnWidths(row.widths, loc.colIdx, insertAt);
            return { ...row, groupIds: newGroupIds, widths: newWidths };
          });
        });
      } else if (columnSplit) {
        // SINGLE-COLUMN vertical split: stack the soloed group under (bottom)
        // or over (top) just the target's column via cellStacks. No new row,
        // no rowHeights change — the stack's own heights live in cellStacks,
        // so sibling columns stay full-height. This is the fix for "splitting a
        // tab to the bottom moved it under EVERY column".
        setRows(prev => addGroupToColumnStack(prev, targetGroupId, newGroupId, edge));
      } else {
        // FULL-WIDTH row insert ("in basso/in alto a tutte le tab"). Compute
        // the indices OUTSIDE the updaters and queue setRows + setRowHeights as
        // siblings (handleReorderRows pattern) — updaters must be pure, and
        // StrictMode's double-invocation would otherwise queue the height split
        // twice, corrupting rowHeights. `targetGroupId` may be empty (the
        // container's top/bottom strip, which means "above the first row" /
        // "below the last row"); fall back to the first/last row then.
        const rowsNow = rowsRef.current;
        let targetRowIdx = rowsNow.findIndex(row => row.groupIds.includes(targetGroupId));
        if (targetRowIdx === -1) targetRowIdx = edge === 'top' ? 0 : rowsNow.length - 1;
        const insertAt = edge === 'top' ? targetRowIdx : targetRowIdx + 1;
        setRows(prev => {
          let idx = prev.findIndex(row => row.groupIds.includes(targetGroupId));
          if (idx === -1) idx = edge === 'top' ? 0 : prev.length - 1;
          const at = edge === 'top' ? idx : idx + 1;
          const newRows = [...prev];
          newRows.splice(at, 0, { groupIds: [newGroupId], widths: [1] });
          return newRows;
        });
        setRowHeights(prevH => {
          const newHeights = [...prevH];
          const donorIdx = Math.max(0, Math.min(targetRowIdx, newHeights.length - 1));
          const halfHeight = (newHeights[donorIdx] || 1 / Math.max(1, prevH.length)) / 2;
          if (newHeights.length > 0) newHeights[donorIdx] = halfHeight;
          newHeights.splice(insertAt, 0, halfHeight);
          return newHeights;
        });
      }

      setFocusedGroupId(newGroupId);
    },
    [panes, groups, rowsRef, groupsRef, rowHeightsRef, focusedGroupIdRef, tr, onNewChat],
  );

  // Pin the latest handleSplitGroup so the early-mounted browser-split effect
  // can invoke it with a fresh panes/groups closure.
  handleSplitGroupRef.current = handleSplitGroup;

  const handleReorderRows = useCallback((newRowOrder: number[]) => {
    setRows(prev => {
      const newRows = newRowOrder.map(i => prev[i]).filter(Boolean);
      return newRows;
    });
    setRowHeights(prev => {
      const newHeights = newRowOrder.map(i => prev[i]).filter(h => h !== undefined);
      return newHeights;
    });
  }, []);

  const availableTypesForGroup = useCallback(
    (_groupType: PaneGroupType, groupId: string): PaneType[] => {
      // Single source of truth — `addableScopes: ['project']` in PANE_CONFIG.
      // Previously this list was hardcoded ['browser','terminal','git','board-memory']
      // (+ 'files' only inside a 'file' group), which drifted from the
      // standalone tab bar's hardcoded list and made adding a new pane type
      // require edits in 3 places. The group-level singleton filter below is
      // still required: PaneConfig.singleton is global, but a project can
      // legitimately have e.g. one Git pane per group.
      const targetGroup = groups.find(g => g.id === groupId);
      const groupPaneIds = new Set(targetGroup?.paneIds || []);
      const presentInGroup = new Set<PaneType>();
      for (const p of panes) if (groupPaneIds.has(p.id)) presentInGroup.add(p.type);
      return getAddableTypesForScope('project', presentInGroup);
    },
    [panes, groups],
  );

  // --- Chat panes: sync diff + reopen (`useProjectChatPanes`) ---
  const { applyChatReconciliation, reopenChatPane } = useProjectChatPanes({
    setPanes, setGroups, setRows, setFocusedGroupId,
    panesRef, groupsRef, focusedGroupIdRef, pendingTargetedChatRef,
  });

  // Merge a partial update into a project pane (e.g. persist a browser pane's
  // url so it restores after restart). Change-gated by the caller; the new pane
  // object round-trips through projectLayoutSync (full-state JSON).
  const updatePane = useCallback((paneId: string, updates: Partial<Pane>) => {
    setPanes(prev => prev.map(p => (p.id === paneId ? { ...p, ...updates } : p)));
    // Durable origin: a project browser's url lives ONLY in this snapshot (and is
    // stripped on close), so mirror every url write into the closedStack-
    // independent origin store. That lets a pinned browser reopen back into THIS
    // project — with its last url — even after its close record is evicted from
    // the bounded stack. `getBrowserContextFromPaneId` returns non-null only for
    // `browser:<ctx>` ids, so this is a no-op for chat/terminal panes.
    if (updates.url) {
      const bctx = getBrowserContextFromPaneId(paneId);
      if (bctx) recordBrowserOrigin(bctx, projectPath, updates.url, updates.title);
    }
  }, [projectPath]);
  updatePaneRef.current = updatePane;

  // Pin the latest reopenChatPane into the forward-declared ref so the
  // pendingFocusTopicId effect (mounted earlier in this hook) can invoke
  // it without re-registering on every render. See the docstring on the
  // ref declaration above.
  reopenChatPaneRef.current = reopenChatPane;

  return {
    state: {
      panes,
      groups,
      rows,
      rowHeights,
      focusedGroupId,
      sidebarCollapsed,
    },
    setters: {
      setRows,
      setRowHeights,
      setSidebarCollapsed,
    },
    refs: {
      panesRef,
      groupsRef,
      focusedGroupIdRef,
      rowsRef,
      rowHeightsRef,
    },
    handlers: {
      activate: handleActivatePane,
      close: handleClosePane,
      closeNow: handleClosePaneNow,
      reclaimBrowser: reclaimBrowserPane,
      addToGroup: handleAddPaneToGroup,
      addWhenEmpty: handleAddPaneWhenEmpty,
      replacePane,
      reorderGroupPanes: handleReorderGroupPanes,
      moveBetweenGroups: handleMovePaneBetweenGroups,
      splitGroup: handleSplitGroup,
      reorderRows: handleReorderRows,
      pinPane: handlePinPane,
      pinPaneById,
      stopStreaming: handleStopStreaming,
      paneSettings: handlePaneSettings,
      panePopOut: handlePanePopOut,
      updatePane,
      openFile: handleOpenFile,
      openProcessLog: handleOpenProcessLog,
      openDiff: handleOpenDiff,
    },
    helpers: {
      availableTypesForGroup,
    },
    applyChatReconciliation,
    reopenChatPane,
  };
}
