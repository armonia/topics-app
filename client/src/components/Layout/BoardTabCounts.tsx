/**
 * HOW MUCH WORK SITS BEHIND A BOARD TAB, by status.
 *
 * A board tab used to say nothing about the work behind it while the sidebar
 * "Board" row always did. The statuses are `SUMMARY_STATUSES`
 * (`lib/boardTabCounts`, shared with the sidebar): review, which waits for you,
 * and in progress, where agents are working. The numbers come from
 * `boardTasksStore`, the same list the sidebar reads: tab bars are one per
 * split group, so a fetch per reader would mean N fetches.
 *
 * They are no longer drawn as a row of glyphs and numbers in the tab: that row
 * took the label's width (TABSLOT-01). The tab's one slot carries them instead:
 * in progress as the ring (TABSLOT-02), the exact counts in its tooltip. The
 * NUMBER is not one of these counts: it is the lit cards of the attention state
 * (`useBoardAttention`, ATTN-16), never read from a local cache.
 */
import { useEffect, useMemo } from 'react';
import { boardTabCounts, boardWorkCounts, type StatusCount, type WorkCount } from '../../lib/boardTabCounts';
import { useBoardTasks, useBoardTasksLoaded } from '../../lib/boardTasksStore';
import { estimatesByProject, summarizeRunning, type RunningSummary } from '../../../../shared/task-countdown';
import { useBoardFamilies, useBoardProjects } from '../../lib/boardProjectsStore';
import { rollupAttention, useAttentionRows } from '../../state/attention';
import { boardLitCards } from '../../state/attentionRollups';
import { trayLitGroups, type TrayGroup } from '../../../../shared/tray-board';
import type { AttentionTier } from '../../types';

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
const COUNTS_CACHE_PREFIX = 'topics-board-tab-counts:';
function readCachedCounts<T = StatusCount>(key: string): T[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}
function rememberCounts(key: string, counts: readonly unknown[]): void {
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

export interface BoardAttention {
  tier: AttentionTier | null;
  count: number;
  /** The same lit cards by why they wait: what the tooltip says the number is made of. */
  groups: TrayGroup[];
}

const NOTHING_LIT: BoardAttention = { tier: null, count: 0, groups: [] };

/**
 * THE NUMBER of a board tab (ATTN-16): the lit `task:` subjects of the
 * project's board, every board for the general one. Review, parked, and a card
 * whose agent asks something mid-turn, from the same rows the inbox and the
 * Dock count, steps included. A project tab whose path is not resolved yet
 * says nothing rather than every board's total.
 */
export function useBoardAttention(projectPath?: string): BoardAttention {
  const rows = useAttentionRows();
  const tasks = useBoardTasks();
  const ownId = useBoardProjectId(projectPath);
  const projectId = useBoardFamilyIds(ownId);
  return useMemo(() => {
    if (projectPath && !ownId) return NOTHING_LIT;
    const lit = boardLitCards(rows, tasks, projectId);
    const { tier, count } = rollupAttention(lit.map((c) => c.attention));
    return { tier, count, groups: trayLitGroups(lit.map((c) => ({ ...c, projectId: c.projectId ?? '' }))) };
  }, [rows, tasks, projectId, ownId, projectPath]);
}

export function useBoardTabCounts(projectPath?: string): StatusCount[] {
  const tasks = useBoardTasks();
  const ownId = useBoardProjectId(projectPath);
  const projectId = useBoardFamilyIds(ownId);
  const live = useMemo(
    // Finché il percorso non è risolto in un board id NON si conta: mostrare
    // intanto il totale di TUTTI i progetti sarebbe un numero sbagliato che si
    // corregge da solo dopo un giro — e nel frattempo è indistinguibile da uno
    // giusto. Meglio niente per un istante che una cifra che mente.
    () => (projectPath && !ownId ? [] : boardTabCounts(tasks, projectId)),
    [tasks, projectId, ownId, projectPath],
  );
  // Live only once BOTH inputs exist: the feed, and — for a project tab — its
  // board id. Before that the live value is an empty list that means «not yet»,
  // not «zero», and remembering it would erase a real count.
  const loaded = useBoardTasksLoaded() && (!projectPath || projectId !== null);
  const cacheKey = COUNTS_CACHE_PREFIX + (projectPath ? norm(projectPath) : 'all');
  const cached = useMemo(() => readCachedCounts(cacheKey), [cacheKey]);
  useEffect(() => { if (loaded) rememberCounts(cacheKey, live); }, [loaded, live, cacheKey]);
  return loaded ? live : cached;
}

const WORK_CACHE_PREFIX = 'topics-board-work-counts:';

/**
 * The three numbers of a board (`boardWorkCounts`): needs you (`lit`, the
 * caller's rollup of the attention state), working, pending. The tab, the
 * global tile and a project's sub-tab read this one hook, so the same board
 * cannot say two numbers in two places. Remembered like `useBoardTabCounts`,
 * so a reload does not blink the trail away before the feed arrives.
 */
export function useBoardWorkCounts(projectPath: string | undefined, lit: number): WorkCount[] {
  const tasks = useBoardTasks();
  const ownId = useBoardProjectId(projectPath);
  const projectId = useBoardFamilyIds(ownId);
  const live = useMemo(
    () => (projectPath && !ownId ? [] : boardWorkCounts(tasks, projectId, lit)),
    [tasks, projectId, ownId, projectPath, lit],
  );
  const loaded = useBoardTasksLoaded() && (!projectPath || projectId !== null);
  const cacheKey = WORK_CACHE_PREFIX + (projectPath ? norm(projectPath) : 'all');
  const cached = useMemo(() => readCachedCounts<WorkCount>(cacheKey), [cacheKey]);
  useEffect(() => { if (loaded) rememberCounts(cacheKey, live); }, [loaded, live, cacheKey]);
  return loaded ? live : cached;
}

/**
 * What the cards in progress of this board say about time (the soonest to
 * finish, how many are late), from the same feed and the same history of
 * closed cards the cards' own countdown reads. The tab's tooltip words it.
 */
export function useBoardRunning(projectPath?: string): RunningSummary {
  const tasks = useBoardTasks();
  const ownId = useBoardProjectId(projectPath);
  const projectId = useBoardFamilyIds(ownId);
  return useMemo(() => {
    if (projectPath && !ownId) return summarizeRunning([], new Map());
    const inBoard = (id: string) => !projectId || (typeof projectId === 'string' ? id === projectId : projectId.includes(id));
    const running = tasks.filter((t) => t.status === 'in_progress' && !t.parentTaskId && inBoard(t.projectId));
    return summarizeRunning(running, estimatesByProject(tasks));
  }, [tasks, projectId, ownId, projectPath]);
}
