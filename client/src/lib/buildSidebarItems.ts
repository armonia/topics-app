import { channelName, channelsWithNews, type SidebarChannel } from './channelColumn';
import type { Topic, TerminalSessionInfo, PaneType } from '../types';
import { isProjectPaneId, getProjectPathFromPaneId, projectPanesLocalKey, createPaneId, type BrowserOrigin } from '../state/pane/adapters';
import { isUtilityPanelId, parseUtilityPanelType, utilityPanelName } from '../state/pane/adapters/utilityPanelId';
import { getPaneConfig } from '../state/pane/adapters/paneConfig';
import { attentionOf, type AttentionRows } from '../state/attention';
import { projectAttentionChildren } from '../state/attentionRollups';
import { terminalSubject, topicSubject } from '../../../shared/attention';
import { tryHostname } from './path-utils';
import { NEW_TAB_LABEL } from './browserTabLabel';
import { getProjectLabel } from './projectLabel';
import { agentTerminalIds, agentTopicIds, holdsProjectRow, isAgentSpace } from './agentSessions';
import { getRegisteredProjects } from '../state/archivedProjects';
import type { ClosedTabRecord } from '../state/pane/adapters/closedTabRecord';
import { topicBySessionKey, topicList } from './topicList';
import { NO_PROJECT_ROOTS, resolveProjectFolder, resolveProjectRoot, worktreeFolderName, type ProjectRootContext } from './projectRoot';

// ── Types ──────────────────────────────────────────────────────────────────────

export type SidebarItemType = 'project' | 'chat' | 'channel' | 'terminal' | 'browser' | 'utility';

export interface BrowserContextInfo {
  id: string;
  url: string;
  title: string;
  lastActivity: number;
}

export interface SidebarItem {
  id: string;                // unique key: topic id, terminal:<id>, browser:<id>, project:<path>
  type: SidebarItemType;
  name: string;
  icon: string;              // emoji, icon name, or empty
  lastActivity: number;      // timestamp ms — used for sorting
  /** The attention number: `max(1, unread)` of a lit chat or terminal, the
   *  lit children of a project (`state/attention.ts`), 0 for anything not lit.
   *  The same number the tab bar badge shows for the matching pane. Drives the
   *  sidebar badge AND the lit-first sort. */
  notificationCount: number;
  /** When the subject entered its lit state (ms): the lit rows sort by it,
   *  the most recent first (ATTN-14). Absent when not lit. */
  litSince?: number;
  archived: boolean;
  /** Pinned ("Fissati") — the row survives tab close (visibility gates get a
   *  pinnedIds escape) and renders in the dedicated pinned block. Set when
   *  the item's id ∈ opts.pinnedIds; render-side partitioning keys off it. */
  pinned?: boolean;
  /**
   * Il pin è l'UNICA cosa che tiene su questa riga: sfissarla la fa sparire
   * dalla sidebar nello stesso fotogramma.
   *
   * Ogni cancello di visibilità qui sotto è una catena di `||` — tab aperta,
   * notifica, sotto-agente, finestra staccata, figli visibili — e il pin è
   * sempre l'ultimo anello. Quando è anche l'unico che regge, toglierlo non
   * «riporta la riga in lista»: la cancella. È un'informazione che solo questo
   * modulo ha (è lui a valutare il cancello), e senza dichiararla chi disegna
   * lo sfissaggio non può che promettere una riga che non nascerà — vedi
   * `withUnpinPreview` in TopicTree.
   *
   * Vale solo sui fissati: su una riga non fissata è sempre assente.
   */
  pinOnly?: boolean;
  /**
   * The tab is CLOSED and not archived: the row stays in the column without
   * the background of an open tab, a click reopens it from its closed record
   * and its command archives it (see `lib/closedRows.ts`). Absent on a row
   * whose tab is open. Inside a project window only a chat has it.
   */
  closed?: boolean;
  /** Set when this topic is open in ANOTHER window (pop-out presence). Carries
   *  the Tauri window label so a click can `window_focus_label` it instead of
   *  reopening locally. Renders the trailing AppWindow glyph. */
  detachedWindowLabel?: string;
  projectPath?: string;      // for project items: the path; for children: their parent project
  /** Set on a row that lives in a git worktree of its project: the folder's name. */
  worktreeFolder?: string;
  /** Set on a row that was folded under a parent project (accorpa): the label of the project it really belongs to. */
  viaProject?: string;
  /** A project drawn inside its parent's folder, not on the first level (`lib/sidebarProjectFamilies.ts`). */
  inFolder?: boolean;
  children?: SidebarItem[];  // only for project items (accordion content)
  /** Sub-agents this terminal spawned (orchestrator → children). Rendered
   *  nested one level deeper than the parent terminal row. Distinct from
   *  `children` (project accordion) so project rendering never picks these up. */
  subAgents?: SidebarItem[];
  // Original data references
  topic?: Topic;
  terminal?: TerminalSessionInfo;
  browser?: BrowserContextInfo;
  channel?: SidebarChannel;
}

// ── Helpers ────────────────────────────────────────────────────────────────────

// Re-exported for the surfaces that already read it from here; it lives in
// `projectLabel` so the boot-time bell ledger does not pull this module in.
export { getProjectLabel };

/**
 * The badge of a CHAT row: the attention number of its subject, `max(1,
 * unread)` while lit and 0 otherwise (TAB-BADGE-01, PARITY-01). An ARCHIVED
 * topic carries 0 whatever its row says: the chrome total skips it, and with
 * "show archived" on the row must not show a number the Dock does not.
 */
function chatRowAttention(t: Topic, attention: AttentionRows): { count: number; since?: number } {
  if (t.archived) return { count: 0 };
  const a = attentionOf(attention, topicSubject(t.id));
  return a.lit ? { count: a.count, since: a.since } : { count: 0 };
}

/** The badge of a TERMINAL row, from the same attention state. */
function terminalRowAttention(sessionId: string, attention: AttentionRows): { count: number; since?: number } {
  const a = attentionOf(attention, terminalSubject(sessionId));
  return a.lit ? { count: a.count, since: a.since } : { count: 0 };
}

/** The two fields a row carries from its attention. */
function attentionFields(a: { count: number; since?: number }): Pick<SidebarItem, 'notificationCount' | 'litSince'> {
  return a.count > 0 ? { notificationCount: a.count, litSince: a.since ?? 0 } : { notificationCount: 0 };
}

/** Lit rows first, among them the most recent entry into the state; then activity. */
export function byAttentionThenActivity(a: SidebarItem, b: SidebarItem): number {
  const aLit = a.notificationCount > 0 ? 1 : 0;
  const bLit = b.notificationCount > 0 ? 1 : 0;
  if (aLit !== bLit) return bLit - aLit;
  if (aLit && bLit && (a.litSince ?? 0) !== (b.litSince ?? 0)) return (b.litSince ?? 0) - (a.litSince ?? 0);
  return b.lastActivity - a.lastActivity;
}

function topicTimestamp(t: Topic): number {
  const ts = t.updatedAt || t.createdAt;
  return ts ? new Date(ts).getTime() : 0;
}

/** A terminal's real last-activity: the Claude session's own last-touched
 *  timestamp (from `sessionLastActivityById`, keyed by terminal id — see
 *  deriveSessionLastActivity in signals.ts) when known, else its createdAt.
 *  `createdAt` alone freezes a row at session start forever — a claude-code
 *  session that ran for an hour and finished would still sort/display as if
 *  nothing happened since it was opened. `Math.max` guards against a stale
 *  Claude timestamp (e.g. race on session bootstrap) ever sorting a terminal
 *  BEFORE its own creation time. */
function terminalLastActivity(ts: TerminalSessionInfo, sessionLastActivityById: Map<string, number>): number {
  return Math.max(new Date(ts.createdAt).getTime(), sessionLastActivityById.get(ts.id) ?? 0);
}

/**
 * Read persisted pane IDs for a project's INNER ProjectWindow from
 * localStorage (`topics-project-panes-<hash>`). This is the only authoritative
 * source for the inner-project layout — `useProjectPersistenceSave` writes
 * the same key on every layout change.
 *
 * Previous implementation read `usePaneStore.getState().projects[path]`,
 * which captured the WRONG SCOPE (the App-level global pane store, not the
 * project's inner React state — see comment in
 * client/src/components/Layout/hooks/projectPersistence.ts:91-99 for the
 * footgun history). The pane-store path is being retired; localStorage is
 * the single source of truth for inner-project pane lists.
 *
 * `buildSidebarItems` runs inside TopicTree's useMemo, so synchronous
 * localStorage reads are fine. The memo dependency list does NOT include
 * localStorage contents, so sidebar updates driven purely by inner-project
 * edits still require the caller to pass `projectOpenPanes` callback data
 * explicitly — this function only fills the initial-render gap before the
 * first `projectOpenPanes` update lands.
 */
const STRAY_VIEW_TYPES = new Set(['file', 'files', 'git', 'kanban', 'dashboard', 'process-log']);

