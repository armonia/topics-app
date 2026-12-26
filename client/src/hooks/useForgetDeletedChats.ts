import { useEffect } from 'react';
import { forgetChatInStorage } from '../lib/deleteChat';
import type { useWebSocket } from './useWebSocket';

/** A chat deleted for good, in any window: it leaves the lists and this browser's storage. */
export function useForgetDeletedChats(onWSMessage: ReturnType<typeof useWebSocket>['onMessage'], dropTopic: (id: string) => void): void {
  useEffect(() => onWSMessage((msg) => {
    if (msg.type !== 'topic:deleted') return;
    dropTopic(msg.topicId);
    try {
      forgetChatInStorage(localStorage, msg.topicId, msg.sessionKey);
      forgetChatInStorage(sessionStorage, msg.topicId, msg.sessionKey);
    } catch { /* storage blocked: nothing was kept there */ }
  }), [onWSMessage, dropTopic]);
}
