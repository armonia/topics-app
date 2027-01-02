/**
 * A chat whose code is still on its way (TOPIC-FIRST-01): the skeleton the
 * transcript itself starts with, in the same place, so a slow start does not stay
 * an empty pane (before that they are not seen: `LateRows`). A chat known to be empty opens on its centred composer, and
 * bubbles before that would announce messages that are not there. A chat born
 * from a question typed in the new tab has its message in its first frame
 * (NEWTAB-ARC-05): bubbles would flash between the field and the question.
 */
import { LateRows } from '../Shared/LateRows';
import { SkeletonChatMessages } from '../Shared/Skeleton';
import { wasBornSending } from '../../state/composerHandoff';
import { knownEmpty } from '../../state/knownEmpty';

export function ChatOpening({ topicId, sessionKey, isMobile }: { topicId: string; sessionKey: string; isMobile: boolean }) {
  const bare = topicId.startsWith('draft:') || wasBornSending(topicId) || knownEmpty(topicId, sessionKey);
  return (
    <div className="chat-under-chrome relative min-h-0 flex-1 overflow-hidden" aria-busy="true">
      {!bare && <LateRows chat={topicId}><SkeletonChatMessages isMobile={isMobile} /></LateRows>}
    </div>
  );
}
