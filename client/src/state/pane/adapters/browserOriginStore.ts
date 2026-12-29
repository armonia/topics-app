/**
 * Durable origin map for PROJECT browser panes: contextId → { projectPath, url }.
 *
 * WHY THIS EXISTS (structural fix, 2026-07-08)
 * A browser pane opened INSIDE a project persists its url ONLY in that project's
 * layout snapshot (`topics-project-panes-<hash>`, written via
 * `useProjectLayout.updatePane`) — NEVER in the global `usePaneStore`
 * (`persistBrowserPaneUrl` no-ops for non-store project panes). On close the
 * pane is STRIPPED from that snapshot (+ browser-tombstoned), so the url then
 * survives only on the bounded `closedStack` (50 entries, FIFO). A browser
 * pinned long ago — or one whose close record got corrupted to a
 * non-project/non-browser shape — is EVICTED from that stack, leaving the bare
 * `browser:<ctx>` pin (localStorage `pinnedItems`) with NO project and NO url.
 * Reopening it via its "Fissati" row then falls to a STANDALONE about:blank pane,
 * out of its project — the reported bug.
 *
 * This store is the durable, closedStack-INDEPENDENT association. It is written
 * on EVERY project-browser navigation (the single `updatePane` url choke-point)
 * and — unlike the snapshot — is NOT cleared on close, so `openBrowserPane` can
 * always route a pinned browser back into its owning project with its last url.
 * localStorage (device-local, survives reload/restart), matching the pins it
 * serves (`pinnedItems` is also localStorage-only). Bounded LRU so it can never
 * grow without limit.
 */

import type { ClosedTabRecord } from './closedTabRecord';

const KEY = 'topics-browser-origin-v1';
/** LRU cap. Each entry is tiny (a url + a path); 200 covers any realistic pin set. */
const MAX = 200;
/** An unchanged origin refreshes its LRU timestamp at most this often. */
const ORIGIN_REFRESH_MS = 10 * 60_000;

export interface BrowserOrigin {
  projectPath: string;
  url: string;
  title?: string;
  /** last-write epoch ms — LRU eviction key. */
  ts: number;
}

type OriginMap = Record<string, BrowserOrigin>;

function read(): OriginMap {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as OriginMap) : {};
  } catch {
    return {};
  }
}

function write(map: OriginMap): void {
  try {
    // Bound to the MAX most-recently-written entries (LRU by ts).
    const entries = Object.entries(map);
    if (entries.length > MAX) {
      entries.sort((a, b) => b[1].ts - a[1].ts);
      map = Object.fromEntries(entries.slice(0, MAX));
    }
    localStorage.setItem(KEY, JSON.stringify(map));
  } catch {
    /* localStorage may be full or unavailable — origin is best-effort. */
  }
}

/**
 * Record (or refresh) a project browser's durable origin. Called from
 * `useProjectLayout.updatePane` on every url write. `about:blank`/empty urls are
 * ignored so a dead/initial pane never overwrites a good origin. A later write
 * with no title KEEPS the prior title (merge semantics) — the reopened pane
 * re-derives its title from the loaded page anyway.
 */
export function recordBrowserOrigin(
  contextId: string,
  projectPath: string,
  url: string,
  title?: string,
): void {
  if (!contextId || !projectPath) return;
  if (!url || url === 'about:blank') return;
  const map = read();
  const prev = map[contextId];
  // THE SAME ORIGIN IS NOT A WRITE. `updatePane` reports the url again on
  // every tick of a live page, and each `setItem` of this map appends to
  // WebKit's journal: measured on 15/09/2026, 642 rewrites in 12 minutes
  // (one a second, 8 KB each) from two panes sitting on the same address.
  // Refreshing `ts` only matters for the LRU cut at MAX entries, and an entry
  // refreshed once per window keeps its rank just as well.
  if (
    prev &&
    prev.projectPath === projectPath &&
    prev.url === url &&
    (title === undefined || title === prev.title) &&
    Date.now() - prev.ts < ORIGIN_REFRESH_MS
  ) {
    return;
  }
  map[contextId] = {
    projectPath,
    url,
    title: title ?? prev?.title,
    ts: Date.now(),
  };
  write(map);
}

/** Look up a pinned/closed browser's durable origin by contextId. */
export function getBrowserOrigin(contextId: string): BrowserOrigin | null {
  if (!contextId) return null;
  return read()[contextId] ?? null;
}

