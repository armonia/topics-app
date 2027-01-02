/**
 * HOW MUCH WORK SITS BEHIND A BOARD TAB, by state of work.
 *
 * The three numbers (`boardWorkCounts` in `lib/boardTabCounts`): what needs
 * you, what works and what waits on something that is not you, by the same rule
 * as the board's own squares (ATTN-16). The tab, the sidebar's Board tile and a
 * project's board chip read the same hooks. The
 * tasks come from `boardTasksStore`, the same list the sidebar reads: tab bars
 * are one per split group, so a fetch per reader would mean N fetches.
 */
import { useBoardInForYou } from '../../state/boardForYou';
import { useEffect, useMemo } from 'react';
import { boardWaitGroups, boardWorkCounts, type WorkCount } from '../../lib/boardTabCounts';
import { useBoardTasks, useBoardTasksLoaded, useBoardTasksSelect } from '../../lib/boardTasksStore';
import { summarizeRunning, type RunningSummary } from '../../../../shared/work-measure';
import { useSharedNow } from '../../state/useSharedNow';
import { useBoardFamilies, useBoardProjects } from '../../lib/boardProjectsStore';
import type { TrayGroup } from '../../../../shared/tray-board';

/** Un percorso confrontabile: la stessa cartella non deve diventare due
 *  progetti diversi per via di uno slash finale. */
const norm = (p: string): string => p.replace(/\/+$/, '');

/**
 * The counts this device last drew for a tab, kept until the 1.5 MB task feed
 * has landed. The feed arrives 1-1.3 s after the first paint, and a trail that
 * grows by 23 px at that moment moves the tab label under it — measured on a
 * reload, 2026-09-03. What is cached is the RESULT (a handful of numbers per
 * tab), never the feed; the live rows replace it as soon as they exist.
 */
function readCachedCounts(key: string): WorkCount[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? (parsed as WorkCount[]) : [];
  } catch {
    return [];
  }
}
function rememberCounts(key: string, counts: readonly WorkCount[]): void {
  try {
    if (counts.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(counts));
  } catch { /* storage denied: the trail simply arrives with the feed */ }
}

/**
 * The counts behind a board tab, for its slot (TABSLOT-02): the cards in
 * review are the number that asks for you, the cards in progress are the ring.
 */
/** The board id of a project tab's path, or null (also for the general board). */
function useBoardProjectId(projectPath?: string): string | null {
  // L'indice serve SOLO alla tab di progetto (per tradurre il percorso in
  // board id): sulla board generale non si sottoscrive nemmeno.
  const index = useBoardProjects(!!projectPath);
  return useMemo(
    () => (projectPath ? index?.find((p) => p.path && norm(p.path) === norm(projectPath))?.projectId ?? null : null),
    [index, projectPath],
  );
}

/**
 * The board ids behind a project tab: its own, plus the projects merged into it
 * (accorpa), whose cards the board shows. A string while there is nothing merged,
 * so every caller that compares ids keeps its fast path.
 */
function useBoardFamilyIds(projectId: string | null): string | readonly string[] | null {
  const families = useBoardFamilies(!!projectId);
  return useMemo(() => {
    if (!projectId) return projectId;
    const merged = families.filter((l) => l.mode === 'accorpa' && l.parentProjectId === projectId).map((l) => l.projectId);
    return merged.length === 0 ? projectId : [projectId, ...merged];
  }, [families, projectId]);
}

const NOTHING_WAITS: TrayGroup[] = [];

/** The cards of a board that wait for you, by why: what the needs-you number is made of. */
export function useBoardWaitGroups(projectPath?: string): TrayGroup[] {
  const tasks = useBoardTasks();
  const ownId = useBoardProjectId(projectPath);
  const projectId = useBoardFamilyIds(ownId);
  return useMemo(() => (projectPath && !ownId ? NOTHING_WAITS : boardWaitGroups(tasks, projectId)), [tasks, projectId, ownId, projectPath]);
}

const WORK_CACHE_PREFIX = 'topics-board-work-counts:';

/** Is this board showing «Per te»? The general one has no path. */
export function useTitleInForYou(projectPath?: string): boolean {
  const ownId = useBoardProjectId(projectPath);
  return useBoardInForYou(projectPath ? ownId : 'all');
}

/**
 * The three numbers of a board (`boardWorkCounts`). The tab, the global tile, a
 * project's board chip and the new tab page read this one hook, so the same board
 * cannot say two numbers in two places. Remembered on this device, so a
 * reload does not blink the trail away before the feed arrives. A project tab
 * whose path is not resolved yet says nothing rather than every board's total.
 */
export function useBoardWorkCounts(projectPath?: string): WorkCount[] {
  const ownId = useBoardProjectId(projectPath);
  const projectId = useBoardFamilyIds(ownId);
  // As text, so a card that moves on another board wakes nobody here.
  const text = useBoardTasksSelect((tasks) => (projectPath && !ownId ? '[]' : JSON.stringify(boardWorkCounts(tasks, projectId))));
  const live = useMemo(() => JSON.parse(text) as WorkCount[], [text]);
  // Live only once BOTH inputs exist: the feed, and, for a project tab, its
  // board id. Before that the live value is an empty list that means «not yet»,
  // not «zero», and remembering it would erase a real count.
  const loaded = useBoardTasksLoaded() && (!projectPath || projectId !== null);
  const cacheKey = WORK_CACHE_PREFIX + (projectPath ? norm(projectPath) : 'all');
  const cached = useMemo(() => readCachedCounts(cacheKey), [cacheKey]);
  useEffect(() => { if (loaded) rememberCounts(cacheKey, live); }, [loaded, live, cacheKey]);
  return loaded ? live : cached;
}

/**
 * What the cards in progress of this board say about time (the soonest to
 * finish, how many are late), from the same feed and the same measure the
 * cards' own countdown reads. The tab's tooltip words it.
 */
export function useBoardRunning(projectPath?: string): RunningSummary {
  const tasks = useBoardTasks();
  const ownId = useBoardProjectId(projectPath);
  const projectId = useBoardFamilyIds(ownId);
  const now = useSharedNow();
  return useMemo(() => {
    if (projectPath && !ownId) return summarizeRunning([], now);
    const inBoard = (id: string) => !projectId || (typeof projectId === 'string' ? id === projectId : projectId.includes(id));
    const running = tasks.filter((t) => t.status === 'in_progress' && !t.parentTaskId && inBoard(t.projectId));
    return summarizeRunning(running, now);
  }, [tasks, projectId, ownId, projectPath, now]);
}
