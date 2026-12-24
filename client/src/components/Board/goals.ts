/**
 * The open goals of the Plan as the board draws them: one card per goal title of
 * a project, however many areas carry that title (the areas are its groups).
 * Pure, so the counting and the hiding are tested without a DOM (goals.test.ts).
 */
import type { PlanCard, PlanMilestone, PlanTree } from '../../../../shared/plan';
import type { BoardTask } from '../../lib/board';
import { taskWaitsOnPerson } from './boardLanes';
import type { BoardFilters } from './constants';

/** `GET /api/plan/forecast`: computed by the server, never here. */
export interface GoalForecast {
  eta90: string | null;
  firstEta90: string | null;
  computedAt: string | null;
  failed: boolean;
  /** `label` is the key of the queue that holds the most hours; the screen names it. */
  brake: { label: string; hours: number } | null;
  /** End minus first estimate, in hours; positive = late. */
  delayHours?: number | null;
  /** A day with no card closed (or no review exit) has no value. */
  trends: { closedPerDay: number[]; lifeHours: (number | null)[]; bounceShare: (number | null)[] } | null;
}

export interface GoalGroup {
  areaId: string;
  areaName: string;
  areaPosition: number;
  milestoneId: string;
  done: number;
  total: number;
  /** The open cards linked to this goal in this area. */
  cards: PlanCard[];
  /** The done ones: not listed, but left out of the Done column all the same. */
  doneIds: string[];
}

export interface Goal {
  key: string;
  projectId: string;
  projectName: string;
  title: string;
  groups: GoalGroup[];
  done: number;
  total: number;
  /** Ids of every linked card, done and sub-cards included. */
  cardIds: string[];
  /** Linked cards that wait for the person (`waitOnPerson`, the server's one rule). */
  waiting: BoardTask[];
  /** Linked cards with something to tidy up (duplicate, stale, no owner...). */
  attention: PlanCard[];
}

export const goalKey = (projectId: string, title: string): string => `${projectId}\u001f${title.trim().replace(/\s+/g, ' ').toLocaleLowerCase()}`;

const flatten = (cards: readonly PlanCard[]): PlanCard[] => cards.flatMap((c) => [c, ...flatten(c.children ?? [])]);

export function goalsFromPlan(tree: PlanTree | null, tasksById: ReadonlyMap<string, BoardTask>): Goal[] {
  if (!tree) return [];
  const goals: Goal[] = [];
  for (const project of tree.projects) {
    const byTitle = new Map<string, { title: string; groups: GoalGroup[] }>();
    for (const area of [...project.areas].sort((a, b) => a.position - b.position)) {
      for (const m of area.milestones) {
        if (m.status !== 'open') continue;
        const key = goalKey(project.projectId, m.title);
        const entry = byTitle.get(key) ?? { title: m.title.trim(), groups: [] };
        entry.groups.push(groupOf(area, m));
        byTitle.set(key, entry);
      }
    }
    for (const [key, { title, groups }] of byTitle) {
      const cards = flatten(groups.flatMap((g) => g.cards));
      goals.push({
        key, title, groups,
        projectId: project.projectId,
        projectName: project.name,
        done: groups.reduce((n, g) => n + g.done, 0),
        total: groups.reduce((n, g) => n + g.total, 0),
        cardIds: [...cards.map((c) => c.id), ...groups.flatMap((g) => g.doneIds)],
        waiting: cards.flatMap((c) => {
          const task = tasksById.get(c.id);
          return task && taskWaitsOnPerson(task) ? [task] : [];
        }),
        attention: cards.filter((c) => c.signals.length > 0),
      });
    }
  }
  // What moves first: the ones waiting for the person, then the rest, then the empty and the finished.
  const rank = (g: Goal) => (g.total === 0 ? 1 : g.done >= g.total ? 2 : 0);
  return goals.sort((a, b) => rank(a) - rank(b) || b.waiting.length - a.waiting.length);
}

function groupOf(area: { id: string; name: string; position: number }, m: PlanMilestone): GoalGroup {
  return {
    areaId: area.id, areaName: area.name, areaPosition: area.position, milestoneId: m.id,
    done: m.progress.done, total: m.progress.total,
    cards: m.tasks.filter((c) => c.status !== 'done'),
    doneIds: flatten(m.tasks).filter((c) => c.status === 'done').map((c) => c.id),
  };
}

/**
 * The cards a goal card stands for, to leave out of the columns: every linked
 * one but those that wait for the person, which stay where the person looks.
 */
export function gatheredIds(goals: readonly Goal[], tasksById: ReadonlyMap<string, BoardTask>): Set<string> {
  const out = new Set<string>();
  for (const goal of goals) {
    for (const id of goal.cardIds) {
      const task = tasksById.get(id);
      if (!task || !taskWaitsOnPerson(task)) out.add(id);
    }
  }
  return out;
}

/** Area name of every linked card, for «group by area». */
export function areaByTask(tree: PlanTree | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const project of tree?.projects ?? []) {
    for (const area of project.areas) {
      for (const m of area.milestones) for (const c of flatten(m.tasks)) out.set(c.id, area.name);
    }
  }
  return out;
}

/** A search or an explicit filter is on: the reader is looking for cards. */
export function looksForCards(filters: BoardFilters): boolean {
  return !!filters.text || [filters.priority, filters.assignedTo, filters.person, filters.computer, filters.initiator, filters.runComputer, filters.labels]
    .some((chosen) => chosen.length > 0);
}

export type GoalState =
  | { kind: 'empty' }
  | { kind: 'finished' }
  | { kind: 'computing' }
  | { kind: 'failed'; since: string | null }
  | { kind: 'on_time' | 'late'; eta: string; lateHours: number };

/** `forecast`: undefined while it is being asked, null when the server has none yet. */
export function goalState(goal: Pick<Goal, 'done' | 'total'>, forecast: GoalForecast | null | undefined): GoalState {
  if (goal.total === 0) return { kind: 'empty' };
  if (goal.done >= goal.total) return { kind: 'finished' };
  if (forecast?.failed) return { kind: 'failed', since: forecast.computedAt };
  if (!forecast?.eta90) return { kind: 'computing' };
  const lateMs = forecast.firstEta90 ? Date.parse(forecast.eta90) - Date.parse(forecast.firstEta90) : 0;
  const lateHours = Math.round(forecast.delayHours ?? lateMs / 3_600_000);
  return { kind: lateHours >= 1 ? 'late' : 'on_time', eta: forecast.eta90, lateHours: Math.max(0, lateHours) };
}
