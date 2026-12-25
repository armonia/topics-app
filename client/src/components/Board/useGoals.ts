/**
 * The goals of a board: the plan tree and each goal's forecast, re-read when a
 * card or a forecast changes, plus the writes the panel makes on `/api/plan`.
 * The previous data stays on screen while a read is in flight.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PlanTree } from '../../../../shared/plan';
import { req, type BoardTask } from '../../lib/board';
import { goalsFromPlan, type BigCard, type Goal, type GoalForecast, type GoalGroup } from './goals';

const REREAD_MS = 600;
const CACHE = 'topics.board.goals';
type Cached = { tree: PlanTree | null; forecasts: [string, GoalForecast | null][] };
const recall = (key: string): Cached => {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? '') as Cached;
    if (Array.isArray(saved.tree?.projects)) return saved;
  } catch { /* nothing saved yet */ }
  return { tree: null, forecasts: [] };
};
const post = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });
const patch = (body: unknown) => ({ method: 'PATCH', body: JSON.stringify(body) });

export function useGoals({ projectId, tasksById, onMessage }: {
  /** Absent = every board. */
  projectId: string | undefined;
  tasksById: ReadonlyMap<string, BoardTask>;
  onMessage?: (handler: (msg: unknown) => void) => (() => void) | void;
}) {
  const cacheKey = `${CACHE}:${projectId ?? 'all'}`;
  const [first] = useState(() => recall(cacheKey));
  const [tree, setTree] = useState<PlanTree | null>(first.tree);
  const [forecasts, setForecasts] = useState<ReadonlyMap<string, GoalForecast | null>>(() => new Map(first.forecasts));
  const [loadFailed, setLoadFailed] = useState(false);
  const round = useRef(0);

  const reload = useCallback(async () => {
    const mine = ++round.current;
    try {
      const query = projectId ? `&projectId=${encodeURIComponent(projectId)}` : '';
      const next = await req<PlanTree>(`/plan?includeDone=1${query}`);
      if (mine !== round.current) return;
      setTree(Array.isArray(next?.projects) ? next : null);
      setLoadFailed(false);
    } catch {
      if (mine === round.current) setLoadFailed(true);
    }
  }, [projectId]);

  const [bigCards, setBigCards] = useState<ReadonlyMap<string, BigCard[]>>(new Map());
  const goals = useMemo(() => goalsFromPlan(tree, tasksById, bigCards), [tree, tasksById, bigCards]);

  // The cards with no area are not in the plan tree. They change rarely, so they
  // are not re-read on every card update: on a new set of projects, on a
  // forecast and after a write made here.
  const projectIds = (tree?.projects ?? []).map((p) => p.projectId).join('\u001d');
  const projectsRef = useRef(projectIds);
  useEffect(() => { projectsRef.current = projectIds; }, [projectIds]);
  const readBigCards = useCallback(async () => {
    const ids = projectsRef.current.split('\u001d').filter(Boolean);
    const entries = await Promise.all(ids.map(async (id): Promise<[string, BigCard[]]> => {
      try {
        const res = await req<{ bigCards?: BigCard[] }>(`/plan/big-cards?${new URLSearchParams({ projectId: id })}`);
        return [id, res?.bigCards ?? []];
      } catch { return [id, []]; } // the goals with areas still show, from the tree
    }));
    setBigCards(new Map(entries));
  }, []);
  useEffect(() => { if (projectIds) void readBigCards(); }, [projectIds, readBigCards]);

  // The goals as a string: the forecasts are asked again when the set changes, not on every card update.
  const asked = goals.map((g) => `${g.projectId}\u001e${g.title}\u001e${g.done}/${g.total}`).join('\u001d');
  const goalsRef = useRef<Goal[]>(goals);
  useEffect(() => { goalsRef.current = goals; }, [goals]);

  const readForecasts = useCallback(async () => {
    const entries = await Promise.all(goalsRef.current.map(async (g): Promise<[string, GoalForecast | null]> => {
      const query = new URLSearchParams({ projectId: g.projectId, title: g.title });
      try {
        const forecast = await req<GoalForecast>(`/plan/forecast?${query}`);
        return [g.key, forecast && typeof forecast === 'object' && 'eta90' in forecast ? forecast : null];
      } catch (e) {
        // No route or no row yet: still being computed. Anything else is a failure to say so.
        if ((e as { status?: number }).status === 404) return [g.key, null];
        return [g.key, { eta90: null, firstEta90: null, computedAt: null, failed: true, brake: null, trends: null }];
      }
    }));
    setForecasts(new Map(entries));
  }, []);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    if (!tree) return;
    try { localStorage.setItem(cacheKey, JSON.stringify({ tree, forecasts: [...forecasts] })); } catch { /* full or private: the next load reads the server */ }
  }, [cacheKey, tree, forecasts]);
  useEffect(() => { if (asked) void readForecasts(); }, [asked, readForecasts]);

  useEffect(() => {
    if (!onMessage) return;
    let timer: number | undefined;
    const off = onMessage((msg) => {
      const type = (msg as { type?: string }).type;
      if (type === 'plan:forecast') { void readForecasts(); void readBigCards(); return; }
      if (type !== 'task:created' && type !== 'task:updated' && type !== 'task:deleted') return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void reload(), REREAD_MS);
    });
    return () => { window.clearTimeout(timer); off?.(); };
  }, [onMessage, reload, readForecasts, readBigCards]);

  // Every write re-reads, also after a failure: a half-done write must show as it is.
  const write = useCallback(async (run: () => Promise<unknown>) => {
    try { await run(); } finally { await Promise.all([reload(), readBigCards()]); }
  }, [reload, readBigCards]);

  const actions = useMemo(() => {
    const areaNamed = async (project: string, name: string): Promise<string> => {
      const found = tree?.projects.find((p) => p.projectId === project)?.areas
        .find((a) => a.name.toLocaleLowerCase() === name.trim().toLocaleLowerCase());
      return found?.id ?? (await req<{ id: string }>('/plan/areas', post({ projectId: project, name: name.trim() }))).id;
    };
    const addMilestone = async (project: string, title: string, areaName: string) => {
      await req('/plan/milestones', post({ areaId: await areaNamed(project, areaName), title }));
    };
    // A goal with cards outside every area is renamed and emptied by the route that knows them.
    const hasLoose = (goal: Goal) => goal.groups.some((g) => g.milestoneId === null);
    const putBigCard = (goal: Goal, change: Record<string, unknown>) =>
      req('/plan/big-cards', { method: 'PUT', body: JSON.stringify({ projectId: goal.projectId, title: goal.title, ...change }) });
    const placed = (goal: Goal) => goal.groups.filter((g): g is GoalGroup & { milestoneId: string } => g.milestoneId !== null);
    return {
      create: (project: string, title: string, areaName: string) => write(() => addMilestone(project, title, areaName)),
      addGroup: (goal: Goal, areaName: string) => write(() => addMilestone(goal.projectId, goal.title, areaName)),
      rename: (goal: Goal, title: string) => write(async () => {
        if (hasLoose(goal)) { await putBigCard(goal, { newTitle: title }); return; }
        for (const g of placed(goal)) await req(`/plan/milestones/${g.milestoneId}`, patch({ title }));
      }),
      dissolve: (goal: Goal) => write(async () => {
        for (const g of placed(goal)) await req(`/plan/milestones/${g.milestoneId}`, { method: 'DELETE' });
        if (hasLoose(goal)) await putBigCard(goal, { branches: [{ area: null, remove: true }] });
      }),
      removeGroup: (milestoneId: string) => write(() => req(`/plan/milestones/${milestoneId}`, { method: 'DELETE' })),
      swapAreas: (a: { areaId: string | null; areaPosition: number }, b: { areaId: string | null; areaPosition: number }) => write(async () => {
        await req(`/plan/areas/${a.areaId}`, patch({ position: b.areaPosition }));
        await req(`/plan/areas/${b.areaId}`, patch({ position: a.areaPosition }));
      }),
      // The same positions, dealt out again in the new order.
      reorderAreas: (order: { areaId: string | null; areaPosition: number }[]) => write(async () => {
        const positions = order.map((g) => g.areaPosition).sort((a, b) => a - b);
        for (const [i, g] of order.entries()) {
          if (g.areaPosition !== positions[i]) await req(`/plan/areas/${g.areaId}`, patch({ position: positions[i] }));
        }
      }),
      link: (taskId: string, milestoneId: string) => write(() => req(`/plan/links/${taskId}`, { method: 'PUT', body: JSON.stringify({ milestoneId }) })),
      unlink: (taskId: string) => write(() => req(`/plan/links/${taskId}`, { method: 'DELETE' })),
    };
  }, [tree, write]);

  return { tree, goals, forecasts, loadFailed, reload, readForecasts, actions };
}

export type GoalActions = ReturnType<typeof useGoals>['actions'];
