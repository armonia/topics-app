/**
 * WHICH CHAT the card's drawer reads its conversation from (KANBAN-150).
 *
 * The run that is going on now first: `assignedTopicId`. Once the card goes
 * back to the queue, is parked or is done, that binding is emptied and the
 * transcript used to vanish from the card with it. `topicId` is the card's own
 * chat, kept across all of that, so the conversation stays readable.
 */
export function taskSessionTopicId(task: { assignedTopicId?: string | null; topicId?: string | null } | null | undefined): string | null {
  return task?.assignedTopicId || task?.topicId || null;
}