function readProjectPaneEntries(projectPath: string): { ids: string[]; browserTitles: Map<string, string>; browserUrls: Map<string, string> } {
  const browserTitles = new Map<string, string>();
  const browserUrls = new Map<string, string>();
  try {
    const raw = localStorage.getItem(projectPanesLocalKey(projectPath));
    if (!raw) return { ids: [], browserTitles, browserUrls };
    const parsed = JSON.parse(raw) as {
      nonChatPanes?: { id: string; title?: string; url?: string }[];
      openChatTopicIds?: string[];
    };
    const ids: string[] = [];
    if (Array.isArray(parsed.nonChatPanes)) {
      for (const p of parsed.nonChatPanes) {
        if (!p || typeof p.id !== 'string') continue;
        ids.push(p.id);
        // A project-internal browser persists its whole Pane (incl. the page
        // title) into this localStorage blob — the global pane store never sees
        // it (see projectPersistence.ts:91-99). Lift the title so the sidebar
        // row matches the tab label, same as the store path does for top-level
        // browsers. Only browser panes carry a page title worth surfacing.
        if (p.id.startsWith('browser:') && typeof p.title === 'string' && p.title.trim()) {
          browserTitles.set(p.id, p.title.trim());
        }
        if (p.id.startsWith('browser:') && typeof p.url === 'string' && p.url) browserUrls.set(p.id, p.url);
      }
    }
    if (Array.isArray(parsed.openChatTopicIds)) {
      for (const tid of parsed.openChatTopicIds) {
        if (typeof tid === 'string') ids.push(`chat:${tid}`);
      }
    }
    return { ids, browserTitles, browserUrls };
  } catch {
    return { ids: [], browserTitles, browserUrls };
  }
}

// ── Builder ────────────────────────────────────────────────────────────────────

interface BuildSidebarItemsOpts {
  topics: Record<string, Topic>;
  workspaceProjects?: string[];
  terminalSessions?: TerminalSessionInfo[];
  browserContexts?: BrowserContextInfo[];
  showArchived: boolean;
  openPanels?: string[];  // currently open pane IDs — used to filter what shows in sidebar
  projectOpenPanes?: Record<string, string[]>;  // pane IDs open inside each project (from ProjectWindow)
  /** The attention state (`state/attention.ts`): the badge, the presence of a
   *  chat or terminal with no tab, and the lit-first order (ATTN-14). Default
   *  empty: nothing is lit. */
  attention?: AttentionRows;
  /** Pinned ("Fissati") item ids — chats by raw topic id, projects by
   *  `project:<rawPath>` (the sidebar-item id form, NOT the encoded pane id).
   *  Acts as an `||` escape at every tab-driven visibility gate (mirrors the
   *  orchestratorManaged precedent) so a pinned row survives with zero open
   *  tabs — and, for chats, even archived with showArchived off. */
  pinnedIds?: Set<string>;
  /** Topics open in ANOTHER window (pop-out presence) → {windowId, windowLabel}.
   *  Same `||` escape pattern as pinnedIds at the chat visibility gates: a topic
   *  detached elsewhere keeps its sidebar row (with an AppWindow glyph) even
   *  with no local tab. Chats only — terminals/browsers can't detach in v1. */
  detachedTopicIds?: Map<string, { windowId: string; windowLabel?: string }>;
  /** Live browser-pane titles from the GLOBAL pane store (`pane.title`), keyed by
   *  browser paneId. The server's `/api/browser/status` doesn't track the page
   *  title of native WKWebView panes, so the tab bar reads it from the store —
   *  passing it here keeps the sidebar row in lockstep with the tab. Reactive:
   *  the caller selects it with `useShallow` so a nav/scroll that leaves titles
   *  unchanged doesn't repaint the tree. Covers top-level panes; project-internal
   *  ones are lifted from localStorage inside the builder. */
  paneTitleById?: Map<string, string>;
  /** The address of those panes, for the ones without a title: a page the server
   *  does not know is still called by where it is, as its tab is. */
  paneUrlById?: Map<string, string>;
  /** Durable origin for pinned browser paneIds whose tab is CLOSED, keyed by
   *  pane id (`browser:<ctx>`). Resolved by the caller from browserOriginStore
   *  ∪ closedStack (`resolvePinnedBrowserOrigin`). A project-inner browser is
   *  stripped from its project snapshot on close, so without this a pinned
   *  closed project browser leaks to the top-level Fissati block AND loses its
   *  title. When an entry carries a `projectPath`, the row nests back under that
   *  project; its `title`/`url` seed the label. */
  browserOriginById?: Map<string, BrowserOrigin>;
  /** Real last-touched timestamp per claude-code terminal session (topicId for
   *  chats isn't needed here — chats already use topicTimestamp), keyed by
   *  terminal session id, from signals.ts's deriveSessionLastActivity. Folds
   *  into every terminal row's `lastActivity` so sort order and the visible
   *  "agg. Xm fa" reflect actual Claude activity, not just when the session
   *  was created. Default empty for callers that don't wire it (falls back to
   *  createdAt, the pre-existing behavior). */
  sessionLastActivityById?: Map<string, number>;
  /** Closed top-level tabs that keep a row until archived, from
   *  `closedRowRecords` (lib/closedRows.ts): already filtered and deduped.
   *  Each one is an `||` escape at the gate of its kind, like a pin. */
  closedRecords?: readonly ClosedTabRecord[];
  /** The chat channels linked to each project, by its path: rows among its chats. */
  channels?: ReadonlyMap<string, readonly SidebarChannel[]>;
  /** Chats closed inside a project window, kept under their project as
   *  closed rows (`closedProjectChatIds` in lib/closedRows.ts). */
  closedProjectChatIds?: ReadonlySet<string>;
  /** Linked git worktree path -> the registered project it belongs to (the
   *  repo's main checkout, from `git rev-parse --git-common-dir`). A topic whose
   *  `projectPath` is a key here is grouped under the value instead of seeding
   *  a duplicate project row. Default empty: paths are taken as they are. */
  worktreeRoots?: Readonly<Record<string, string>>;
  /** Folders of archived `projects` rows (`state/archivedProjects.ts`). */
  archivedProjects?: ReadonlySet<string>;
  /** Folders of the `projects` rows that are not archived. */
  registeredProjects?: ReadonlySet<string>;
  /** Folders of the live `projects` rows created on purpose: a closed row until
   *  opened or archived, with no tab and no chat (PROJECT-LISTED-01). */
  listedProjects?: ReadonlySet<string>;
  /** Everything known about worktrees (`state/projectRoots.ts`): a folder of any
   *  source resolves to its project. Wins over `worktreeRoots`. */
  projectRoots?: ProjectRootContext;
}

/**
 * What the sidebar derives from the topic map alone, computed once per map.
 * The map keeps its identity across every frame that does not touch a topic
 * (attention, streams, terminals, panes), and the sidebar is rebuilt on all of
 * them: walking ~16,000 mostly archived topics four times per rebuild was the
 * bulk of the garbage the renderer made per frame (card b554cdb1). A frame
 * that does change a topic gets a new map and pays one walk, not four.
 */
interface SidebarTopicIndex {
  /** Project paths named by a grouped topic, first occurrence first. */
  projectPaths: string[];
  /** Is this the session key of a chat the sidebar can show (the agents' are out)? */
  hasChat: (sessionKey: string) => boolean;
  /** Topics naming a parent other than themselves (`subagentOf` / `adoptedBy`). */
  nestCandidates: Topic[];
  topicsByProject: Map<string, Topic[]>;
  standaloneChats: Topic[];
}

/** The project a topic is grouped under, or null for a top-level chat.
 *  `standalone` = ungrouped despite having a projectPath (catch-all agent
 *  session), and an agent's home folder is not a project. */
function groupKeyOf(t: Topic): string | null {
  return t.projectPath && !t.standalone && !isAgentSpace(t.projectPath) ? t.projectPath : null;
}

interface SidebarTopicView {
  /** The live topics the sidebar reads, agents' sessions out, worktree topics
   *  moved under their registered project. Only the attention roll-up reads a
   *  map, and it keeps the live topics only (`liveTopicsOfProject`). */
  liveTopics: Record<string, Topic>;
  index: SidebarTopicIndex;
  roots: ProjectRootContext;
  /** The registered folders this view was built with (`isAgentSpace` reads them). */
  registered: ReadonlySet<string>;
  /** Topic id -> the worktree folder name of a topic moved under its project. */
  folderByTopic: Map<string, string>;
}

const contextOfRoots = new WeakMap<Readonly<Record<string, string>>, ProjectRootContext>();
/** One context per roots map, so the view cache holds across rebuilds. */
function rootContextOf(opts: BuildSidebarItemsOpts): ProjectRootContext {
  if (opts.projectRoots) return opts.projectRoots;
  if (!opts.worktreeRoots) return NO_PROJECT_ROOTS;
  let ctx = contextOfRoots.get(opts.worktreeRoots);
  if (!ctx) contextOfRoots.set(opts.worktreeRoots, ctx = { roots: opts.worktreeRoots });
  return ctx;
}

