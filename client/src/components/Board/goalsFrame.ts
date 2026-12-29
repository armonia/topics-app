/**
 * A `task:updated` frame written into the plan tree (FEEDCOST-08): a card that
 * stayed where it was changes at most its title, so the tree need not be read.
 */
import type { PlanCard, PlanTree } from '../../../../shared/plan';
import type { BoardTask } from '../../lib/board';

/** The length `goalsView` cuts a card's text at. */
const TEXT_CHARS = 200;

interface Found { card: PlanCard; mother: PlanCard | null }

function find(cards: readonly PlanCard[], id: string, mother: PlanCard | null = null): Found | null {
  for (const card of cards) {
    if (card.id === id) return { card, mother };
    const below = card.children && find(card.children, id, card);
    if (below) return below;
  }
  return null;
}

const listsOf = (tree: PlanTree): PlanCard[][] => tree.projects.flatMap((p) => [
  p.unplaced.tasks,
  ...p.areas.flatMap((a) => a.milestones.map((m) => m.tasks)),
]);

const replaced = (cards: PlanCard[], from: PlanCard, to: PlanCard): PlanCard[] => {
  let next: PlanCard[] | null = null;
  cards.forEach((card, i) => {
    const children = card.children && replaced(card.children, from, to);
    const out = card === from ? to : children !== card.children ? { ...card, children } : card;
    if (out !== card) (next ??= cards.slice())[i] = out;
  });
  return next ?? cards;
};

/**
 * The tree with the frame's card written in (the same object when nothing in it
 * changes), or `null` when only a read can answer: a new column, a new or lost
 * parent, the archive, an open card the tree does not hold.
 */
export function writeGoalFrame(tree: PlanTree, task: BoardTask): PlanTree | null {
  let found: Found | null = null;
  for (const list of listsOf(tree)) if ((found = find(list, task.id))) break;
  // The tree leaves out the closed cards of no goal, and every archived one.
  if (!found) return task.archived || task.status === 'done' ? tree : null;
  const { card, mother } = found;
  if (task.archived || card.status !== task.status) return null;
  const parentId = task.parentTaskId ?? null;
  // A sub-card can sit under its root rather than its direct parent: only a lost or a gained mother counts.
  if (mother && !parentId) return null;
  if (!mother && parentId && listsOf(tree).some((list) => find(list, parentId))) return null;
  // A closed card carries no text in this view.
  const text = card.text === undefined ? undefined : task.text.slice(0, TEXT_CHARS);
  if (text === card.text) return tree;
  const to = { ...card, text: text! };
  return {
    ...tree,
    projects: tree.projects.map((p) => ({
      ...p,
      unplaced: { ...p.unplaced, tasks: replaced(p.unplaced.tasks, card, to) },
      areas: p.areas.map((a) => ({ ...a, milestones: a.milestones.map((m) => ({ ...m, tasks: replaced(m.tasks, card, to) })) })),
    })),
  };
}
