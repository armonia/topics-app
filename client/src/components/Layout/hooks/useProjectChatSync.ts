/**
 * useProjectChatSync — owns chat-pane reconciliation against the project's
 * topic list. Extracted from `ProjectWindow.tsx` during the four-hook
 * refactor (Commit 4).
 *
 * Owns:
 *  - `topicIds` memo: which topics belong to this project (sorted).
 *  - The chat-sync effect: removes panes for deleted topics, restores
 *    last-session chats on first sync, syncs titles, restores active chat
 *    on first sync. Expressed as a single `ChatReconciliation` and applied
 *    via `args.applyChatReconciliation`.
 *  - `reopenTopic(topicId)` — delegates to `args.reopenChatPane`.
 *  - `activeTopicId` / `activeTopic` derivations from the focused group.
 *  - `onServerHydrate(fresh)` — async server-fetch path. Uses functional
 *    updaters (via `applyChatReconciliation`) so it composes safely with
 *    concurrent state changes from layout.
 *
 * Does NOT own:
 *  - Any layout state or setters — all writes flow through
 *    `applyChatReconciliation` / `reopenChatPane` (functional updaters
 *    inside layout, no stale-closure races).
 *
 * `initialChatsSyncedRef` is shared via `gateRefs`: server-hydrate and the
 * mount effect both flip it. The effect's own first sync is keyed on
 * `firstSyncPathRef` instead, and waits until the project's topics are known.
 *
 * NOTE on args.focusedGroupId: the PLAN's documented signature lists
 * `panes` + `groups` but not `focusedGroupId`. Mirroring the original
 * `ProjectWindow.tsx` derivation of `activeTopicId` (focused group → active
 * pane → topicId) requires it. Added as an additive arg — the component
 * already has it on `layout.state.focusedGroupId`, so no caller burden.
 */
import { keepsItsTab, wasPutAway } from '../../../state/reopenings';
import { UNNAMED_CHAT } from '../../../../../shared/chat-name';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { Pane, PaneGroup, PaneType, Topic } from '../../../types';
import {
  createPaneId,
  getBrowserTombstones,
  getTerminalTombstones,
  getViewTombstones,
  viewTombstoneSubject,
  viewTombstoneKey,
  getBrowserContextFromPaneId,
  isArchivedChatBrowserPane,
  getTerminalSessionFromPaneId,
  isProjectSingletonPaneType,
} from '../../../state/pane/adapters';
import { migrateProjectPaneIdentity } from './projectPaneIdentity';
import { findTopicOfPage } from '../../../state/topicBrowserPages';
import { nestsUnderParent } from '../../../lib/parentRow';
import { projectFocusActions } from '../../../state/projectFocus';
import { isInProject, useProjectRoots } from '../../../state/projectRoots';
import { resolveProjectRoot } from '../../../lib/projectRoot';
import {
  agentBrowserPaneIds,
  isAgentOwnedTopic,
  markAgentBrowsersParked,
  markAgentTabsParked,
  shouldParkAgentBrowsers,
  shouldParkAgentTabs,
} from '../../../lib/agentTabs';
import type {
  ChatReconciliation,
  PersistedSnapshot,
  PersistenceGateRefs,
} from './types';

