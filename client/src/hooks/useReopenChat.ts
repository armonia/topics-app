import { useCallback, type RefObject } from 'react';
import type { Topic } from '../types';
import { appToast } from '../state/appToast';
import { startReopening } from '../state/reopenings';
import type { EnsureTopic } from './useTopics';
import { useRefMirror } from './useRefMirror';
import { useT } from './useT';

/** Long enough to be read and pressed: the tab keeps the same words when it has no chat to draw. */
const FAILED_TOAST_MS = 20_000;

/**
 * Opening a closed chat reopens it on the server, whatever brought the person there.
 * One function for every road (a link, a row, ⇧⌘T, an undo), so that each keeps its
 * tab while the answer travels and says it when it fails. One this window does not
 * hold is read first: it may be the coordinator, archived by design.
 */
export function useReopenChat({ topicsRef, archiveTopic, ensureTopic }: {
  topicsRef: RefObject<Record<string, Topic>>;
  archiveTopic: (id: string, archived: boolean) => Promise<boolean>;
  ensureTopic: EnsureTopic;
}): (id: string) => void {
  const trRef = useRefMirror(useT());
  return useCallback((id: string) => startReopening(id, async () => {
    const held = topicsRef.current[id];
    if (held?.isGlobalOrchestrator) return 'reopened';
    if (held) return (await archiveTopic(id, false)) ? 'reopened' : 'failed';
    let gone = false;
    const topic = await ensureTopic(id, { reopen: true, onGone: () => { gone = true; } });
    return topic ? 'reopened' : gone ? 'gone' : 'failed';
  }, (retry) => appToast.error(trRef.current('chat.reopenFailed'), FAILED_TOAST_MS, { label: trRef.current('common.retry'), onClick: retry })), [topicsRef, archiveTopic, ensureTopic, trRef]);
}
