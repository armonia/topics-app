/**
 * The open goals of the Plan as the board draws them: one card per goal title of
 * a project, however many areas carry that title (the areas are its groups).
 * Pure, so the counting and the hiding are tested without a DOM (goals.test.ts).
 */
import type { PlanCard, PlanMilestone, PlanTree } from '../../../../shared/plan';
import type { BoardTask } from '../../lib/board';
import { taskWaitsOnPerson } from './boardLanes';
import type { BoardFilters } from './constants';
import { reviewPlaceOf } from '../../lib/reviewPlace';

/** `GET /api/plan/forecast`: computed by the server, never here. */
export interface GoalForecast {
  eta90: string | null;
  firstEta90: string | null;
  computedAt: string | null;
  failed: boolean;
  done?: number;
  total?: number;
  branches?: { areaId: string | null; done: number; total: number }[];
  /** `label` is the key of the queue that holds the most hours; the screen names it. */
  brake: { label: string; hours: number } | null;
  /** End minus first estimate, in hours; positive = late. */
  delayHours?: number | null;
  /** A day with no card closed (or no review exit) has no value. */
  trends: { closedPerDay: number[]; lifeHours: (number | null)[]; bounceShare: (number | null)[] } | null;
}

/** A goal as `GET /api/plan/big-cards` lists it: the only reader of the cards with no area. */
export interface BigCard {
  title: string;
  /** Said by the server only when set; they count for a goal with no milestone. */
  closed?: boolean;
  targetDate?: string;
  branches: { areaId: string | null; cards: { id: string; text: string; status: string }[] }[];
}

export interface GoalGroup {
  /** null, with no milestone: the cards put in the goal without an area. */
  areaId: string | null;
  areaName: string;
  areaPosition: number;
  milestoneId: string | null;
  done: number;
  total: number;
  /** The open cards linked to this goal in this area. */
  cards: PlanCard[];
  /** The done ones: not listed, but left out of the Done column all the same. */
  doneIds: string[];
  /** The milestone's own date (`YYYY-MM-DD`), when one was set. */
  targetDate?: string | null;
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
  /** Every milestone of this title is closed: reached from the menu, hides nothing. */
  closed: boolean;
  /** The date set for the version: the latest of its milestones'. */
  targetDate: string | null;
  /** Linked cards that really wait for the person (`awaitsPerson`). */
  waiting: BoardTask[];
  /** Linked cards held by a technical wait: they stay inside, with a mark. */
  technical: BoardTask[];
  /** Linked cards with something to tidy up (duplicate, stale, no owner...). */
  attention: PlanCard[];
}

export const goalKey = (projectId: string, title: string): string => `${projectId}\u001f${title.trim().replace(/\s+/g, ' ').toLocaleLowerCase()}`;

const flatten = (cards: readonly PlanCard[]): PlanCard[] => cards.flatMap((c) => [c, ...flatten(c.children ?? [])]);

function looseGroup(cards: BigCard['branches'][number]['cards'], projectId: string, targetDate: string | null): GoalGroup {
  return {
    areaId: null, areaName: '', areaPosition: Number.MAX_SAFE_INTEGER, milestoneId: null, targetDate,
    done: cards.filter((c) => c.status === 'done').length, total: cards.length,
    cards: cards.filter((c) => c.status !== 'done').map((c) => ({
      id: c.id, text: c.text, status: c.status as PlanCard['status'], stage: null, dispatchState: null, projectId,
      assignedTopicId: null, originTopicId: null, updatedAt: '', signals: [], sources: [],
    })),
    doneIds: cards.filter((c) => c.status === 'done').map((c) => c.id),
  };
}

export function goalsFromPlan(
  tree: PlanTree | null,
  tasksById: ReadonlyMap<string, BoardTask>,
  bigCards: ReadonlyMap<string, readonly BigCard[]> = new Map(),
): Goal[] {
  if (!tree) return [];
  const goals: Goal[] = [];
  for (const project of tree.projects) {
    const byTitle = new Map<string, { title: string; groups: GoalGroup[]; closed: boolean }>();
    const areas = [...project.areas].sort((a, b) => a.position - b.position);
    // Open milestones first: a title with one open is an open version, whatever else it has closed.
    for (const status of ['open', 'done'] as const) {
      for (const area of areas) {
        for (const m of area.milestones) {
          if (m.status !== status) continue;
          const key = goalKey(project.projectId, m.title);
          const entry = byTitle.get(key) ?? { title: m.title.trim(), groups: [], closed: status === 'done' };
          if (status === 'done' && !entry.closed) {
            // The cards of its closed branches still belong to the version.
            entry.groups[0]!.doneIds.push(...flatten(m.tasks).map((c) => c.id));
          } else entry.groups.push(groupOf(area, m));
          byTitle.set(key, entry);
        }
      }
    }
    for (const big of bigCards.get(project.projectId) ?? []) {
      const loose = big.branches.find((b) => b.areaId === null)?.cards ?? [];
      if (loose.length === 0) continue;
      const key = goalKey(project.projectId, big.title);
      const held = byTitle.get(key);
      const entry = held ?? { title: big.title.trim(), groups: [], closed: big.closed === true };
      entry.groups.push(looseGroup(loose, project.projectId, held ? null : big.targetDate ?? null));
      byTitle.set(key, entry);
    }
    for (const [key, { title, groups, closed }] of byTitle) {
      const cards = flatten(groups.flatMap((g) => g.cards));
      const loaded = cards.flatMap((c) => tasksById.get(c.id) ?? []);
      goals.push({
        key, title, groups, closed,
        targetDate: groups.map((g) => g.targetDate ?? '').sort().pop() || null,
        projectId: project.projectId,
        projectName: project.name,
        done: groups.reduce((n, g) => n + g.done, 0),
        total: groups.reduce((n, g) => n + g.total, 0),
        cardIds: [...cards.map((c) => c.id), ...groups.flatMap((g) => g.doneIds)],
        waiting: closed ? [] : loaded.filter(awaitsPerson),
        technical: closed ? [] : loaded.filter(waitsOnMachine),
        attention: cards.filter((c) => c.signals.length > 0),
      });
    }
  }
  // What moves first: the ones waiting for the person, then the rest, then the empty and the finished.
  const rank = (g: Goal) => (g.closed ? 3 : g.total === 0 ? 1 : g.done >= g.total ? 2 : 0);
  return goals.sort((a, b) => rank(a) - rank(b) || b.waiting.length - a.waiting.length);
}

