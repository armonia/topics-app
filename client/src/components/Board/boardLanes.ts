/**
 * The board grouped BY PROJECT: one lane per project, each lane the same row of
 * workflow columns the flat board draws. Pure, so the split is tested without
 * a DOM (boardLanes.test.ts).
 *
 * The split happens AFTER the column split, never before: the order inside a
 * column (`groupByStatus`, `columnOfTask`) is already decided, and a lane only
 * keeps the cards of its project in that same order. Grouping never reorders.
 */
import type { WorkflowColumn } from '../../../../shared/workflow';
import type { BoardTask } from '../../lib/board';
import { columnOfCard } from '../../lib/reviewPlace';
import { waitsOnPerson } from '../../lib/waitsOnPerson';

export interface BoardLane {
  projectId: string;
  /** The column id → that project's cards in it, in the board's order. Every column is present, empty or not. */
  columns: Map<string, BoardTask[]>;
  /** How many cards the project has in each column: the lane header's counts. */
  counts: Record<string, number>;
  total: number;
  /** One of the project's cards waits for the person: the lane goes first (`sortProjectGroups`). */
  waiting: boolean;
}

/**
 * Does this board card wait for the person? The server says so (`reviewPlace`
 * in review, `waitOnPerson` elsewhere): one rule over the whole text, never
 * recomputed here over the 240-character preview.
 */
export function taskWaitsOnPerson(task: Pick<BoardTask, 'status' | 'archived' | 'waitOnPerson' | 'reviewPlace'>): boolean {
  return waitsOnPerson(task);
}

/**
 * How many cards each column has, wherever the page draws them: in the column,
 * in a folded group or inside the card of a version. The header says this one,
 * so the whole board's number is the sum of its projects'.
 */
export function columnTotals(tasks: readonly BoardTask[], columns: readonly WorkflowColumn[]): Record<string, number> {
  const totals: Record<string, number> = Object.fromEntries(columns.map((c) => [c.id, 0]));
  for (const t of tasks) {
    const column = columnOfCard(columns, t);
    if (column) totals[column.id] = (totals[column.id] ?? 0) + 1;
  }
  return totals;
}

/**
 * A lane's column needs its OWN droppable id: dnd-kit keys targets by id, and
 * five lanes each registering «todo» would leave four of them unreachable.
 * The suffix is stripped before the drop is planned, so a drop in any lane is
 * the same status change it is on the flat board (the card keeps its project).
 */
const LANE_SEPARATOR = '@lane:';

export function laneDropId(columnId: string, projectId: string): string {
  return `${columnId}${LANE_SEPARATOR}${projectId}`;
}

/** The workflow column a droppable id names: the id itself on the flat board, the prefix in a lane. */
export function columnIdOfDropTarget(id: string): string {
  const at = id.indexOf(LANE_SEPARATOR);
  return at === -1 ? id : id.slice(0, at);
}

/** The project a lane's droppable id belongs to, or null for the flat board's ids and card ids. */
export function projectIdOfDropTarget(id: string): string | null {
  const at = id.indexOf(LANE_SEPARATOR);
  return at === -1 ? null : id.slice(at + LANE_SEPARATOR.length);
}

/**
 * Whether a drop lands in ANOTHER project's lane. A card cannot change project
 * by being dragged: letting the drop through would change its status in a
 * project the person was not looking at, and the card would jump back to its
 * own lane. The drop is refused (and says so) instead. A card dropped on a card
 * of another project counts too. Only the GROUPED board asks: on the flat
 * board cards of every project share the columns and reordering among them is
 * the normal gesture.
 */
export function dropsOnOtherProject(
  task: { projectId: string },
  overId: string | null,
  cardProjectOf: (cardId: string) => string | undefined,
  projectOfLane: (laneKey: string) => string | null = (key) => key,
): boolean {
  if (!overId) return false;
  const laneKey = projectIdOfDropTarget(overId);
  if (laneKey !== null) {
    const laneProject = projectOfLane(laneKey);
    return laneProject !== null && laneProject !== task.projectId;
  }
  const cardProject = cardProjectOf(overId);
  return cardProject !== undefined && cardProject !== task.projectId;
}

/** Toggles one project in the folded set, returning a NEW set (React state). */
export function toggleCollapsed(collapsed: ReadonlySet<string>, projectId: string): Set<string> {
  const next = new Set(collapsed);
  if (next.has(projectId)) next.delete(projectId); else next.add(projectId);
  return next;
}
