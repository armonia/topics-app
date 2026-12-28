/**
 * A chat whose code is still on its way (TOPIC-FIRST-01): the skeleton the
 * transcript itself starts with, in the same place, so a slow start never shows
 * an empty pane. A chat known to be empty opens on its centred composer, and
 * bubbles before that would announce messages that are not there.
 */
import { SkeletonChatMessages } from '../Shared/Skeleton';
import { knownEmpty } from '../../state/knownEmpty';

export function ChatOpening({ topicId, sessionKey, isMobile }: { topicId: string; sessionKey: string; isMobile: boolean }) {
  const empty = topicId.startsWith('draft:') || knownEmpty(topicId, sessionKey);
  return (
    <div className="chat-under-chrome relative min-h-0 flex-1 overflow-hidden" aria-busy="true">
      {!empty && <SkeletonChatMessages isMobile={isMobile} />}
    </div>
  );
}