function groupOf(area: { id: string; name: string; position: number }, m: PlanMilestone): GoalGroup {
  return {
    areaId: area.id, areaName: area.name, areaPosition: area.position, milestoneId: m.id,
    done: m.progress.done, total: m.progress.total,
    targetDate: m.targetDate ?? null,
    // A closed milestone keeps only id and status of its cards: nothing to list.
    cards: m.status === 'open' ? m.tasks.filter((c) => c.status !== 'done') : [],
    doneIds: flatten(m.tasks).filter((c) => m.status !== 'open' || c.status === 'done').map((c) => c.id),
  };
}

/**
 * A goal the columns show: something left to do, or something waiting for the
 * person. A finished or an empty one is reached from the board's bar instead.
 */
export function isLive(goal: Pick<Goal, 'done' | 'total' | 'waiting' | 'closed'>): boolean {
  return !goal.closed && (goal.done < goal.total || goal.waiting.length > 0);
}

/**
 * The cards a goal card stands for, to leave out of the columns: every linked
 * one but those that really wait for the person, which stay where the person looks.
 */
export function gatheredIds(goals: readonly Goal[], tasksById: ReadonlyMap<string, BoardTask>): Set<string> {
  const out = new Set<string>();
  for (const goal of goals) {
    // A closed version hides nothing: what it left open is board work again.
    if (goal.closed) continue;
    for (const id of goal.cardIds) {
      const task = tasksById.get(id);
      if (!task || !awaitsPerson(task)) out.add(id);
    }
  }
  return out;
}

/** The squares of a goal: every card of it the filters let through, and which of them are drawn somewhere else too. */
export interface GoalSquares { tasks: BoardTask[]; echo: ReadonlySet<string> }

/**
 * What each goal's card shows of the cards it holds. `gathered` are the ones the
 * columns leave out: those have no other form than the square, in the first goal
 * that holds them. The rest (they wait for the person, or a search is on) are in
 * their column too.
 */
export function squaresByGoal(goals: readonly Goal[], tasks: readonly BoardTask[], gathered: ReadonlySet<string>): Map<string, GoalSquares> {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const taken = new Set<string>();
  return new Map(goals.map((goal) => {
    const own = [...new Set(goal.cardIds)].flatMap((id) => byId.get(id) ?? []);
    const echo = new Set(own.filter((t) => !gathered.has(t.id) || taken.has(t.id)).map((t) => t.id));
    for (const t of own) taken.add(t.id);
    return [goal.key, { tasks: own, echo }];
  }));
}

/**
 * The open cards no version holds, in the projects that use versions: a project
 * without any is not missing one. A sub-card follows its mother.
 */
export function unversionedIds(goals: readonly Goal[], tasks: readonly BoardTask[]): Set<string> {
  const projects = new Set(goals.map((g) => g.projectId));
  const linked = new Set(goals.flatMap((g) => g.cardIds));
  return new Set(tasks
    .filter((t) => t.status !== 'done' && !t.parentTaskId && projects.has(t.projectId) && !linked.has(t.id))
    .map((t) => t.id));
}

/** Version title of every linked card, an open version before a closed one. */
export function versionByTask(goals: readonly Goal[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const goal of goals) for (const id of goal.cardIds) if (!out.has(id)) out.set(id, goal.title);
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
  return !!filters.text || [filters.priority, filters.assignedTo, filters.person, filters.computer, filters.initiator, filters.runComputer, filters.labels, filters.owners, filters.channels]
    .some((chosen) => !!chosen?.length);
}

/**
 * Done of total, the server's count only (mother cards, as the date is
 * computed). Null until it is read: the plan tree counts sub-cards too, and a
 * number that changes under the eyes is worse than none.
 */