/**
 * Resolve the durable project origin for a pinned browser paneId, for the
 * SIDEBAR row. A browser pinned INSIDE a project, once its tab is CLOSED, is
 * STRIPPED from the project snapshot — so the sidebar builder loses both the
 * `projectPath` (row leaks to the top-level Fissati block instead of nesting
 * under its project) AND the page title. This merges the two durable sources so
 * the row can be rebuilt:
 *   1. the origin store (`getBrowserOrigin`) — survives closedStack eviction,
 *      the freshest last-navigation snapshot → wins when present;
 *   2. the closedStack record for this exact pane — covers a pin closed before
 *      the store captured it (e.g. never re-navigated after the store shipped);
 *      its record is still on the bounded stack right after close.
 * Returns null for a bare pin with neither source (genuinely unrecoverable —
 * the url was never stored outside the ephemeral snapshot/stack).
 */
export function resolvePinnedBrowserOrigin(
  paneId: string,
  closedTabs: ClosedTabRecord[],
): BrowserOrigin | null {
  const contextId = paneId.startsWith('browser:') ? paneId.slice('browser:'.length) : paneId;
  const stored = getBrowserOrigin(contextId);
  if (stored?.projectPath) return stored;
  const rec = closedTabs.find(
    (r) =>
      r.pane?.id === paneId &&
      r.level === 'project' &&
      !!r.projectPath &&
      r.pane?.type === 'browser',
  );
  if (rec?.projectPath) {
    return {
      projectPath: rec.projectPath,
      url: typeof rec.pane.url === 'string' ? rec.pane.url : '',
      title: typeof rec.pane.title === 'string' ? rec.pane.title : undefined,
      ts: rec.closedAt || 0,
    };
  }
  return null;
}

/**
 * The browser panes born in one of these folders, their tab closed or not: what
 * archiving an entry with no `projects` row has to unpin.
 */
export function browserPaneIdsOfFolders(folders: ReadonlySet<string>, closedTabs: ClosedTabRecord[]): string[] {
  const ids = new Set<string>();
  for (const [contextId, origin] of Object.entries(read())) {
    if (folders.has(origin.projectPath)) ids.add(`browser:${contextId}`);
  }
  for (const rec of closedTabs) {
    if (rec.pane.type === 'browser' && rec.projectPath && folders.has(rec.projectPath)) ids.add(rec.pane.id);
  }
  return [...ids];
}

/**
 * Session-scoped bridge for the PROJECT-NOT-OPEN case: when a pinned browser is
 * reopened but no ProjectWindow is mounted to claim the `reopen-closed-tab`
 * event, `openBrowserPane` opens the project AND parks the synthetic record here.
 * The ProjectWindow drains its queue on mount and restores the browser (with its
 * url) as soon as it exists. In-memory only — it bridges an async open→mount gap
 * within one session, not across reloads.
 */
const pendingReopens = new Map<string, ClosedTabRecord[]>();

export function enqueueProjectBrowserReopen(projectPath: string, record: ClosedTabRecord): void {
  const list = pendingReopens.get(projectPath) ?? [];
  // De-dup by pane id so a double-click can't queue the same reopen twice.
  if (list.some(r => r.pane.id === record.pane.id)) return;
  list.push(record);
  pendingReopens.set(projectPath, list);
}

export function drainProjectBrowserReopens(projectPath: string): ClosedTabRecord[] {
  const list = pendingReopens.get(projectPath);
  if (!list || list.length === 0) return [];
  pendingReopens.delete(projectPath);
  return list;
}

/**
 * Same open→mount bridge as reopens, but for a plain "open this URL as a browser
 * pane in the project workspace" request — the board's "Apri nel workspace" on a
 * task. When the target ProjectWindow isn't mounted yet, the caller parks the
 * navigate here AND dispatches `topics:open-project`; the window drains this on
 * mount. The live (already-mounted) path handles the dispatched
 * `browser:open-and-navigate` event directly and then clears the queue, so a
 * parked entry never lingers to re-fire on a later remount. In-memory, one
 * session — it bridges the async open→mount gap, not reloads.
 */
export interface PendingBrowserNavigate {
  url: string;
  contextId?: string;
  spawnerKey?: string;
}