export interface UseProjectChatSyncArgs {
  projectPath: string;
  topics: Record<string, Topic>;
  /** The topics list has not answered yet and nothing was cached
   *  (`useTopicsPending`). An empty `topics` then means "not known", not
   *  "this project has none": the first sync waits for it. */
  topicsPending?: boolean;
  /** Snapshot from `useProjectPersistenceLoad`. Read once on first sync to
   *  restore last-session open chats + active chat. */
  initial: PersistedSnapshot | null;
  /** Live layout state. Read inside effects; writes go through the layout
   *  atomic API below. */
  panes: Pane[];
  groups: PaneGroup[];
  /** Currently focused group id from `useProjectLayout.state`. Required for
   *  `activeTopicId` derivation (focused group → active pane → topicId). */
  focusedGroupId: string | null;
  /** Atomic chat-pane diff applier owned by `useProjectLayout`. */
  applyChatReconciliation: (recon: ChatReconciliation) => void;
  /** Re-open (or focus) a chat pane for `topicId`. Owned by
   *  `useProjectLayout` so the fallback chain (focused-or-first chat group;
   *  create new group if none) stays atomic. */
  reopenChatPane: (topicId: string, title: string) => void;
  /** Cross-hook gate from `useProjectPersistenceLoad`. Reads/writes
   *  `initialChatsSyncedRef` so server-hydrate AND the mount effect
   *  converge on the same "initial restore done" flag. */
  gateRefs: PersistenceGateRefs;
  /** The chat a click asked for, still to be opened as this window mounts. */
  pendingFocusTopicId?: string | null;
  /** Idempotent signal that the initial chat-tab restoration has happened
   *  — unblocks the persistence-save effect. */
  markChatSyncDone: () => void;
}

export interface UseProjectChatSyncReturn {
  topicIds: string[];
  activeTopicId: string | null;
  activeTopic: Topic | null;
  reopenTopic: (topicId: string) => void;
  /** Server-fetch async hydration callback. Wired into
   *  `loaded.setOnServerHydrate` by the component. */
  onServerHydrate: (fresh: PersistedSnapshot) => void;
}

