/**
 * What the open version says beyond its counts: who is on it now, what is done,
 * what the deliveries look like and when each step happened. Read from the cards
 * the board already holds. Pure: `goalDossier.test.ts`.
 */
import type { PlanTree } from '../../../../shared/plan';
import type { BoardTask } from '../../lib/board';
import { goalKey, type Goal } from './goals';

type GoalEventKind = 'closed' | 'delivered' | 'started';
export interface GoalEvent { kind: GoalEventKind; at: string; task: BoardTask }

export interface GoalDossier {
  /** An agent is on the card right now, not merely «in progress». */
  working: BoardTask[];
  /** Closed cards, the latest first. */
  done: BoardTask[];
  /** Cards with a picture or a clip of what was delivered, the latest first. */
  evidence: (BoardTask & { previewImage: string })[];
  /** The last step of each card, the latest first. */
  history: GoalEvent[];
}

// `isAgentWorking` also says yes to a queued card: here nobody is on it yet.
const ON_IT: ReadonlySet<string> = new Set(['starting', 'working']);

const latestFirst = (a: string | undefined, b: string | undefined): number => (b ?? '').localeCompare(a ?? '');

function lastEvent(task: BoardTask): GoalEvent | null {
  if (task.status === 'done') return task.completedAt ? { kind: 'closed', at: task.completedAt, task } : null;
  if (task.status === 'review' && task.reviewAt) return { kind: 'delivered', at: task.reviewAt, task };
  if (task.status === 'in_progress' && task.inProgressAt) return { kind: 'started', at: task.inProgressAt, task };
  return null;
}

export function goalDossier(goal: Pick<Goal, 'cardIds'>, tasksById: ReadonlyMap<string, BoardTask>): GoalDossier {
  const cards = [...new Set(goal.cardIds)].flatMap((id) => tasksById.get(id) ?? []);
  return {
    // A card parked mid-turn keeps the chip of when it was moved: the column has to agree.
    working: cards.filter((t) => t.status === 'in_progress' && ON_IT.has(t.dispatchState ?? '')),
    done: cards.filter((t) => t.status === 'done').sort((a, b) => latestFirst(a.completedAt, b.completedAt)),
    evidence: cards.filter((t): t is BoardTask & { previewImage: string } => !!t.previewImage)
      .sort((a, b) => latestFirst(a.completedAt ?? a.reviewAt ?? a.updatedAt, b.completedAt ?? b.reviewAt ?? b.updatedAt)),
    history: cards.flatMap((t) => lastEvent(t) ?? []).sort((a, b) => latestFirst(a.at, b.at)),
  };
}

/** What one area of the version has to reach. */
export interface GoalBriefRow {
  milestoneId: string;
  areaName: string;
  expectedResult: string | null;
  completionCriteria: string | null;
  owner: string | null;
}

/** The written intent of a version, area by area; the board's own view of the plan leaves it out. */
export function goalBrief(tree: PlanTree, goal: Pick<Goal, 'key' | 'projectId'>): GoalBriefRow[] {
  const project = tree.projects.find((p) => p.projectId === goal.projectId);
  return (project?.areas ?? []).flatMap((area) => area.milestones
    .filter((m) => goalKey(goal.projectId, m.title) === goal.key)
    .map((m) => ({
      milestoneId: m.id, areaName: area.name,
      expectedResult: m.expectedResult, completionCriteria: m.completionCriteria, owner: m.owner,
    })));
}
