/** The reply to a card as state (`lib/replyDrafts.ts`): one text wherever the card shows. */
import { useCallback, useSyncExternalStore, type SetStateAction } from 'react';
import { peekReplyDraft, setReplyDraft, subscribeReplyDrafts } from '../lib/replyDrafts';

export function useReplyDraft(taskId: string): [string, (next: SetStateAction<string>) => void] {
  const value = useSyncExternalStore(subscribeReplyDrafts, () => peekReplyDraft(taskId), () => '');
  const set = useCallback((next: SetStateAction<string>) => {
    setReplyDraft(taskId, typeof next === 'function' ? next(peekReplyDraft(taskId)) : next);
  }, [taskId]);
  return [value, set];
}
