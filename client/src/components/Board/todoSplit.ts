/**
 * Todo split in two: "Ready" (the dispatcher may pick them, in dispatch order)
 * and "Waiting" (scheduled, deferred, queued behind a
 * different card, paused project...). The rule is the server queueReason.tone: the
 * client never re-derives why a card waits. A card with no reason counts as ready.
 */
import type { BoardTask } from '../../lib/board';

type QueueReasonCarrier = Pick<BoardTask, 'queueReason'>;

export function isWaitingCard(task: QueueReasonCarrier): boolean {
  const reason = task.queueReason;
  // `dispatch_off` is a property of the whole board, identical on every card: it says nothing about this one, and
  // counting it would fold the entire column away whenever the switch is off.
  if (!reason || reason.kind === 'dispatch_off') return false;
  return reason.tone === 'waiting' || reason.tone === 'stalled';
}

/** Stable partition: both groups keep the column's order. */
export function splitReadyWaiting<T extends QueueReasonCarrier>(tasks: readonly T[]): { ready: T[]; waiting: T[] } {
  const ready: T[] = [];
  const waiting: T[] = [];
  for (const t of tasks) (isWaitingCard(t) ? waiting : ready).push(t);
  return { ready, waiting };
}

const STORAGE_PREFIX = 'topics.board.todoWaitingOpen:';

/** Open/closed of the waiting group, remembered per board. Closed by default. */
export function readWaitingOpen(boardId: string): boolean {
  try { return window.localStorage.getItem(STORAGE_PREFIX + boardId) === '1'; } catch { return false; }
}

export function writeWaitingOpen(boardId: string, open: boolean): void {
  try { window.localStorage.setItem(STORAGE_PREFIX + boardId, open ? '1' : '0'); } catch { /* storage unavailable: the choice lasts for the page */ }
}
