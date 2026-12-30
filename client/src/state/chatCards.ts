/**
 * THE CARDS A CHAT SENT TO WORK, read off its own transcript.
 *
 * A chat that creates a card or sends one back is waiting on it. The server
 * keeps the opener on the row (`openerTopicId`), but a card the chat only sent
 * back was opened by somebody else: the id the tool returned is what ties it
 * to this chat. Pure over the messages, so the waiting line and the sidebar
 * read the same set.
 */
import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { taskToolCall, taskToolStartsWait } from '../../../shared/task-tool';
import type { ChatMessage } from '../types';
import { getSessionMessagesFromStore, subscribeSession } from './messageStore';
import { createIdCollector } from './settledIds';

const NO_IDS: readonly string[] = [];
/** One list for every chat with no session yet: a new one at each reading is a render loop. */
const NO_MESSAGES: ChatMessage[] = [];

/** The cards one message created or sent back to work. */
function cardIdsOf(message: ChatMessage): readonly string[] {
  if (!message.toolCalls?.length) return NO_IDS;
  return message.toolCalls.flatMap((tc) => {
    if (tc.status === 'error' || tc.error) return [];
    const call = taskToolCall(tc.name, tc.args, tc.result);
    return call?.taskId && taskToolStartsWait(call) ? [call.taskId] : [];
  });
}

export function useChatCardIds(sessionKey: string | undefined): ReadonlySet<string> {
  const subscribe = useCallback((cb: () => void) => (sessionKey ? subscribeSession(sessionKey, cb) : () => {}), [sessionKey]);
  const snapshot = useCallback(() => (sessionKey ? getSessionMessagesFromStore(sessionKey) : NO_MESSAGES), [sessionKey]);
  const messages = useSyncExternalStore(subscribe, snapshot, snapshot);
  // The transcript changes on every streamed chunk: only its last row is read again.
  const collect = useMemo(() => createIdCollector(cardIdsOf), []);
  return useMemo(() => collect(messages), [collect, messages]);
}
