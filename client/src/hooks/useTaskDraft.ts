/**
 * The half-written reply to a card (CHAT-DRAFT-01). One draft per card, on the
 * server (`boardDrafts`): the field on the card's face and the composer of its
 * drawer show the same text, and it survives a restart.
 */
import { useCallback, useEffect, useSyncExternalStore, type SetStateAction } from 'react';
import { boardDrafts } from '../lib/board';

export function useTaskDraft(taskId: string): [string, (next: SetStateAction<string>) => void, (sent?: string) => void] {
  const text = useSyncExternalStore(boardDrafts.subscribeTaskDrafts, () => boardDrafts.peekTaskDraft(taskId), () => '');
  useEffect(() => { void boardDrafts.getTaskDraft(taskId); }, [taskId]);
  const set = useCallback((next: SetStateAction<string>) => {
    boardDrafts.putTaskDraft(taskId, typeof next === 'function' ? next(boardDrafts.peekTaskDraft(taskId)) : next);
  }, [taskId]);
  // With `sent`, only if nothing was typed since it left.
  const drop = useCallback((sent?: string) => {
    if (sent === undefined || boardDrafts.peekTaskDraft(taskId).trim() === sent.trim()) boardDrafts.putTaskDraft(taskId, '');
  }, [taskId]);
  return [text, set, drop];
}
