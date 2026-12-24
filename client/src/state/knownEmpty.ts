import { cachedAsEmpty, clearCachedMessages } from '../hooks/chatMessageCache';
import { getQueue } from './chatQueue';
import { getTopicPreview } from './topicPreviews';

/**
 * Is this chat empty as far as the DEVICE knows? Read before the server
 * answers, so a reload of an empty chat paints its centred screen in the first
 * frame instead of docking the composer and moving it up on the answer.
 *
 * The empty copy alone can be stale: a message that arrived while the pane was
 * closed left a preview, and a queued one means a turn is in flight.
 */
export function knownEmpty(topicId: string, sessionKey: string): boolean {
  return cachedAsEmpty(sessionKey) && !getTopicPreview(topicId) && getQueue(sessionKey).length === 0;
}

/**
 * The first message is in: the empty copy stops being true now, not at the end
 * of the turn, or a reload in the middle of it would paint an empty chat.
 */
export function forgetKnownEmpty(sessionKey: string): void {
  if (cachedAsEmpty(sessionKey)) clearCachedMessages(sessionKey);
}