const sidebarTopicViewCache = new WeakMap<Record<string, Topic>, SidebarTopicView>();

/**
 * One pass over the topic map, rebuilt at every topic change. The map is mostly
 * archive (16,000 topics on the workspace this was measured on): copying it twice
 * (agents out, worktree topics remapped) and listing the copy again cost ~15 MB a
 * minute of garbage under real frames. The archived topics still feed the index
 * (they nest, group and show with «archived» on); they are just not copied into a
 * map nobody reads whole.
 */
function sidebarTopicIndex(allTopics: Record<string, Topic>, roots: ProjectRootContext): SidebarTopicView {
  const hit = sidebarTopicViewCache.get(allTopics);
  const registered = getRegisteredProjects();
  if (hit && hit.roots === roots && hit.registered === registered) return hit;
  // The agents' sessions (Jarvis, Visione…) live under the «Agenti» row only,
  // open tab or not: the normal list never shows them.
  const agentIds = agentTopicIds(allTopics);
  const folderByTopic = new Map<string, string>();
  // Thousands of archived topics share a few hundred folders.
  const rootByPath = new Map<string, string>();
  const rootOf = (path: string): string => {
    let root = rootByPath.get(path);
    if (root === undefined) rootByPath.set(path, root = resolveProjectRoot(path, roots));
    return root;
  };
  const liveTopics: Record<string, Topic> = {};
  const projectPaths = new Set<string>();
  const hasChat = (sessionKey: string): boolean => {
    const t = topicBySessionKey(allTopics, sessionKey);
    return !!t && !agentIds.has(t.id);
  };
  const nestCandidates: Topic[] = [];
  const topicsByProject = new Map<string, Topic[]>();
  const standaloneChats: Topic[] = [];
  for (const raw of topicList(allTopics)) {
    if (agentIds.has(raw.id)) continue;
    // A topic living in a linked worktree is grouped under its registered project.
    const root = raw.projectPath ? rootOf(raw.projectPath) : undefined;
    const moved = root !== raw.projectPath;
    if (moved) folderByTopic.set(raw.id, worktreeFolderName(raw.projectPath, roots) ?? '');
    const t = moved ? { ...raw, projectPath: root } : raw;
    if (!t.archived) liveTopics[t.id] = t;
    const parent = t.subagentOf ?? t.adoptedBy;
    if (parent && parent !== t.sessionKey) nestCandidates.push(t);
    const key = groupKeyOf(t);
    if (key !== null) {
      projectPaths.add(key);
      const arr = topicsByProject.get(key);
      if (arr) arr.push(t); else topicsByProject.set(key, [t]);
    } else {
      standaloneChats.push(t);
    }
  }
  const view = { liveTopics, roots, registered, folderByTopic, index: { projectPaths: [...projectPaths], hasChat, nestCandidates, topicsByProject, standaloneChats } };
  sidebarTopicViewCache.set(allTopics, view);
  return view;
}