export function useProjectChatSync(
  args: UseProjectChatSyncArgs,
): UseProjectChatSyncReturn {
  const {
    projectPath,
    topics,
    topicsPending = false,
    initial,
    panes,
    groups,
    focusedGroupId,
    applyChatReconciliation,
    reopenChatPane,
    gateRefs,
    markChatSyncDone,
    pendingFocusTopicId,
  } = args;

  // Mirror initial in a ref so the chat-sync effect reads the latest value
  // (including any in-place mutations from `loaded.bumpInitial`) without
  // forcing the effect to re-run on identity-stable updates.
  const initialRef = useRef(initial);
  initialRef.current = initial;

  // Mirror panes/groups in refs so callbacks (notably onServerHydrate) read
  // the latest values without re-creating the callback on every render.
  const panesRef = useRef(panes);
  panesRef.current = panes;
  const groupsRef = useRef(groups);
  groupsRef.current = groups;

  // Track previous topicIds set so we can detect "just-arrived" topics
  // (e.g. created in another window via WS) and surface them as chat panes
  // without re-opening every closed tab on every render.
  //
  // Initial value is empty on purpose: the first effect run is intercepted
  // by the `!initialChatsSyncedRef.current` branch below (first-sync path)
  // BEFORE the delta-add branch can fire. Once first-sync sets the gate and
  // populates `prevTopicIdsSetRef` at the end of that run, subsequent runs
  // see the prior snapshot and only treat genuinely-new ids as additions.
  const prevTopicIdsSetRef = useRef<Set<string>>(new Set());
  // The project whose first sync ran with its topic list KNOWN. Until then
  // `prevTopicIdsSetRef` is not a baseline: taken while the topics were still
  // unknown it is empty, and the delta branch would open EVERY topic of the
  // project as a tab - the closed ones included - and skip the saved active
  // chat. The shared gate cannot tell: server-hydrate raises it too.
  const firstSyncPathRef = useRef<string | null>(null);
  // Open chats a server snapshot named while their topics were still unknown
  // (`onServerHydrate` can open only known ones). On a fresh device `initial`
  // is null, so this is the ONLY record of what was open: the first sync
  // restores these alongside `initial.openChatTopicIds` once the topics land.
  const deferredOpenRef = useRef<Set<string>>(new Set());

  const projectRoots = useProjectRoots();

  // --- topicIds: sorted list of topics belonging to this project ---
  const topicIds = useMemo(
    () =>
      Object.values(topics)
        .filter(t => !!t.projectPath && !t.archived && resolveProjectRoot(t.projectPath, projectRoots) === projectPath)
        .sort(
          (a, b) =>
            (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
            a.createdAt.localeCompare(b.createdAt),
        )
        .map(t => t.id),
    [topics, projectPath, projectRoots],
  );

  // --- Chat-sync effect: reconcile chat panes with topicIds ---
  // Ports the inline effect from ProjectWindow.tsx (pre-Commit-4 lines 422-480).
  // Computes a single ChatReconciliation diff covering remove + add + retitle
  // + activateInGroup, then applies atomically via layout.
  useEffect(() => {
    const currentSet = new Set(topicIds);
    const curPanes = panesRef.current;

    // Empty topicIds with chat panes still open: mark the chat-sync gate as
    // complete so the persistence-save effect is unblocked (a project whose
    // topics are slow to load — or never load — must not suppress every
    // save, or tab closures don't stick across reloads). This branch used to
    // ALSO early-return, skipping the removal pass — but the transient it
    // feared (topics state temporarily cleared) is already covered per-pane
    // below (`!topics[p.topicId]` → keep), and the blanket skip made
    // archiving a project's ONLY topic leave a ghost chat pane for the rest
    // of the session: the KNOWN-archived topic could never be removed while
    // currentSet stayed empty.
    //
    // The SAVE is unblocked, the first sync is NOT done: with chat panes whose
    // topics `topics` does not know yet, the list is not "this project has no
    // topics" but "the topics have not arrived". The first sync waits for them.
    const existingChatPanes = curPanes.filter(p => p.type === 'chat');
    // Two ways to tell: chat panes whose topics are missing, or (a layout with
    // no chat panes at all) the topics list itself still pending. Missing the
    // second one took an EMPTY baseline and opened every topic on arrival.
    const topicsUnknown =
      currentSet.size === 0 &&
      (topicsPending || existingChatPanes.some(p => !!p.topicId && !topics[p.topicId]));
    if (currentSet.size === 0 && existingChatPanes.length > 0) markChatSyncDone();

    // Remove chat panes whose topic no longer belongs in the project — but ONLY
    // when the topic is KNOWN. A chat pane whose topic is still LOADING (absent
    // from `topics`, e.g. created on another device and not yet fetched here) is
    // KEPT: removing it would drop a pane the user has open AND make the ensuing
    // save PUT a smaller openChatTopicIds, stripping that topic from the shared
    // cross-device record. This mirrors the seed (useProjectLayout) and
    // onServerHydrate, which both keep unknown ids until topics populate. A
    // known topic absent from currentSet means archived or moved to another
    // project → genuinely remove.
    const remove: string[] = [];
    for (const p of curPanes) {
      // The archived chat's own browser tab goes with it, so a window that kept
      // it in its saved layout does not show it again (TOPIC-PURGE-01).
      if (p.type === 'browser' && isArchivedChatBrowserPane(p.id, topics)) { remove.push(p.id); continue; }
      if (p.type !== 'chat') continue;
      if (!p.topicId) { remove.push(p.id); continue; }
      if (!topics[p.topicId]) continue; // still loading → keep
      // Nor one the person is opening: it is archived until the server has reopened it.
      if (!currentSet.has(p.topicId) && !keepsItsTab(topics[p.topicId])) remove.push(p.id);
    }

    const add: Pane[] = [];
    let activateInGroup: ChatReconciliation['activateInGroup'];

    // Compute the post-remove chat-topic set (used for first-sync dedup).
    const removeSet = new Set(remove);
    const survivingChatTopicIds = new Set(
      curPanes
        .filter(p => p.type === 'chat' && !removeSet.has(p.id))
        .map(p => p.topicId)
        .filter((tid): tid is string => !!tid),
    );

    // On first sync only: restore chats that were open last session +
    // restore the saved active chat. With the topics still unknown there is
    // nothing to restore against and no baseline to take: neither branch runs.
    const firstSync = firstSyncPathRef.current !== projectPath;
    if (firstSync && !topicsUnknown) {
      firstSyncPathRef.current = projectPath;
      gateRefs.initialChatsSyncedRef.current = true;
      markChatSyncDone();

      const persisted = initialRef.current;
      const openSet = new Set([...(persisted?.openChatTopicIds || []), ...deferredOpenRef.current]);
      deferredOpenRef.current = new Set();
      const openHere = [...openSet, ...curPanes.map(p => p.id)];
      const nests = (t: Topic | undefined) => nestsUnderParent(t, topics, openHere);

      // The saved layout seeds its chat panes before this runs, sub-agent chats included
      // (tabs saved before they lived in the sidebar): close those once, at load. Only the ones
      // their parent's row shows: any other keeps its tab (TOPIC-LISTED-02).
      for (const p of curPanes) {
        if (p.type === 'chat' && p.topicId && nests(topics[p.topicId]) && !removeSet.has(p.id)) {
          remove.push(p.id);
          removeSet.add(p.id);
          survivingChatTopicIds.delete(p.topicId);
        }
      }

      // One-time migration (10/11): the agent chats that piled up as tabs
      // before the rule are taken off the bar once. Their topics stay open and
      // in their section; the active chat the user was on is kept.
      const parkAgentTabs = shouldParkAgentTabs(projectPath, typeof localStorage === 'undefined' ? null : localStorage);
      // The marker is per project: in a new one the first load is always the
      // migration, so a sub-agent's chat with no parent row must be spared here too.
      const canPark = (t: Topic | undefined) => isAgentOwnedTopic(t) && (!t?.subagentOf || nests(t));
      if (parkAgentTabs) {
        for (const p of curPanes) {
          if (p.type !== 'chat' || !p.topicId || removeSet.has(p.id)) continue;
          if (p.topicId === persisted?.activeChatTopicId) continue;
          if (canPark(topics[p.topicId])) {
            remove.push(p.id);
            removeSet.add(p.id);
            survivingChatTopicIds.delete(p.topicId);
          }
        }
        markAgentTabsParked(projectPath, typeof localStorage === 'undefined' ? null : localStorage);
      }
      // Same once for agent browsers (10/11): their pages live in the agent's
      // section now. Only the tab goes, the browser context stays alive.
      const storage = typeof localStorage === 'undefined' ? null : localStorage;
      if (shouldParkAgentBrowsers(projectPath, storage)) {
        for (const id of agentBrowserPaneIds(curPanes, topics, getBrowserContextFromPaneId)) {
          if (!removeSet.has(id)) { remove.push(id); removeSet.add(id); }
        }
        markAgentBrowsersParked(projectPath, storage);
      }
      // `topicIds` is already filtered by `t.projectPath === projectPath`
      // (see line 112-122), so iterating it is safe — the only way a foreign
      // topic enters the chat-pane set is via the seed loop in
      // useProjectLayout (now guarded) or onServerHydrate below.
      for (const tid of topicIds) {
        if (survivingChatTopicIds.has(tid)) continue;
        // A sub-agent's chat its parent's row shows is not restored as a tab.
        if (openSet.has(tid) && !nests(topics[tid])
          && !(parkAgentTabs && canPark(topics[tid]) && tid !== persisted?.activeChatTopicId)) {
          const topic = topics[tid];
          add.push({
            id: createPaneId('chat', tid),
            type: 'chat' as PaneType,
            topicId: tid,
            title: topic?.name || UNNAMED_CHAT,
            preview: false,
          });
          survivingChatTopicIds.add(tid);
        }
      }

      // Restore-active-chat: if a chat group containing the saved topic
      // exists (post-add), activate it. Idempotent w/r/t the layout-side
      // `restoredActiveChatRef` effect (which guards itself with its own
      // ref so re-activation is a no-op).
      // A chat asked for by a click wins over the saved one: the click is what
      // mounted this window, and the layout has already put that chat in front.
      const savedTopicId = pendingFocusTopicId ? null : persisted?.activeChatTopicId;
      if (savedTopicId && currentSet.has(savedTopicId)) {
        const targetPaneId = createPaneId('chat', savedTopicId);
        const curGroups = groupsRef.current;
        // Search by pane membership regardless of group type — a chat created
        // via a specific tab bar's "+ new chat" can live in a non-'chat' group
        // (e.g. alongside terminals). Gating on g.type === 'chat' would skip it
        // and fail to re-activate it on reload.
        const containingGroup = curGroups.find(
          g => g.paneIds.includes(targetPaneId),
        );
        if (containingGroup) {
          activateInGroup = {
            groupId: containingGroup.id,
            paneId: targetPaneId,
          };
        }
      }
    } else if (!firstSync) {
      // Post-first-sync: surface topics that JUST arrived (delta vs the
      // previous topicIds snapshot) as new chat panes. This handles the
      // cross-window case where another window (Electron vs browser) creates
      // a topic in this project — without this, the topic enters `topics`
      // and the global sidebar, but the project window never opens a tab
      // for it. We do NOT auto-focus the new pane (the local user shouldn't
      // lose context) and we do NOT re-add panes the user has explicitly
      // closed (they'd reappear on every re-render).
      const prevSet = prevTopicIdsSetRef.current;
      for (const tid of topicIds) {
        if (survivingChatTopicIds.has(tid)) continue;
        if (prevSet.has(tid)) continue; // not new — was here last time
        if (wasPutAway(tid)) continue; // closed by the person while it was being reopened
        const topic = topics[tid];
        // A sub-agent spawned by a chat is a new topic of the project too: it does not open a tab.
        if (topic?.subagentOf) continue;
        // Nor does any chat an agent opened (Jarvis's channels and scheduled
        // jobs, dispatched cards): it has its own section (10/11).
        if (isAgentOwnedTopic(topic)) continue;
        add.push({
          id: createPaneId('chat', tid),
          type: 'chat' as PaneType,
          topicId: tid,
          title: topic?.name || UNNAMED_CHAT,
          preview: false,
        });
        survivingChatTopicIds.add(tid);
      }
    }
    prevTopicIdsSetRef.current = currentSet;

    // Title sync: update chat pane titles when topic names change.
    const retitle = new Map<string, string>();
    for (const p of curPanes) {
      if (removeSet.has(p.id)) continue;
      if (p.type === 'chat' && p.topicId) {
        const topic = topics[p.topicId];
        if (topic && topic.name !== p.title) {
          retitle.set(p.id, topic.name);
        }
      }
    }

    if (
      remove.length === 0 &&
      add.length === 0 &&
      retitle.size === 0 &&
      !activateInGroup
    ) {
      return;
    }

    applyChatReconciliation({ add, remove, retitle, activateInGroup });
    // `panes` manca di proposito, e si legge da `panesRef.current`: questo
    // effetto AGGIUNGE e TOGLIE pane, quindi dipendere da loro vorrebbe dire
    // ripartire sul proprio output — un ciclo, non una sincronizzazione.
    // `applyChatReconciliation` è una prop che il chiamante non memoizza, e
    // passa comunque per updater funzionali (vedi l'intestazione del file),
    // quindi non invecchia. Gli ingressi veri sono quelli elencati: quali topic
    // esistono, come si chiamano, e in quale progetto (più se l'elenco è ancora in arrivo).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [topicIds, topics, topicsPending, projectPath]);

  // --- Server-fetch hydration callback ---
  // Replaces the inline shim that lived in ProjectWindow.tsx during Commits 2-3.
  // Uses functional updaters via `applyChatReconciliation` (which itself uses
  // functional setState) so it composes safely with concurrent state changes.
  const onServerHydrate = useCallback(
    (fresh: PersistedSnapshot) => {
      // Cross-device convergence is ADDITIVE (union): applying a remote snapshot
      // can only ADD tabs this device is missing, never remove a pane the local
      // user has open. That is what makes hydration safe to run at ANY time, so
      // we deliberately DON'T gate on userEditedRef anymore — that gate used to
      // suppress every steady-state remote update (it flips true on the first
      // post-mount reconcile), which silently killed convergence after load.
      // Echo/stale frames are already filtered upstream in
      // projectLayoutSync.applyServerValue (sourceClientId + server_seq +
      // last-synced-JSON dedupe), so dropping the gate cannot loop.

      // Non-chat panes (terminal/browser/file): UNION by id — add only the ones
      // we don't already have. A remote empty/smaller set therefore can never
      // wipe a terminal/browser the local user has open (the old code did a
      // remove-all-then-add, which an empty `[]` turned into a destructive
      // wipe).
      if (fresh.nonChatPanes && fresh.nonChatPanes.length > 0) {
        const remotePanes = migrateProjectPaneIdentity(projectPath, fresh.nonChatPanes, fresh.groups).panes;
        const curIds = new Set(panesRef.current.map(p => p.id));
        // Project singleton views have one id on every device (PANE-AUTH-04):
        // a legacy random id is normalized first, then the union by id is
        // enough. Chat and terminal ids are stable too. Every other type
        // (file, plan, process log, browser) still mints its id on the device
        // that opens it, so a remote one is skipped while this device holds
        // one of that type, as before. Server-owned panes (stage 2 of
        // pane-store-server-authoritative) remove this rule.
        const STABLE_MULTI_TYPES = new Set<PaneType>(['chat', 'terminal']);
        const unionsById = (type: PaneType) => STABLE_MULTI_TYPES.has(type) || isProjectSingletonPaneType(type);
        const localPerDeviceTypes = new Set(
          panesRef.current.filter(p => !unionsById(p.type)).map(p => p.type),
        );
        // Removal signal for the union. The project tab-identity channel syncs
        // only the OPEN set ({nonChatPanes, openChatTopicIds}) with no tombstone
        // on the wire, and this hydrate is additive — so a stale server value or
        // a peer that still lists a pane the LOCAL user just closed would
        // resurrect it (the "chiudo la tab e ritorna" bug, worst for
        // browser/terminal which — unlike chats — carry no archived flag). The
        // durable browser/terminal tombstones ARE the local removal record;
        // consult them here exactly as the mount-time seed already does
        // (useProjectLayout.ts). Chats stay shielded by their archived flag below.
        const browserTombstones = getBrowserTombstones();
        const terminalTombstones = getTerminalTombstones();
        // And the SINGLETON VIEWS (board, git, files, processes...). They were
        // the hole: the union already skips a remote singleton whose type the
        // local client STILL holds, which hid it until you closed the LAST one
        // of its kind - i.e. exactly the case a person hits. Closing the board
        // tab and reloading brought it back.
        const viewTombstones = getViewTombstones();
        const isTombstoned = (p: Pane): boolean => {
          if (p.type === 'browser') {
            const ctx = getBrowserContextFromPaneId(p.id);
            return (!!ctx && browserTombstones.has(ctx)) || isArchivedChatBrowserPane(p.id, topics);
          }
          if (p.type === 'terminal') {
            const sid = getTerminalSessionFromPaneId(p.id);
            return !!sid && terminalTombstones.has(sid);
          }
          if (!STABLE_MULTI_TYPES.has(p.type)) {
            return viewTombstones.has(viewTombstoneKey(projectPath, viewTombstoneSubject(p)));
          }
          return false;
        };
        const narrow = typeof window !== 'undefined' && window.innerWidth < 768;
        const add = remotePanes.filter(p => {
          if (curIds.has(p.id)) return false;
          if (!unionsById(p.type) && localPerDeviceTypes.has(p.type)) return false;
          if (isTombstoned(p)) return false;
          // A page this device knows as a sheet of a chat's window: a device that
          // was away saves the tab it remembers before it reads who holds the
          // page, and nothing here would let go of it again (TOPIC-BROWSER-01).
          // Under 768 px there is no such window, the tab is where a page shows.
          if (p.type === 'browser' && !narrow && findTopicOfPage(getBrowserContextFromPaneId(p.id) ?? '')) return false;
          return true;
        });
        if (add.length > 0) {
          applyChatReconciliation({ add, remove: [], retitle: new Map() });
        }
      }

      if (fresh.openChatTopicIds) {
        const curPanes = panesRef.current;
        const existing = new Set(
          curPanes
            .filter(p => p.type === 'chat')
            .map(p => p.topicId)
            .filter((tid): tid is string => !!tid),
        );
        const stubs: Pane[] = [];
        for (const tid of fresh.openChatTopicIds) {
          if (existing.has(tid)) continue;
          // A utility-pane id is never a topic — don't materialise a stub.
          if (tid.startsWith('__') && tid.endsWith('__')) continue;
          // Only open chats whose topic is KNOWN locally and belongs to THIS
          // project. Skipping unknown ids avoids the add-then-remove churn that
          // used to strip a lagging topic from the shared set (the chat-sync
          // reconcile removes any chat pane not in `topicIds`, and the ensuing
          // save would PUT the smaller set). When the topic actually loads via
          // WS, chat-sync opens it: the first sync (`deferredOpenRef`), or the delta-add.
          const ftopic = topics[tid];
          // Unknown before the first sync: remember it, the first sync opens
          // it when the topics arrive. After it, the delta branch does.
          if (!ftopic && firstSyncPathRef.current !== projectPath) deferredOpenRef.current.add(tid);
          if (!ftopic || ftopic.archived || !isInProject(ftopic.projectPath, projectPath)) continue;
          // A sub-agent its parent's row shows: a saved snapshot does not reopen it as a tab.
          if (nestsUnderParent(ftopic, topics, [...fresh.openChatTopicIds, ...curPanes.map(p => p.id)])) continue;
          stubs.push({
            id: createPaneId('chat', tid),
            type: 'chat' as PaneType,
            topicId: tid,
            title: ftopic.name || UNNAMED_CHAT,
            preview: false,
          });
        }
        if (stubs.length > 0) {
          applyChatReconciliation({
            add: stubs,
            remove: [],
            retitle: new Map(),
          });
        }
        gateRefs.initialChatsSyncedRef.current = true;
        markChatSyncDone();
      }
    },
    [applyChatReconciliation, gateRefs, markChatSyncDone, topics, projectPath],
  );

  // --- reopenTopic: delegates to layout's atomic placement helper ---
  const reopenTopic = useCallback(
    (topicId: string) => {
      reopenChatPane(topicId, topics[topicId]?.name || UNNAMED_CHAT);
    },
    [reopenChatPane, topics],
  );

  // --- activeTopicId / activeTopic derivations ---
  // Mirrors the pre-refactor ProjectWindow.tsx derivation:
  //   focusedGroup = groups.find(g => g.id === focusedGroupId)
  //   focusedPane  = focusedGroup ? panes.find(p => p.id === focusedGroup.activePaneId) : null
  //   activeTopicId = focusedPane?.type === 'chat' ? focusedPane.topicId || null : null
  const activeTopicId = useMemo(() => {
    const focusedGroup = groups.find(g => g.id === focusedGroupId);
    if (!focusedGroup) return null;
    const focusedPane = panes.find(p => p.id === focusedGroup.activePaneId);
    if (!focusedPane || focusedPane.type !== 'chat') return null;
    return focusedPane.topicId || null;
  }, [groups, panes, focusedGroupId]);

  const activeTopic = useMemo(
    () => (activeTopicId ? topics[activeTopicId] || null : null),
    [activeTopicId, topics],
  );

  // Report the focused inner group's active pane id (ANY type — chat, terminal,
  // browser) to the projectFocus store, so the sidebar can light the child row
  // you're actually in, not just the project folder. activeTopicId above is
  // chat-only; this covers terminals/browsers too.
  // No focused group yet means the FIRST group, the convention GroupLayout
  // already paints (its active tab is drawn as the one in front). Without it
  // the window's seen event (`useSeenFocusedPane`) found no pane in front of a
  // project opened and never clicked into, while its tab looked focused.
  const focusedInnerPaneId = useMemo(() => {
    const g = focusedGroupId ? groups.find(gr => gr.id === focusedGroupId) : groups[0];
    return g?.activePaneId ?? null;
  }, [groups, focusedGroupId]);
  useEffect(() => {
    projectFocusActions.setActivePane(projectPath, focusedInnerPaneId);
  }, [projectPath, focusedInnerPaneId]);

  return {
    topicIds,
    activeTopicId,
    activeTopic,
    reopenTopic,
    onServerHydrate,
  };
}
