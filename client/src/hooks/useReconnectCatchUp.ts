import { useEffect } from 'react';
import type { RefObject } from 'react';
import { subscribeFirstOpen, subscribeReconnect } from '../lib/wsFrameBus';
import { whenIdle } from '../lib/whenIdle';
import { getExtraTopicIds, withExtraTopics } from '../state/topicSubscriptions';

/**
 * The catch-up a client owes itself after the WS socket has been REPLACED.
 *
 * The server does not replay finished turns to a socket that just opened
 * (`server.ts` only sends the live state), so everything that happened while
 * the client was disconnected exists solely on disk: the open chats have to
 * ask for it. The outbound queue is in the same position — a message typed
 * while the socket was down sits there until somebody drains it.
 *
 * WHY NOT THE CONNECTION STATUS. This used to hang off the
 * `!== 'connected'` to `'connected'` edge of the status the WS hook exposes,
 * and that status is deliberately smoothed: it keeps saying `connected` for
 * three seconds so the status bar does not blink on a hiccup. The reconnect
 * backoff starts at ONE second, and a wake probe reconnects even faster, so
 * the usual reconnection never produced an edge at all: no drain, no history,
 * a chat that stayed frozen on the last turn it saw until the page reloaded.
 *
 * The socket itself has no such smoothing: `subscribeReconnect` fires inside
 * `ws.onopen`, and only for the RE-opens, so the cold start (already served by
 * the mount effects of the chat pane and of the topic list) is not doubled.
 *
 * EXCEPT FOR THE LIST, once. At boot it is read before the socket opens, and a
 * chat moved, renamed or made in between reached neither: the column showed it
 * where it was until a reload (300 ms on a fast machine, longer on a slow line).
 * So the first open reads the list again, when the first frames are done.
 *
 * THE OPEN CHATS ARE NOT ONLY THE PANES. A chat inside a project pane is held
 * by its mounted `ChatPane` (`state/topicSubscriptions.ts`) and is not in
 * `openPanels`, which holds the project's id: reading the panes alone, a turn
 * that ended while the socket was down stayed half drawn in every project
 * chat until a refresh (card 1fc3a9fa).
 */
export function useReconnectCatchUp(args: {
  /** Flush the messages typed while the socket was down. */
  drainQueue: () => void;
  /** Refresh the topic list (titles, unread, new topics). */
  loadTopics: () => Promise<unknown> | unknown;
  /** Re-fetch one session's history, by session key. */
  loadHistory: (sessionKey: string) => Promise<unknown> | unknown;
  /** Panes open in this window, mirrored so the subscription stays stable. */
  openPanelsRef: RefObject<string[]>;
  /** Topic map, mirrored for the same reason. */
  topicsRef: RefObject<Record<string, { sessionKey: string }>>;
  /**
   * Refresh the last-message line of every sidebar row. Optional because the
   * previews are fed live by `message:new`, and that frame is exactly what a
   * dropped socket missed: without this, a chat that got messages while the
   * Mac slept kept yesterday's line until the page reloaded (23/09). Safe to
   * repeat: the store ignores a reading older than the one it holds.
   */
  refreshPreviews?: () => Promise<unknown> | unknown;
}): void {
  const { drainQueue, loadTopics, loadHistory, openPanelsRef, topicsRef, refreshPreviews } = args;
  useEffect(() => subscribeFirstOpen(() => whenIdle(() => { void loadTopics(); })), [loadTopics]);
  useEffect(() => subscribeReconnect(() => {
    drainQueue();
    void loadTopics();
    if (refreshPreviews) void refreshPreviews();
    for (const panelId of withExtraTopics(openPanelsRef.current ?? [], getExtraTopicIds())) {
      const topic = topicsRef.current?.[panelId];
      if (topic) void loadHistory(topic.sessionKey);
    }
  }), [drainQueue, loadTopics, loadHistory, openPanelsRef, topicsRef, refreshPreviews]);
}