export function buildSidebarItems(opts: BuildSidebarItemsOpts): SidebarItem[] {
  const roots = rootContextOf(opts);
  const rootOf = (path: string) => resolveProjectRoot(path, roots);
  const { liveTopics, index: topicIndex, folderByTopic } = sidebarTopicIndex(opts.topics, roots);
  const topicFolder = (id: string) => (folderByTopic.get(id) ? { worktreeFolder: folderByTopic.get(id) } : {});
  const terminalFolder = (ts: TerminalSessionInfo) => {
    const worktreeFolder = worktreeFolderName(ts.cwd, roots);
    return worktreeFolder ? { worktreeFolder } : {};
  };
  const { workspaceProjects = [], terminalSessions: allTerminals = [], browserContexts = [], showArchived, openPanels = [], projectOpenPanes = {}, attention = new Map(), pinnedIds = new Set<string>(), detachedTopicIds = new Map<string, { windowId: string; windowLabel?: string }>(), paneTitleById = new Map<string, string>(), paneUrlById = new Map<string, string>(), browserOriginById = new Map<string, BrowserOrigin>(), sessionLastActivityById = new Map<string, number>(), archivedProjects = new Set<string>(), registeredProjects = new Set<string>(), listedProjects = new Set<string>() } = opts;
  // Their terminal sub-agents go with them: here they would have no parent row.
  const agentTerms = agentTopicIds(opts.topics).size === 0 ? null : agentTerminalIds(opts.topics, allTerminals);
  const terminalSessions = agentTerms?.size ? allTerminals.filter((t) => !agentTerms.has(t.id)) : allTerminals;
  const openPanelSet = new Set(openPanels);
  const closedById = new Map((opts.closedRecords ?? []).map((r) => [r.pane.id, r]));

  const items: SidebarItem[] = [];

  // Browser-pane row builder, shared by the project-children loop (nested
  // browsers) and §5 (top-level browsers). A browser pane is the only pane type
  // that surfaces in the sidebar ONLY via the open-pane set — chats/terminals
  // always appear through their topic/session rows — so it needs a row wherever
  // it's hosted. `projectInternalBrowserIds` tracks the ones emitted as project
  // children so §5 doesn't list them again at the top level.
  const browserContextById = new Map(browserContexts.map((bc) => [bc.id, bc]));
  const projectInternalBrowserIds = new Set<string>();
  // Project-internal browser titles, filled from each project's localStorage as
  // the loop visits it (populated before buildBrowserItem runs for that project).
  const projectBrowserTitles = new Map<string, string>();
  const projectBrowserUrls = new Map<string, string>();
  // `tabAperta`: la pane di questo browser è aperta ADESSO? I chiamanti lo
  // sanno per costruzione (chi arriva da `internalPaneIds` sì, chi arriva dai
  // fissati a tab chiusa no); il top-level lo chiede a `openPanelSet`. Serve
  // solo a decidere `pinOnly` — per un browser il pin è quasi sempre l'unica
  // ancora, perché non esiste nessun record che sopravviva alla pane.
  const buildBrowserItem = (paneId: string, projectPath?: string, tabAperta?: boolean): SidebarItem => {
    const contextId = paneId.slice('browser:'.length);
    const bc = browserContextById.get(contextId);
    // Durable origin (closedStack ∪ store) for a pinned CLOSED project browser —
    // the only surviving title/url once the pane is stripped from the project
    // snapshot. Kept as a low-priority fallback so a live title always wins.
    const origin = browserOriginById.get(paneId);
    // A closed top-level browser: its record is the only place its page lives
    // once the server context is gone.
    const closedRecord = projectPath ? undefined : closedById.get(paneId);
    // Resolution order: persisted page title (store for top-level panes, else the
    // project-localStorage lift) → durable origin title → server context title →
    // hostname → the new tab's name. The persisted title is what the tab bar shows, so
    // leading with it keeps the sidebar row and the tab in sync for native panes
    // the server can't title.
    const persistedTitle = paneTitleById.get(paneId) || projectBrowserTitles.get(paneId) || origin?.title || closedRecord?.pane.title || '';
    // The server's «about:blank» is a page it has not followed yet, not an address.
    const url = [bc?.url, paneUrlById.get(paneId), projectBrowserUrls.get(paneId), origin?.url, closedRecord?.pane.url]
      .find((u) => u && u !== 'about:blank') || '';
    const hostname = tryHostname(url) || url;
    return {
      id: paneId,
      type: 'browser',
      name: persistedTitle || bc?.title || hostname || NEW_TAB_LABEL,
      icon: 'globe',
      lastActivity: bc?.lastActivity || 0,
      // A browser pane has no attention subject: nothing lights it, on the
      // row or on the tab (`getBadgeCount` answers 0 for it too).
      notificationCount: 0,
      archived: false,
      ...(projectPath ? { projectPath } : {}),
      // Pin parity with chat/terminal/project rows: a pinned browser renders the
      // pin glyph and floats into the Fissati block. Was missing, so toggling a
      // browser pin was invisible even where the affordance existed.
      ...(pinnedIds.has(paneId) ? { pinned: true } : {}),
      ...(pinnedIds.has(paneId) && !(tabAperta ?? openPanelSet.has(paneId)) ? { pinOnly: true } : {}),
      ...(closedRecord && !openPanelSet.has(paneId) ? { closed: true } : {}),
      browser: bc ?? { id: contextId, url, title: persistedTitle, lastActivity: closedRecord?.closedAt ?? 0 },
    };
  };

  // ── 1. Group topics by project ───────────────────────────────────────────

  // Collect all known project paths (workspace + topics + open project panes).
  // `standalone` topics keep a projectPath for their cwd but must NOT seed a
  // project node (catch-all "generale" agent sessions) — they render ungrouped.
  // An agent's home folder (Jarvis, Visione…) is not a project: its sessions
  // live under the «Agenti» row, and an open one is listed like a loose chat.
  const projectPaths = new Set<string>();
  // The worktree folders each project answers for: their saved tabs are its tabs.
  const foldersByProject = new Map<string, Set<string>>();
  // Every source of a project row goes through here: a worktree never is one.
  const addProject = (path: string): string | null => {
    const root = rootOf(path);
    if (isAgentSpace(root)) return null;
    projectPaths.add(root);
    if (root !== path) {
      const folders = foldersByProject.get(root);
      if (folders) folders.add(path); else foldersByProject.set(root, new Set([path]));
    }
    return root;
  };
  for (const pp of workspaceProjects) addProject(pp);
  for (const pp of topicIndex.projectPaths) projectPaths.add(pp);
  for (const pp of opts.channels?.keys() ?? []) addProject(pp);
  const openProjects = new Set<string>();
  for (const id of openPanels) {
    if (isProjectPaneId(id)) {
      const pp = getProjectPathFromPaneId(id);
      const root = pp ? addProject(pp) : null;
      if (root) openProjects.add(root);
    }
  }
  const closedProjects = new Set<string>();
  for (const id of closedById.keys()) {
    const pp = getProjectPathFromPaneId(id);
    if (pp) closedProjects.add(rootOf(pp));
  }
  for (const pp of listedProjects) {
    const root = addProject(pp);
    if (root) closedProjects.add(root);
  }
  // Seed pinned projects: a pinned project with no topics, no workspace entry
  // and no open pane still needs a row — the gate escape below can't emit a
  // path nobody collected. Pin keys carry the RAW path (`project:<rawPath>`),
  // and chat pins are bare topic ids, so the prefix check can't misfire.
  const pinnedProjects = new Set<string>();
  for (const key of pinnedIds) {
    if (!key.startsWith('project:')) continue;
    const root = addProject(key.slice('project:'.length));
    if (root) pinnedProjects.add(root);
  }

  // Pinned browsers whose tab is CLOSED and whose durable origin points at a
  // project → nest them back under that project (children loop below) instead of
  // leaking to the top-level Fissati block (§5), and seed the owning project's
  // path so its row is emitted even if it has nothing else open. A browser still
  // open as a top-level tab is left to §5. See browserOriginStore /
  // resolvePinnedBrowserOrigin (caller-resolved into browserOriginById).
  const pinnedProjectBrowsers = new Map<string, BrowserOrigin>();
  for (const key of pinnedIds) {
    if (!key.startsWith('browser:') || openPanelSet.has(key)) continue;
    const origin = browserOriginById.get(key);
    if (origin?.projectPath) {
      pinnedProjectBrowsers.set(key, origin);
      addProject(origin.projectPath);
    }
  }

  // An archived project with no chat of its own is listed with the archived rows, to be restored.
  if (showArchived) for (const pp of archivedProjects) addProject(pp);

  // Group topics by project path
  const topicsByProject = new Map<string, Topic[]>();

  // Native sub-agents (`subagentOf`, projected by the server from `subagents`)
  // nest under the chat or terminal that spawned them, like a CLI child's
  // terminal does: never a chat row of their own. Attilio, 04/10: «non dovrei
  // vedere i sub-agent come tab, se proprio come sotto tab nella sidebar».
  // A child whose parent is not here (archived away, another machine) falls
  // back to the normal grouping, so it is still reachable.
  // An archived chat has a row only while pinned or with archived rows shown.
  const chatHasNoRow = (sessionKey: string) => {
    if (!hasChat(sessionKey)) return true;
    const p = topicBySessionKey(opts.topics, sessionKey)!;
    return p.archived && !showArchived && !pinnedIds.has(p.id);
  };
  const { hasChat } = topicIndex;
  const terminalIds = new Set(terminalSessions.map((ts) => ts.id));
  const chatChildrenByParent = new Map<string, Topic[]>();
  // A chat nests under the chat that spawned it, or the one a person (or an
  // allowed agent) moved it under by hand (`adoptedBy`, card 43ff321b).
  // A sub-agent that made or opened a project is drawn under the project: under
  // a parent whose row is closed, the project had no row at all.
  const nestParentOf = (t: Topic) => (t.subagentOf && holdsProjectRow(t) ? undefined : t.subagentOf ?? t.adoptedBy);
  // Only the topics that name a parent can nest: the index keeps them apart, so
  // this loop does not walk every topic (archived included) on each rebuild.
  for (const t of topicIndex.nestCandidates) {
    const parent = nestParentOf(t);
    if (!parent) continue;
    if (!terminalIds.has(parent) && chatHasNoRow(parent)) continue;
    const arr = chatChildrenByParent.get(parent) || [];
    arr.push(t);
    chatChildrenByParent.set(parent, arr);
  }

  // The grouping by project is cached with the index; only a group that holds
  // a nested chat is filtered here, so the common rebuild copies no topic list.
  const nestedIds = new Set<string>();
  const touchedGroups = new Set<string | null>();
  for (const arr of chatChildrenByParent.values()) {
    for (const t of arr) {
      nestedIds.add(t.id);
      touchedGroups.add(groupKeyOf(t));
    }
  }
  const withoutNested = (key: string | null, arr: Topic[]) => (touchedGroups.has(key) ? arr.filter((t) => !nestedIds.has(t.id)) : arr);
  for (const [pp, arr] of topicIndex.topicsByProject) {
    const kept = withoutNested(pp, arr);
    if (kept.length > 0) topicsByProject.set(pp, kept);
  }
  const standaloneChats = withoutNested(null, topicIndex.standaloneChats);

  // Group terminals by project (cwd match)
  // Sort paths longest-first so /foo/bar matches before /foo
  const sortedProjectPaths = [...projectPaths].sort((a, b) => b.length - a.length);
  const terminalsByProject = new Map<string, TerminalSessionInfo[]>();
  const standaloneTerminals: TerminalSessionInfo[] = [];

  // Sub-agent map: orchestrator → the children it spawned. A child terminal is
  // stamped with its parent's sessionKey. The parent is EITHER another terminal
  // (its sessionKey == its id) OR a CHAT topic (its sessionKey == topic.sessionKey,
  // e.g. `topic:<id>`) — a chat orchestrator that spawned sub-agents via the MCP
  // `spawn_agent` tool. BOTH cases nest the child under the parent row so the user
  // sees / monitors / navigates to it from where it was launched. Children whose
  // parent is neither (unknown/stale key) fall through to the flat grouping below
  // so they still appear somewhere.
  const terminalById = new Map(terminalSessions.map(t => [t.id, t]));
  const subAgentsByParent = new Map<string, TerminalSessionInfo[]>();      // parent is a terminal (keyed by its id)
  const subAgentsByChatParent = new Map<string, TerminalSessionInfo[]>();  // parent is a chat topic (keyed by its sessionKey)
  for (const ts of terminalSessions) {
    if (!ts.parentSessionKey) continue;
    if (terminalById.has(ts.parentSessionKey)) {
      const arr = subAgentsByParent.get(ts.parentSessionKey) || [];
      arr.push(ts);
      subAgentsByParent.set(ts.parentSessionKey, arr);
    } else if (!chatHasNoRow(ts.parentSessionKey)) {
      const arr = subAgentsByChatParent.get(ts.parentSessionKey) || [];
      arr.push(ts);
      subAgentsByChatParent.set(ts.parentSessionKey, arr);
    }
  }
  // A child nested under EITHER a terminal or a chat parent must not ALSO be
  // emitted as its own flat row. An archived chat draws no row, so its terminal
  // is a flat one: nested there it was nowhere, tab open or not (TOPIC-LISTED-02).
  const isNestedSubAgent = (ts: TerminalSessionInfo) =>
    !!ts.parentSessionKey &&
    (terminalById.has(ts.parentSessionKey) || !chatHasNoRow(ts.parentSessionKey));

  // Map one child terminal → a nested SidebarItem, recursing into its OWN
  // sub-agents (a sub-agent can spawn its own; those are always terminal→terminal).
  const toSubAgentItem = (ts: TerminalSessionInfo): SidebarItem => {
    const nested = buildSubAgentItems(ts.id);
    return {
      ...terminalFolder(ts),
      id: `terminal:${ts.id}`,
      type: 'terminal' as const,
      name: ts.name,
      icon: ts.type === 'claude-code' ? 'claude' : ts.type === 'codex' ? 'codex' : 'terminal',
      lastActivity: terminalLastActivity(ts, sessionLastActivityById),
      ...attentionFields(terminalRowAttention(ts.id, attention)),
      archived: false,
      terminal: ts,
      ...(nested.length ? { subAgents: nested } : {}),
    };
  };
  // A native child's chat row, nested: its own children (native or CLI) one
  // level deeper. Archived children (stop_agent archives them) stay out unless
  // archived rows are shown, or the child is pinned.
  function toChatSubAgentItem(t: Topic): SidebarItem {
    const nested = buildChatSubAgentItems(t.sessionKey);
    return {
      id: t.id,
      type: 'chat' as const,
      name: t.name,
      icon: t.icon || '',
      lastActivity: topicTimestamp(t),
      ...attentionFields(chatRowAttention(t, attention)),
      archived: t.archived,
      ...(t.projectPath ? { projectPath: t.projectPath } : {}),
      ...topicFolder(t.id),
      topic: t,
      ...(pinnedIds.has(t.id) ? { pinned: true } : {}),
      ...(nested.length ? { subAgents: nested } : {}),
    };
  }
  const nestedChatItems = (parentKey: string): Array<{ at: number; item: SidebarItem }> =>
    (chatChildrenByParent.get(parentKey) || [])
      .filter((t) => !t.archived || showArchived || pinnedIds.has(t.id))
      .map((t) => ({ at: new Date(t.createdAt).getTime(), item: toChatSubAgentItem(t) }));
  const nestedTerminalItems = (list: TerminalSessionInfo[] | undefined): Array<{ at: number; item: SidebarItem }> =>
    (list || []).map((ts) => ({ at: new Date(ts.createdAt).getTime(), item: toSubAgentItem(ts) }));
  const byAt = (a: { at: number }, b: { at: number }) => a.at - b.at;
  // Nested sub-agent items for a parent TERMINAL (recursive). Always visible —
  // orchestrator-managed rows aren't gated on an open tab like user terminals.
  function buildSubAgentItems(parentTerminalId: string): SidebarItem[] {
    return [...nestedTerminalItems(subAgentsByParent.get(parentTerminalId)), ...nestedChatItems(parentTerminalId)]
      .sort(byAt).map((e) => e.item);
  }
  // Nested sub-agent items for a parent CHAT topic (by its sessionKey).
  function buildChatSubAgentItems(chatSessionKey: string): SidebarItem[] {
    return [...nestedTerminalItems(subAgentsByChatParent.get(chatSessionKey)), ...nestedChatItems(chatSessionKey)]
      .sort(byAt).map((e) => e.item);
  }
  // Does this nested tree keep its parent row listed with the parent's tab
  // closed? A CLI child does while its session exists (it is live work). A
  // native child is a chat that outlives its turn, so it holds the parent only
  // while it is lit or open, or while one of its own children does.
  const holdsParentRow = (children: SidebarItem[], isOpen: (id: string) => boolean): boolean =>
    children.some((c) => c.type === 'terminal'
      || c.notificationCount > 0
      || isOpen(c.id)
      || holdsParentRow(c.subAgents || [], isOpen));

  for (const ts of terminalSessions) {
    // Sub-agents nested under a terminal parent are rendered inside that
    // parent's row (buildSubAgentItems), never as their own flat entry.
    if (isNestedSubAgent(ts)) continue;
    // Match terminal cwd to the most specific project path
    let matched = false;
    const cwd = resolveProjectFolder(ts.cwd, roots);
    for (const pp of sortedProjectPaths) {
      if (cwd === pp || cwd.startsWith(pp + '/')) {
        const arr = terminalsByProject.get(pp) || [];
        arr.push(ts);
        terminalsByProject.set(pp, arr);
        matched = true;
        break;
      }
    }
    if (!matched) standaloneTerminals.push(ts);
  }

  // ── 2. Build project items ───────────────────────────────────────────────
  // Everything in the sidebar is tab-driven: only show if there's an open tab or unread.
  // A project appears if: its project pane is open, OR any child has an open tab / unread.

  const mappedTerminals = terminalSessions.map((ts) => {
    const cwd = resolveProjectFolder(ts.cwd, roots);
    return cwd === ts.cwd ? ts : { ...ts, cwd };
  });

  for (const pp of projectPaths) {
    const projectTopics = topicsByProject.get(pp) || [];
    const projectTerminals = terminalsByProject.get(pp) || [];
    // Collect the set of pane IDs open inside this project's ProjectWindow
    // Merge callback data (live) with persisted localStorage (for initial load)
    const callbackPanes = new Set<string>();
    const internalPaneIds = new Set<string>();
    for (const folder of [pp, ...(foldersByProject.get(pp) ?? [])]) {
      const { ids: persistedPanes, browserTitles: persistedBrowserTitles, browserUrls: persistedBrowserUrls } = readProjectPaneEntries(folder);
      for (const [pid, title] of persistedBrowserTitles) projectBrowserTitles.set(pid, title);
      for (const [pid, address] of persistedBrowserUrls) projectBrowserUrls.set(pid, address);
      for (const id of projectOpenPanes[folder] ?? []) { callbackPanes.add(id); internalPaneIds.add(id); }
      for (const id of persistedPanes) internalPaneIds.add(id);
    }

    // Project pane open as a top-level tab?
    const hasProjectTab = openProjects.has(pp);

    // Pinned escape: a pinned chat stays listed even archived (a pre-feature
    // close archived it; reopen self-heals via openPanel's unarchive).
    const visibleTopics = showArchived ? projectTopics : projectTopics.filter(t => !t.archived || pinnedIds.has(t.id));

    // Build children — only those with an open internal tab or unread
    const children: SidebarItem[] = [];

    for (const t of visibleTopics) {
      // A chat shows if its pane is open inside the project, OR has a pending
      // notification (server unread or Claude needs-you) so an awaiting-approval
      // chat surfaces in the sidebar even with no open tab.
      const chatPaneId = `chat:${t.id}`;
      const hasInternalTab = internalPaneIds.has(chatPaneId) || internalPaneIds.has(t.id);
      const hasTopLevelTab = openPanelSet.has(t.id);
      const chatAttention = chatRowAttention(t, attention);
      const notificationCount = chatAttention.count;
      // Sub-agents this chat spawned as an orchestrator (MCP spawn_agent) nest
      // under its row and keep it visible even with the tab closed, so a running
      // sub-agent is never orphaned from where it was launched.
      const chatSubAgents = buildChatSubAgentItems(t.sessionKey);
      const subAgentsHold = holdsParentRow(chatSubAgents, (id) => openPanelSet.has(id) || internalPaneIds.has(`chat:${id}`) || internalPaneIds.has(id));
      // Pinned escape (fourth explicit exception, after archived/tab/notification):
      // a pinned chat keeps its row with the tab closed. A topic open in another
      // window (detachedTopicIds) is the fifth; a live sub-agent is the sixth —
      // same `||` escape pattern.
      // Closed inside the window and not archived: a closed row (lib/closedRows.ts).
      // A chat created for the person (`listed`: a hand-off, a topic opened with
      // its first message) is a closed row too while nothing holds it open, so
      // work started on their behalf shows up without opening it by hand.
      // So is a sub-agent whose parent has no row: it gets no tab of its own
      // (useProjectChatSync), so without this nothing would list it.
      const orphaned = !!t.subagentOf && !terminalIds.has(t.subagentOf) && chatHasNoRow(t.subagentOf);
      const chatClosed = !t.archived && !hasInternalTab && !hasTopLevelTab && (!!opts.closedProjectChatIds?.has(t.id) || !!t.listed || orphaned);
      if (!t.archived && !hasInternalTab && !hasTopLevelTab && notificationCount === 0 && !pinnedIds.has(t.id) && !detachedTopicIds.has(t.id) && !subAgentsHold && !chatClosed) continue;
      // Sfissandola, resta qualcosa a tenerla su? Per una chat ARCHIVIATA no,
      // qualunque cosa abbia aperta: la taglia il filtro qui sopra (`:413`),
      // dove il pin è l'unica eccezione a «niente archiviate».
      const chatPinOnly = pinnedIds.has(t.id) && (t.archived
        ? !showArchived
        : !hasInternalTab && !hasTopLevelTab && notificationCount === 0 && !detachedTopicIds.has(t.id) && !subAgentsHold && !chatClosed);
      children.push({
        id: t.id,
        type: 'chat',
        name: t.name,
        icon: t.icon || '',
        lastActivity: topicTimestamp(t),
        ...attentionFields(chatAttention),
        archived: t.archived,
        projectPath: pp,
        ...topicFolder(t.id),
        topic: t,
        ...(pinnedIds.has(t.id) ? { pinned: true } : {}),
        ...(chatPinOnly ? { pinOnly: true } : {}),
        ...(chatClosed ? { closed: true } : {}),
        ...(detachedTopicIds.has(t.id) ? { detachedWindowLabel: detachedTopicIds.get(t.id)!.windowLabel ?? "" } : {}),
        ...(chatSubAgents.length ? { subAgents: chatSubAgents } : {}),
      });
    }

    // Tab-driven, same rule as standalone terminals + project chats: a terminal
    // shows ONLY while its pane is actually open — inside this project's window
    // (internalPaneIds) or as a top-level tab (openPanelSet). Previously project
    // terminals were listed unconditionally as "active resources", so closing a
    // terminal tab left its sidebar row behind: the row tracked "session is
    // running", not "tab is open", and the PTY lingers ~60s for the undo grace.
    // Gating on the open tab makes a closed tab vanish from the sidebar
    // immediately (⌘Z within the grace window still restores tab + row); a
    // detached-but-running session stays reachable from Processes / Agents.
    for (const ts of projectTerminals) {
      const termPaneId = `terminal:${ts.id}`;
      const projSubAgents = buildSubAgentItems(ts.id);
      // Tab-driven gate, EXCEPT orchestrator-managed rows: a session that is
      // itself a sub-agent, or that has spawned sub-agents, stays visible so the
      // tree can be monitored regardless of its own open tab.
      const orchestratorManaged = !!ts.parentSessionKey || holdsParentRow(projSubAgents, (id) => openPanelSet.has(id) || internalPaneIds.has(`chat:${id}`) || internalPaneIds.has(id));
      // Pinned escape (same `||` pattern as chats/projects): a pinned terminal
      // keeps its row inside the project even with the tab closed. Pin keys use
      // the pane-id form `terminal:<sessionId>`.
      // A lit terminal stays with its tab closed, like a lit chat (ATTN-14).
      const termAttention = terminalRowAttention(ts.id, attention);
      if (!internalPaneIds.has(termPaneId) && !openPanelSet.has(termPaneId) && !orchestratorManaged && !pinnedIds.has(termPaneId) && termAttention.count === 0) continue;
      children.push({
        id: termPaneId,
        type: 'terminal',
        name: ts.name,
        icon: ts.type === 'claude-code' ? 'claude' : ts.type === 'codex' ? 'codex' : 'terminal',
        lastActivity: terminalLastActivity(ts, sessionLastActivityById),
        ...attentionFields(termAttention),
        archived: false,
        projectPath: pp,
        ...terminalFolder(ts),
        terminal: ts,
        ...(pinnedIds.has(termPaneId) ? { pinned: true } : {}),
        ...(pinnedIds.has(termPaneId) && !internalPaneIds.has(termPaneId) && !openPanelSet.has(termPaneId) && !orchestratorManaged && termAttention.count === 0
          ? { pinOnly: true } : {}),
        ...(projSubAgents.length ? { subAgents: projSubAgents } : {}),
      });
    }

    // Browser panes opened INSIDE this project window — nested as project
    // children (same tab-driven rule via internalPaneIds). Without this a
    // project-internal browser had no sidebar row at all (it's not a topic, and
    // §5 only saw top-level openPanels).
    for (const paneId of internalPaneIds) {
      if (!paneId.startsWith('browser:')) continue;
      projectInternalBrowserIds.add(paneId);
      children.push(buildBrowserItem(paneId, pp, true));
    }

    // A file, the board or another view of this project that lives in another
    // window: no strip here shows it, so this row is the way to it (WINDOW-06).
    for (const paneId of callbackPanes) {
      const type = paneId.slice(0, paneId.indexOf(':'));
      if (!openPanelSet.has(paneId) || !STRAY_VIEW_TYPES.has(type)) continue;
      const config = getPaneConfig(type as PaneType);
      children.push({
        id: paneId, type: 'utility', name: paneTitleById.get(paneId) || config.label, icon: config.icon,
        lastActivity: 0, notificationCount: 0, archived: false, projectPath: pp,
      });
    }

    // Pinned project browsers whose tab is CLOSED — nested back under their
    // origin project (durable title/url via browserOriginById) instead of
    // leaking to §5 as a top-level Fissati row. Marking them in
    // projectInternalBrowserIds keeps §5 from listing them again.
    for (const [paneId, origin] of pinnedProjectBrowsers) {
      if (!origin.projectPath || rootOf(origin.projectPath) !== pp) continue;
      if (internalPaneIds.has(paneId) || projectInternalBrowserIds.has(paneId)) continue;
      projectInternalBrowserIds.add(paneId);
      const worktreeFolder = worktreeFolderName(origin.projectPath, roots);
      children.push({ ...buildBrowserItem(paneId, pp, false), ...(worktreeFolder ? { worktreeFolder } : {}) });
    }

    // Its chat channels are rows like its chats, always there: a channel has no tab to close.
    const channels = opts.channels?.get(pp) ?? [];
    for (const channel of channels) {
      children.push({
        id: `channel:${channel.chat}`,
        type: 'channel',
        name: channel.name ? channelName(channel.name) : '',
        icon: channel.service,
        lastActivity: channel.last,
        notificationCount: channel.unread,
        ...(channel.unread > 0 ? { litSince: channel.since } : {}),
        archived: false,
        projectPath: pp,
        channel,
      });
    }

    // Project shows if: has project tab, or has visible children — or is
    // pinned (Fissati escape; pin keys use the raw-path item id form).
    // A closed project tab keeps its row until archived (the closed state).
    const projectClosed = !hasProjectTab && closedProjects.has(pp);
    const projectPinned = pinnedProjects.has(pp);
    // Archived is the row's flag while no chat is live: a chat written after it brings the project back.
    const shelved = archivedProjects.has(pp) && projectTopics.every((t) => t.archived);
    if (shelved && !showArchived && !hasProjectTab && !projectPinned && !children.some((c) => c.type === 'terminal' || c.notificationCount > 0)) continue;
    if (!hasProjectTab && children.length === 0 && !projectPinned && !projectClosed && !(shelved && showArchived)) continue;

    // The channels stand together, before the rest: an order of their own inside the same rule.
    children.sort((a, b) => Number(b.type === 'channel') - Number(a.type === 'channel') || byAttentionThenActivity(a, b));

    const projectActivity = children.length > 0
      ? Math.max(...children.map(c => c.lastActivity))
      : 0;
    // Central rollup — the SAME helper the project tab uses, so the sidebar
    // project row and the project tab always show one count: the lit children
    // of the project (by topic.projectPath / terminal cwd), not just the rows
    // we chose to render.
    const litChildren = projectAttentionChildren(attention, pp, liveTopics, mappedTerminals);
    // A channel with news counts one, like a lit chat (`channelsWithNews`, read by the project's tab too).
    const news = channelsWithNews(channels);
    const projectNotifications = litChildren.length + news.length;
    // Archived is what the `projects` row says (PROJECT-16), never the chats
    // alone: a row on screen over archived chats must offer «Archive», or there
    // is no way to remove it. A folder with no `projects` row has nothing to
    // say it, so it counts as archived only when nothing but its archived chats
    // holds the row (no tab, no pin, no pane).
    const archived = shelved || (!registeredProjects.has(pp) && !archivedProjects.has(pp)
      && !hasProjectTab && !projectPinned && !projectClosed && projectTopics.length > 0 && projectTopics.every((t) => t.archived)
      && children.every((c) => c.type === 'chat' && c.archived));
    const projectLitSince = Math.max(0, ...litChildren.map((c) => c.attention.since), ...news.map((c) => c.since));

    items.push({
      id: `project:${pp}`,
      type: 'project',
      name: getProjectLabel(pp),
      icon: 'folder',
      lastActivity: projectActivity,
      notificationCount: projectNotifications,
      ...(projectNotifications > 0 ? { litSince: projectLitSince } : {}),
      archived,
      projectPath: pp,
      children,
      ...(projectPinned ? { pinned: true } : {}),
      // Il caso che ha fatto sparire «edm contratto»: un progetto le cui chat
      // sono tutte archiviate non ha figli visibili e, senza tab, esisteva in
      // sidebar SOLO perché fissato.
      ...(projectPinned && !hasProjectTab && children.length === 0 && !projectClosed ? { pinOnly: true } : {}),
      ...(projectClosed ? { closed: true } : {}),
    });
  }

  // ── 3. Standalone chats ──────────────────────────────────────────────────
  // Show only if: tab is open OR has unread messages

  for (const t of standaloneChats) {
    // Pinned escape: a pinned chat shows even archived (pre-feature close).
    if (t.archived && !showArchived && !pinnedIds.has(t.id)) continue;
    const chatAttention = chatRowAttention(t, attention);
    const notificationCount = chatAttention.count;
    // Sub-agents this chat spawned as an orchestrator (MCP spawn_agent) — nested
    // under its row, and an escape that keeps the row visible with the tab closed.
    const chatSubAgents = buildChatSubAgentItems(t.sessionKey);
    const subAgentsHold = holdsParentRow(chatSubAgents, (id) => openPanelSet.has(id));
    // Archived items shown when showArchived is on; active items need an open
    // tab, a pending notification (unread / Claude needs-you), a pin, being open
    // in another window (detachedTopicIds), or a live sub-agent — same `||` escape.
    const hasTab = openPanelSet.has(t.id);
    const chatClosed = !hasTab && !t.archived && closedById.has(t.id);
    if (!t.archived) {
      if (!hasTab && notificationCount === 0 && !pinnedIds.has(t.id) && !detachedTopicIds.has(t.id) && !subAgentsHold && !chatClosed) continue;
    }
    // Stessa lettura del ramo dentro-progetto: archiviata, il pin è l'unica
    // deroga a «niente archiviate» (riga sopra), tab aperta o no.
    const chatPinOnly = pinnedIds.has(t.id) && (t.archived
      ? !showArchived
      : !hasTab && notificationCount === 0 && !detachedTopicIds.has(t.id) && !subAgentsHold && !chatClosed);
    items.push({
      id: t.id,
      type: 'chat',
      name: t.name,
      icon: t.icon || '',
      lastActivity: topicTimestamp(t),
      ...attentionFields(chatAttention),
      archived: t.archived,
      ...topicFolder(t.id),
      topic: t,
      ...(pinnedIds.has(t.id) ? { pinned: true } : {}),
      ...(chatPinOnly ? { pinOnly: true } : {}),
      ...(chatClosed ? { closed: true } : {}),
      ...(detachedTopicIds.has(t.id) ? { detachedWindowLabel: detachedTopicIds.get(t.id)!.windowLabel ?? "" } : {}),
      ...(chatSubAgents.length ? { subAgents: chatSubAgents } : {}),
    });
  }

  // ── 4. Standalone terminals ──────────────────────────────────────────────
  // Show only if terminal tab is open (running terminals with open tabs)

  const emittedTerminalIds = new Set<string>();

  for (const ts of standaloneTerminals) {
    const paneId = `terminal:${ts.id}`;
    const subAgents = buildSubAgentItems(ts.id);
    // A normal terminal shows only while its tab is open; but an orchestrator-
    // managed row (one that has spawned sub-agents, or is itself a sub-agent)
    // stays visible so the tree can be monitored even with its pane closed.
    const orchestratorManaged = !!ts.parentSessionKey || holdsParentRow(subAgents, (id) => openPanelSet.has(id));
    // Pinned escape: a pinned standalone terminal survives its tab closing,
    // same as pinned chats. Pin key is the pane-id form `terminal:<sessionId>`.
    // A lit terminal stays with its tab closed, like a lit chat (ATTN-14).
    const termAttention = terminalRowAttention(ts.id, attention);
    const termClosed = !openPanelSet.has(paneId) && closedById.has(paneId);
    if (!openPanelSet.has(paneId) && !orchestratorManaged && !pinnedIds.has(paneId) && termAttention.count === 0 && !termClosed) continue;
    emittedTerminalIds.add(paneId);
    items.push({
      id: paneId,
      type: 'terminal',
      name: ts.name,
      icon: ts.type === 'claude-code' ? 'claude' : ts.type === 'codex' ? 'codex' : 'terminal',
      lastActivity: terminalLastActivity(ts, sessionLastActivityById),
      ...attentionFields(termAttention),
      archived: false,
      ...terminalFolder(ts),
      terminal: ts,
      ...(pinnedIds.has(paneId) ? { pinned: true } : {}),
      ...(pinnedIds.has(paneId) && !openPanelSet.has(paneId) && !orchestratorManaged && termAttention.count === 0 && !termClosed ? { pinOnly: true } : {}),
      ...(termClosed ? { closed: true } : {}),
      ...(subAgents.length ? { subAgents } : {}),
    });
  }

  // Closed terminals whose session is no longer in the roster (the close
  // retires it after its grace window) or lives under a project: the record
  // is what reopens them, resuming the conversation (reopenClosedTab).
  for (const [paneId, record] of closedById) {
    if (record.pane.type !== 'terminal' || emittedTerminalIds.has(paneId) || openPanelSet.has(paneId)) continue;
    const sessionId = paneId.slice('terminal:'.length);
    const meta = record.terminal ?? {};
    const sessionType = meta.sessionType ?? 'shell';
    items.push({
      id: paneId,
      type: 'terminal',
      name: meta.name || record.pane.title || 'Terminal',
      icon: sessionType === 'claude-code' ? 'claude' : sessionType === 'codex' ? 'codex' : 'terminal',
      lastActivity: record.closedAt ?? 0,
      notificationCount: 0,
      archived: false,
      closed: true,
      terminal: { id: sessionId, name: meta.name || record.pane.title || 'Terminal', createdAt: new Date(record.closedAt ?? 0).toISOString(), cwd: meta.cwd ?? '', command: '', clients: 0, type: sessionType },
      ...(pinnedIds.has(paneId) ? { pinned: true } : {}),
    });
  }

  // ── 5. Browser panes — driven by `openPanels`, NOT by `browserContexts` ──
  //
  // The sidebar must mirror every open tab. Driving the loop from
  // `browserContexts` (server-side state) caused a real desync: a freshly-
  // opened pane lands in `openPanels` synchronously, but the server-side
  // context registration takes a network round-trip to come back from
  // `/api/browser/status`. During that window the tab bar shows the new
  // browser tab and the sidebar doesn't — until the next poll.
  //
  // Now we iterate every `browser:` paneId in openPanels. If a matching
  // `BrowserContextInfo` exists, use its title / url for the row label;
  // if not, fall back to "Browser". Either way the sidebar always lists
  // every open browser pane.
  // Top-level browser panes (openPanels) PLUS any pinned browser whose tab has
  // been closed — the pinned escape, mirroring standalone terminals (§4): a
  // pinned browser survives its tab closing so it stays in the Fissati block.
  // Project-internal browsers are already emitted as nested project children
  // above (projectInternalBrowserIds), so skip them here to avoid a duplicate.
  const topLevelBrowserIds = new Set<string>();
  for (const paneId of openPanelSet) {
    if (paneId.startsWith('browser:')) topLevelBrowserIds.add(paneId);
  }
  for (const paneId of pinnedIds) {
    if (paneId.startsWith('browser:')) topLevelBrowserIds.add(paneId);
  }
  for (const [paneId, record] of closedById) {
    if (record.pane.type === 'browser') topLevelBrowserIds.add(paneId);
  }
  for (const paneId of topLevelBrowserIds) {
    if (projectInternalBrowserIds.has(paneId)) continue;
    items.push(buildBrowserItem(paneId));
  }

  // ── 5b. Utility tabs (`__board__`, `__dashboard__`, …) — tab-driven like
  // every other row: an open utility tab gets a sidebar row, a closed one
  // doesn't. Before this, the Board generale tab was the ONE open tab with no
  // sidebar presence — "dovrebbe essere uguale per tutti il sistema". Label +
  // icon come from PANE_CONFIG (the same source the tab bar uses).
  const utilityIds = new Set([...openPanelSet].filter(isUtilityPanelId));
  for (const paneId of closedById.keys()) if (isUtilityPanelId(paneId)) utilityIds.add(paneId);
  for (const paneId of utilityIds) {
    const utilType = parseUtilityPanelType(paneId);
    if (!utilType) continue;
    // 'board' is the ONE utility with a dedicated sidebar row of its own (the
    // "Board generale" shortcut at the top of the tree, which also carries the
    // open-task count). Emitting a generic row here too gave it TWO identical
    // "Board generale" entries the moment you opened it — one pinned at the
    // top, one appended at the bottom / in Strumenti ("non ha bisogno di avere
    // anche una ulteriore tab sotto"). The dedicated row is tab-aware, so it
    // covers what this loop existed to guarantee: an open tab is visible in the
    // sidebar.
    if (utilType === 'board') continue;
    // Automations have their own row above the Board too (HUBBR-14), selected
    // while the tab is open: a generic row would list them twice.
    if (utilType === 'automations' || utilType === 'agents' || utilType === 'channel' || utilType === 'system-page') continue;
    // The feature map is at hand, not in sight (HUBBR-18): System and the
    // palette open it, the tab bar holds it, the sidebar never lists it.
    if (utilType === 'features') continue;
    const config = getPaneConfig(utilType as PaneType);
    items.push({
      id: paneId,
      type: 'utility',
      name: utilityPanelName(paneId, config.label),
      icon: config.icon,
      lastActivity: 0,
      // No attention subject, like the tab: 0 on both surfaces.
      notificationCount: 0,
      archived: false,
      ...(!openPanelSet.has(paneId) ? { closed: true } : {}),
    });
  }

  // ── 6. Sort: lit first, the most recent entry first, then by activity ────
  //
  // Neither the unread count nor the Claude phase holds a row up any more: a
  // chat that has been read is not lit, and goes back to its place by
  // activity on every window (F5, ATTN-14).
  items.sort(byAttentionThenActivity);

  return items;
}