export function goalCounts(forecast: GoalForecast | null | undefined): { done: number; total: number } | null {
  return forecast?.total ? { done: forecast.done!, total: forecast.total } : null;
}

export function groupCounts(group: Pick<GoalGroup, 'areaId'>, forecast: GoalForecast | null | undefined): { done: number; total: number } | null {
  return forecast?.branches?.find((b) => b.areaId === group.areaId) ?? null;
}

/** Openings of the questions the board itself writes: not words for a person. */
const SYSTEM_ASKS = [
  'Tetto della card', 'Fase CI ferma', 'Tre giri', 'La CI non parte', 'La barra non dà un esito', 'Land fermo', // allow-italian: matched against server texts
];

/** A question the board wrote about its own machinery (cap, CI, landing). */
const isMachineAsk = (text: string | undefined): boolean => !!text && SYSTEM_ASKS.some((s) => text.startsWith(s));

type Waiter = Pick<BoardTask, 'status' | 'archived' | 'reviewPlace' | 'waitOnPerson' | 'humanAskClass' | 'waitsOn'>;

/**
 * Does the card really wait for a person? `waitOnPerson` minus the technical
 * cases: a note of the machine, and a review that only waits for CI, landing or
 * another card. In review the server's place is the answer, the one the column
 * and the badge already show.
 */
export function awaitsPerson(task: Waiter): boolean {
  if (task.status === 'review' && task.reviewPlace) return taskWaitsOnPerson(task);
  const wait = task.waitOnPerson;
  if (!wait) return false;
  if (wait.reason === 'human_ask') return task.humanAskClass !== 'system' && !isMachineAsk(wait.detail?.trim());
  if (wait.reason === 'question') return !isMachineAsk(wait.detail?.trim());
  if (wait.reason === 'review') return !isTechnicalWait(task.waitsOn);
  return true;
}

const isTechnicalWait = (wait: Waiter['waitsOn']): boolean => wait?.kind === 'proposal' || wait?.kind === 'time' || wait?.kind === 'cards';

/** A still card that nobody has to act on: a time, a landing, CI, another card, a review that goes on by itself, or a note of the machine. */
export function waitsOnMachine(task: Waiter): boolean {
  if (awaitsPerson(task)) return false;
  return !!task.waitOnPerson || task.reviewPlace?.section === 'moving' || isTechnicalWait(task.waitsOn);
}

/** The question a card asks the person, or nothing: never a machine's note, never an amount of money. */
export function personQuestion(task: Pick<BoardTask, 'status' | 'archived' | 'waitOnPerson' | 'reviewPlace' | 'humanAskClass'>): string | undefined {
  if (!taskWaitsOnPerson(task)) return undefined;
  const place = reviewPlaceOf(task);
  if (place && task.reviewPlace) {
    // The server already kept a machine's note out of `question`.
    const asked = place.section === 'you' ? place.reason.vars.question?.trim() : undefined;
    return asked && !/\$\s?\d|\d\s?\$/.test(asked) ? asked : undefined;
  }
  const wait = task.waitOnPerson;
  if (wait?.reason !== 'question' && wait?.reason !== 'human_ask') return undefined;
  const text = wait.detail?.trim();
  if (!text || /\$\s?\d|\d\s?\$/.test(text)) return undefined;
  if (wait.reason === 'human_ask' && (task.humanAskClass === 'system' || isMachineAsk(text))) return undefined;
  return text;
}

export type GoalState =
  | { kind: 'empty' }
  | { kind: 'finished' }
  | { kind: 'computing' }
  /** The server answered and has no date to give: none yet for this goal, or nothing closed lately to read a pace from. */
  | { kind: 'unavailable' }
  | { kind: 'no_pace' }
  | { kind: 'failed'; since: string | null }
  | { kind: 'on_time' | 'late'; eta: string; lateHours: number };

/** Whole calendar days since a planned day, on this device's calendar; 0 until it has gone by. A bare date is a local day. */
export function overdueDays(date: string, now: Date = new Date()): number {
  const planned = new Date(date.length === 10 ? `${date}T00:00` : date);
  if (Number.isNaN(planned.getTime())) return 0;
  const midnight = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
  return Math.max(0, Math.round((midnight(now) - midnight(planned)) / 86_400_000));
}

/** `forecast`: undefined while it is being asked, null when the server has none yet. */
export function goalState(goal: Pick<Goal, 'done' | 'total'>, forecast: GoalForecast | null | undefined): GoalState {
  if (goal.total === 0) return { kind: 'empty' };
  if (goal.done >= goal.total) return { kind: 'finished' };
  if (forecast?.failed) return { kind: 'failed', since: forecast.computedAt };
  if (forecast === undefined) return { kind: 'computing' };
  if (forecast === null) return { kind: 'unavailable' };
  if (!forecast.eta90) return { kind: 'no_pace' };
  const lateMs = forecast.firstEta90 ? Date.parse(forecast.eta90) - Date.parse(forecast.firstEta90) : 0;
  const lateHours = Math.round(forecast.delayHours ?? lateMs / 3_600_000);
  return { kind: lateHours >= 1 ? 'late' : 'on_time', eta: forecast.eta90, lateHours: Math.max(0, lateHours) };
}
