/**
 * When a phone's queue goes to the server, and when it is looked at again
 * (CHAT-QUEUE-12). What happens to each message is in `state/handedOver.ts`.
 */
import { chatApi } from '../lib/apiChat';
import { claimBatch, getQueue, isCommand, isHeld, liftedStop, markSteered, mergeBatch, releaseClaim, stopHolds, storedQueueSessions, waitingTurns } from '../state/chatQueue';
import { isUnconfirmed, postHandedOver, settleHandedOverItems, type HandoverApi } from '../state/handedOver';
import { findPendingAsk } from '../state/pendingAsk';
import { lastStopOf, serverTurnOf } from '../state/serverTurn';
import { CLAIM_CLIENT_ID, messagesRef } from './chatShared';

const SETTLE_MS = 3_000;

/**
 * Moves every queue that may leave by itself to the server's line. Held by a
 * Stop or behind a question for the person, it stays: the server would send it.
 * A slash command and what follows it stay too, the line takes words only.
 * So does what was written after a message the server has not confirmed.
 * Synchronous up to each request: the app may be suspended right after.
 */
export function handOverQueues(api: Pick<HandoverApi, 'handOver'> = chatApi, clientId: string = CLAIM_CLIENT_ID): Promise<void> {
  const posts: Promise<void>[] = [];
  for (const sessionKey of storedQueueSessions()) {
    if (isHeld(sessionKey) || serverTurnOf(sessionKey)?.awaitsHuman || findPendingAsk(messagesRef.current[sessionKey])) continue;
    if (getQueue(sessionKey).some(isUnconfirmed)) continue;
    for (;;) {
      const head = waitingTurns(sessionKey)[0];
      if (!head || isCommand(head.content) || stopHolds(lastStopOf(sessionKey), liftedStop(sessionKey), head)) break;
      const batch = claimBatch(sessionKey, clientId);
      if (batch.length === 0) break;
      // Written back before the request: a killed app must still hold its copy.
      const item = markSteered(sessionKey, batch, mergeBatch(batch), '', true);
      releaseClaim(sessionKey, clientId);
      if (item) posts.push(postHandedOver(sessionKey, item, api));
    }
  }
  return Promise.all(posts).then(() => {});
}

/** One look at everything handed over. Returns how many the server still has. */
export async function settleHandedOverQueues(api: HandoverApi = chatApi, drain: (sessionKey: string) => void = () => {}): Promise<number> {
  let pending = 0;
  for (const sessionKey of storedQueueSessions()) {
    const handed = getQueue(sessionKey).filter((i) => i.steer?.handedOver);
    if (handed.length === 0) continue;
    const here = await settleHandedOverItems(sessionKey, api);
    pending += here;
    // What came back to the queue has no turn end to wait for.
    if (here < handed.length) drain(sessionKey);
  }
  return pending;
}

/** A finger's device: the one whose system suspends a hidden app. */
const isTouch = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches;

export function installQueueHandover(drain: (sessionKey: string) => void): () => void {
  if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const follow = async (): Promise<void> => {
    clearTimeout(timer);
    const pending = await settleHandedOverQueues(chatApi, drain);
    clearTimeout(timer);
    if (pending > 0 && !stopped && document.visibilityState !== 'hidden') timer = setTimeout(() => void follow(), SETTLE_MS);
  };
  const onVisibility = () => {
    if (document.visibilityState !== 'hidden') void follow();
    else if (isTouch()) void handOverQueues();
  };
  document.addEventListener('visibilitychange', onVisibility);
  // A reload or a relaunch finds its copies on disk.
  if (document.visibilityState !== 'hidden') void follow();
  return () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