/**
 * A closed row of the app level: a closed tab that belongs to no project (a
 * browser, a utility page, a chat or a terminal opened outside any project).
 */
function isClosedAppRow(item: SidebarItem): boolean {
  return !!item.closed && item.type !== 'project' && !item.projectPath;
}

/**
 * The closed rows of the app level, moved after everything else as ONE block,
 * each side keeping the order it had. Sorted by activity they used to land
 * between project rows, right under a closed project they have nothing to do
 * with, and read as its children (card 7a60e80e).
 */
export function closedAppRowsLast(items: readonly SidebarItem[]): { rows: SidebarItem[]; closedAppRows: SidebarItem[] } {
  const rows: SidebarItem[] = [];
  const closedAppRows: SidebarItem[] = [];
  for (const item of items) (isClosedAppRow(item) ? closedAppRows : rows).push(item);
  return { rows, closedAppRows };
}

// ── Grouped view helper ────────────────────────────────────────────────────────

// ── Appartenenza al GRUPPO ─────────────────────────────────────────────────────

/**
 * La pane a cui una riga corrisponde.
 *
 * `item.id` è la chiave di RENDER e per quasi tutti i tipi coincide con l'id
 * della pane (`terminal:<id>`, `browser:<ctx>`, `__board__`, l'uuid della
 * topic). L'eccezione è il progetto: la riga è chiavata sul path GREZZO
 * (`project:/Users/…`) mentre la pane usa il path CODIFICATO
 * (`project:%2FUsers%2F…`). Confonderli significa non riconoscere mai un
 * progetto come tab di un gruppo — cioè il bug che questa funzione esiste per
 * non fare.
 */
