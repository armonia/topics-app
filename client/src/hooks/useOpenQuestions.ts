/**
 * The questions an agent pinned above this chat without blocking its turn.
 * Read once, then kept live by `open-questions:updated`; the rows live on the
 * server, so a reload or a restart finds them again.
 */
import { useCallback, useEffect, useState } from 'react';
import type { OpenQuestion, WSMessage } from '../types';
import { openQuestionApi } from '../lib/api';

export function useOpenQuestions(
  topicId: string | null,
  onMessage?: (handler: (msg: WSMessage) => void) => () => void,
) {
  // Labelled with the topic it came from, like `useGoal`: a slow GET for the
  // previous topic must not draw its questions under the new one.
  const [entry, setEntry] = useState<{ topicId: string | null; questions: OpenQuestion[] }>({ topicId, questions: [] });
  const questions = entry.topicId === topicId ? entry.questions : [];

  useEffect(() => {
    if (!topicId) return;
    let live = true;
    openQuestionApi.list(topicId)
      .then((data) => { if (live) setEntry({ topicId, questions: data.questions }); })
      .catch(() => { /* a failed read keeps whatever the socket delivers */ });
    return () => { live = false; };
  }, [topicId]);

  useEffect(() => {
    if (!onMessage || !topicId) return;
    return onMessage((msg: WSMessage) => {
      if (msg.type === 'open-questions:updated' && msg.topicId === topicId) {
        setEntry({ topicId, questions: msg.questions });
      }
    });
  }, [onMessage, topicId]);

  const resolve = useCallback(
    async (questionId: string) => {
      if (!topicId) return;
      await openQuestionApi.resolve(topicId, questionId);
    },
    [topicId],
  );

  return { questions, resolve };
}
