/**
 * The open questions still waiting for the person, among those the server holds
 * open. An answer given while the agent works waits in this window's queue: the
 * server has not seen it yet, so the question is hidden here, not closed. If the
 * person takes the message back, the question is there again.
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { answersOpenQuestion } from '../../../shared/open-questions';
import { isWaitingToSend, subscribeQueue } from '../state/chatQueue';
import type { OpenQuestion } from '../types';

export function useQuestionsToAnswer<T extends { question: OpenQuestion; sessionKey: string }>(asked: readonly T[]): readonly T[] {
  const subscribe = useCallback((cb: () => void) => {
    const offs = [...new Set(asked.map((a) => a.sessionKey))].map((sk) => subscribeQueue(sk, cb));
    return () => { for (const off of offs) off(); };
  }, [asked]);
  // A string, so the snapshot is stable between two equal reads.
  const waiting = useSyncExternalStore(subscribe, () => asked
    .filter((a) => isWaitingToSend(a.sessionKey, (content) => answersOpenQuestion(content, a.question)))
    .map((a) => a.question.id).join(' '));
  return useMemo(() => (waiting ? asked.filter((a) => !waiting.includes(a.question.id)) : asked), [asked, waiting]);
}