export function sidebarItemPaneId(item: SidebarItem): string {
  if (item.type === 'project' && item.projectPath) return createPaneId('project', item.projectPath);
  return item.id;
}

export interface SpaceGrouping {
  /** Le righe di ciascun gruppo, per id di gruppo, NELL'ORDINE che avevano. */
  bySpace: Map<string, SidebarItem[]>;
  /** Righe che non sono la tab di nessun gruppo: compaiono per un segnale
   *  (non letto, "attende te", un fissato) senza avere una pane aperta da
   *  nessuna parte. Vanno disegnate fuori dalle card — aprirne una la fa
   *  entrare nel gruppo attivo, e da lì in poi vive lì. */
  loose: SidebarItem[];
}

/**
 * Smista le righe della sidebar nel gruppo a cui appartengono.
 *
 * Perché serve. La sidebar è guidata dalle tab, ma con parecchie vie di fuga:
 * una chat con non letti, un progetto con un figlio che ti aspetta, un
 * terminale orchestratore compaiono ANCHE senza tab aperta. Senza questo
 * smistamento ogni gruppo mostrava la stessa lista di tutti — l'intestazione
 * diceva "Principale" e sotto c'era il progetto di un altro gruppo con le sue
 * sessioni, cioè il gruppo era un'etichetta appoggiata su una lista che non
 * governava.
 *
 * `paneSpaceById` mappa la PANE al suo gruppo: chi non è una pane aperta non
 * sta in nessun gruppo, e finisce in `loose`.
 *
 * Pura di proposito, come tutto questo file: una mappa in ingresso, nessuno
 * store.
 */
