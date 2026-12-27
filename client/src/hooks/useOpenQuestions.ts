/**
 * The questions an agent pinned above this chat without blocking its turn.
 * Read once, then kept live by `open-questions:updated`; the rows live on the
 * server, so a reload or a restart finds them again.
 */
import { useEffect, useRef, useState } from 'react';
import type { OpenQuestion, WSMessage } from '../types';
import { openQuestionApi } from '../lib/api';
import { subscribeReconnect } from '../lib/wsFrameBus';
import { pruneQuestionDrafts } from '../state/textDrafts';

export function useOpenQuestions(
  topicId: string | null,
  onMessage?: (handler: (msg: WSMessage) => void) => () => void,
) {
  // Labelled with the topic it came from, like `useGoal`: a slow GET for the
  // previous topic must not draw its questions under the new one.
  const [entry, setEntry] = useState<{ topicId: string | null; questions: OpenQuestion[] }>({ topicId, questions: [] });
  const questions = entry.topicId === topicId ? entry.questions : [];
  // Counts the frames of this chat. A frame is the newer truth: the GET that
  // was already in flight when it landed answers with the list as it was
  // before, and writing it would pin again a question the agent had just
  // withdrawn, until a reload (card 553cbd7d).
  const framesRef = useRef(0);

  useEffect(() => {
    if (!topicId) return;
    let live = true;
    const read = () => {
      const framesAtRead = framesRef.current;
      openQuestionApi.list(topicId)
        .then((data) => {
          if (!live || framesRef.current !== framesAtRead) return;
          if (data?.questions) pruneQuestionDrafts(data.questions, topicId);
          setEntry({ topicId, questions: data?.questions ?? [] });
        })
        .catch(() => { /* a failed read keeps whatever the socket delivers */ });
    };
    read();
    // A withdraw frame sent while the socket was down is lost for good: read again on every re-open.
    const off = subscribeReconnect(read);
    return () => { live = false; off(); };
  }, [topicId]);

  useEffect(() => {
    if (!onMessage || !topicId) return;
    return onMessage((msg: WSMessage) => {
      if (msg.type === 'open-questions:updated' && msg.topicId === topicId) {
        framesRef.current += 1;
        pruneQuestionDrafts(msg.questions, topicId);
        setEntry({ topicId, questions: msg.questions });
      }
    });
  }, [onMessage, topicId]);

  return { questions };
}
