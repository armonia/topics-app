/** What the composer's text cites with `@`, kept with its draft so a reload does not turn a mention into plain words. */
import { useCallback, useState } from 'react';
import { readStoredDraft, writeStoredDraft } from '../components/Chat/chatDraft';
import type { MentionRef } from '../../../shared/mention';

const keyOf = (topicId: string) => `mentions:${topicId}`;

function stored(topicId: string): MentionRef[] {
  try {
    const list = JSON.parse(readStoredDraft(keyOf(topicId)) ?? '[]') as MentionRef[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

export function useMentionDraft(topicId: string): [MentionRef[], (change: (prev: MentionRef[]) => MentionRef[]) => void] {
  const [kept, setKept] = useState(() => ({ topicId, refs: stored(topicId) }));
  // Another chat in the same pane reads its own, in the render that shows it.
  if (kept.topicId !== topicId) setKept({ topicId, refs: stored(topicId) });
  const change = useCallback((next: (prev: MentionRef[]) => MentionRef[]) => {
    setKept((prev) => {
      const before = prev.topicId === topicId ? prev.refs : stored(topicId);
      const refs = next(before);
      if (refs === before && prev.topicId === topicId) return prev;
      writeStoredDraft(keyOf(topicId), refs.length ? JSON.stringify(refs) : null);
      return { topicId, refs };
    });
  }, [topicId]);
  return [kept.topicId === topicId ? kept.refs : [], change];
}