export function groupSidebarItemsBySpace(
  items: SidebarItem[],
  paneSpaceById: ReadonlyMap<string, string>,
): SpaceGrouping {
  const bySpace = new Map<string, SidebarItem[]>();
  const loose: SidebarItem[] = [];
  for (const item of items) {
    const spaceId = paneSpaceById.get(sidebarItemPaneId(item));
    if (!spaceId) { loose.push(item); continue; }
    const bucket = bySpace.get(spaceId);
    if (bucket) bucket.push(item);
    else bySpace.set(spaceId, [item]);
  }
  return { bySpace, loose };
}

/**
 * The group a row's tab lives in, found from the pane map rather than from the
 * cards: `groupSidebarItemsBySpace` sorts only the UNpinned rows (a pinned one
 * lives in the tile block above every group), so a pinned row is in no card
 * and a lookup through them finds nothing. Its group is its own pane's, or for
 * a child row with no pane of its own, its parent's. Undefined when neither is
 * a tab of any group.
 */
export function sidebarItemSpace(
  item: SidebarItem,
  items: readonly SidebarItem[],
  paneSpaceById: ReadonlyMap<string, string>,
): string | undefined {
  const own = paneSpaceById.get(sidebarItemPaneId(item));
  if (own) return own;
  const parent = items.find(row => (row.children ?? []).some(child => child.id === item.id));
  return parent ? paneSpaceById.get(sidebarItemPaneId(parent)) : undefined;
}