const pendingNavigates = new Map<string, PendingBrowserNavigate[]>();

export function enqueueProjectBrowserNavigate(projectPath: string, nav: PendingBrowserNavigate): void {
  if (!projectPath || !nav.url) return;
  const list = pendingNavigates.get(projectPath) ?? [];
  // De-dup by url+context so a double-click can't queue the same navigate twice.
  if (list.some((n) => n.url === nav.url && n.contextId === nav.contextId)) return;
  list.push(nav);
  pendingNavigates.set(projectPath, list);
}

/**
 * A request to show a pane that already lives in a project window, parked
 * because no window claimed it: the window was not mounted (residency evicts
 * hidden project windows past three). `openBrowserPane` parks it when a sidebar
 * click on a project's browser finds nobody to activate the tab, and the window
 * drains it on mount. Without it the click brought the project to the front
 * and left the browser a background tab, not mounted (card c5c1c68f).
 * In-memory, one session, like the queues above.
 */
const pendingPaneFocus = new Map<string, string[]>();

export function enqueueProjectPaneFocus(projectPath: string, paneId: string): void {
  if (!projectPath || !paneId) return;
  const list = pendingPaneFocus.get(projectPath) ?? [];
  if (!list.includes(paneId)) list.push(paneId);
  pendingPaneFocus.set(projectPath, list);
}

export function drainProjectPaneFocus(projectPath: string): string[] {
  const list = pendingPaneFocus.get(projectPath);
  if (!list || list.length === 0) return [];
  pendingPaneFocus.delete(projectPath);
  return list;
}

/**
 * `browser:force-open` handing a browser to the project window that hosts it
 * (card c5c1c68f). Cancelable: the window of `projectPath` claims it with
 * `preventDefault()` and activates or creates the pane; when nobody claims it
 * the window is not mounted, and the caller parks the navigate above for its
 * mount.
 *
 * A name of its own because `browser:open-and-navigate` is also claimed by
 * every app-level cell that holds no project tab when the detail carries no
 * `topicId`, and such a cell opens a second browser of its own, on a fresh
 * context, with the agent's url.
 */
export const PROJECT_BROWSER_HAND_OVER_EVENT = 'browser:hand-to-project';

export interface ProjectBrowserHandOver {
  projectPath: string;
  url: string;
  contextId: string;
}

export function drainProjectBrowserNavigates(projectPath: string): PendingBrowserNavigate[] {
  const list = pendingNavigates.get(projectPath);
  if (!list || list.length === 0) return [];
  pendingNavigates.delete(projectPath);
  return list;
}

/**
 * Quali finestre di progetto sono MONTATE adesso, in questo client.
 *
 * È la «consapevolezza del contesto-finestra» che manca a chi vuole promuovere
 * qualcosa nel workspace: senza, l'unica mossa possibile è sparare
 * `topics:open-project` a ogni click e sperare — cioè APRIRE (o rialzare) la
 * finestra del progetto anche quando era già lì, e parcheggiare una navigazione
 * che poi rischia di rispuntare a un mount successivo. Con questo registro chi
 * apre può distinguere i due casi: finestra già montata ⇒ basta l'evento, niente
 * apertura forzata e niente parcheggio; finestra chiusa ⇒ parcheggia e chiedi
 * l'apertura (ed è il solo caso in cui la finestra si apre).
 *
 * Conteggio, non booleano: la stessa cartella può essere montata da due
 * superfici (una finestra staccata, una seconda istanza), e la smontatura della
 * prima non deve dichiarare chiusa la seconda.
 */
const mountedProjectWindows = new Map<string, number>();

/** Dichiara montata la finestra di `projectPath`. Torna la sua de-registrazione
 *  (da usare come cleanup dell'effetto che l'ha chiamata). */
export function registerProjectWindow(projectPath: string): () => void {
  if (!projectPath) return () => {};
  mountedProjectWindows.set(projectPath, (mountedProjectWindows.get(projectPath) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (mountedProjectWindows.get(projectPath) ?? 1) - 1;
    if (n > 0) mountedProjectWindows.set(projectPath, n);
    else mountedProjectWindows.delete(projectPath);
  };
}

/** C'è una finestra montata per questo progetto in questo client? */
export function isProjectWindowMounted(projectPath: string): boolean {
  return (mountedProjectWindows.get(projectPath) ?? 0) > 0;
}