// ── Raggruppamento per STATO ───────────────────────────────────────────────────
//
// Why. The sidebar sorts the lit rows on top, but does not tell apart what the
// person does: "waits for my answer", "finished and I have not looked", "is
// working" (a turn answering, or a job a closed turn left running: the same
// thing since 2026-10-04). The view by state splits them by the TIER of the
// attention state (ATTN-12): the frame that paints the row, so a chat waiting
// on its job cannot sit under «Waiting for you» (BG-4).
//
// Pura di proposito: le righe di attenzione arrivano dal chiamante, così è
// provabile senza store né WS — come tutto il resto di questo file.

/** Le sezioni della vista per stato. L'ordine è la priorità di lettura. */
export type SidebarStateBucket = 'needs-you' | 'finished' | 'working' | 'rest';

/**
 * Il soggetto di un item, cioè la chiave con cui i Set dei segnali lo conoscono.
 *
 * Non è `item.id`: quello è la chiave di RENDER (`terminal:<id>`, `project:<path>`,
 * l'uuid della topic), mentre i segnali sono chiavati per SOGGETTO (topicId per le
 * chat, terminalSessionId per i terminali). Confonderli è il modo per ottenere
 * bucket sempre vuoti senza un errore.
 */
export function sidebarItemSubject(item: SidebarItem): string | null {
  if (item.type === 'chat') return item.topic?.id ?? item.id;
  if (item.type === 'terminal') return item.terminal?.id ?? null;
  return null;
}

/**
 * Which section an item is in: the tier of its subject. `needs-you` above all,
 * then the lit finished ones (done or error), then the work (a closed turn
 * waiting on its tasks included). Un item senza soggetto (progetto, browser, utility) sta in 'rest':
 * un progetto è un contenitore, e i suoi figli finiscono nelle sezioni per
 * conto proprio.
 */
export function sidebarItemState(item: SidebarItem, attention: AttentionRows): SidebarStateBucket {
  const subject = sidebarItemSubject(item);
  if (!subject) return 'rest';
  const key = item.type === 'chat' ? topicSubject(subject) : terminalSubject(subject);
  const a = attentionOf(attention, key);
  if (item.type === 'chat' && item.topic?.archived) return 'rest';
  if (a.tier === 'needs-you') return 'needs-you';
  if (a.lit) return 'finished';
  if (a.tier === 'working') return 'working';
  return 'rest';
}

/**
 * Partiziona gli item nelle sezioni, PRESERVANDO l'ordine relativo che avevano.
 *
 * Preservarlo conta: `buildSidebarItems` li ha già ordinati per stato acceso e
 * attività, e riordinare dentro la sezione butterebbe via quel lavoro — un
 * utente che rilegge la stessa lista non deve trovare le righe rimescolate.
 *
 * I FIGLI DEI PROGETTI vengono promossi: le chat e i terminali di un progetto
 * vivono in `item.children`, e senza promuoverli la sezione «Ti aspetta»
 * sarebbe cieca a tutto ciò che sta dentro un progetto. Il figlio promosso
 * resta contestualizzato (porta il suo `projectPath`), e il progetto rimane in
 * `rest` con i soli figli che non sono stati promossi.
 */
export function groupSidebarItemsByState(
  items: SidebarItem[],
  attention: AttentionRows,
): Record<SidebarStateBucket, SidebarItem[]> {
  const groups: Record<SidebarStateBucket, SidebarItem[]> = { 'needs-you': [], finished: [], working: [], rest: [] };
  // The project's number is its lit chats: those that leave take theirs along.
  const litUnder = (i: SidebarItem): number => (i.notificationCount > 0 && i.projectPath ? 1 : 0) + (i.subAgents ?? []).reduce((n, c) => n + litUnder(c), 0);
  // A folder's projects hold rows of their own: the walk goes down into them, and
  // what leaves a project leaves its folder's number too.
  const promote = (project: SidebarItem): { kept: SidebarItem; gone: number } => {
    const remaining: SidebarItem[] = [];
    let changed = false;
    let gone = 0;
    for (const child of project.children ?? []) {
      if (child.type === 'project') {
        const inner = promote(child);
        changed ||= inner.kept !== child;
        gone += inner.gone;
        remaining.push(inner.kept);
        continue;
      }
      const bucket = sidebarItemState(child, attention);
      if (bucket === 'rest') remaining.push(child);
      else {
        changed = true;
        groups[bucket].push(child);
        gone += litUnder(child);
      }
    }
    const kept = changed ? { ...project, children: remaining, notificationCount: Math.max(0, project.notificationCount - gone) } : project;
    return { kept, gone };
  };
  for (const item of items) {
    if (item.type === 'project' && item.children?.length) {
      groups.rest.push(promote(item).kept);
      continue;
    }
    // The closed rows of no project stay in ONE final block, whatever their
    // attention tier: lifted to «Waiting for you» a closed chat would sit above
    // the projects, apart from the closed browser (card 7a60e80e).
    groups[isClosedAppRow(item) ? 'rest' : sidebarItemState(item, attention)].push(item);
  }
  return groups;
}

// ── Search filter ──────────────────────────────────────────────────────────────

export function filterSidebarItems(items: SidebarItem[], query: string): SidebarItem[] {
  if (!query) return items;
  const q = query.toLowerCase();

  return items.reduce<SidebarItem[]>((acc, item) => {
    if (item.type === 'project') {
      // Check if project name matches
      const projectMatches = item.name.toLowerCase().includes(q);
      // Filter children
      const matchingChildren = filterSidebarItems(item.children ?? [], query);

      if (projectMatches || (matchingChildren && matchingChildren.length > 0)) {
        acc.push({
          ...item,
          // If project name matches, show all children; otherwise only matching
          children: projectMatches ? item.children : matchingChildren,
        });
      }
    } else {
      if (item.name.toLowerCase().includes(q)) {
        acc.push(item);
      }
    }
    return acc;
  }, []);
}
