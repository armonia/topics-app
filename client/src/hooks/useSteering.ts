import { useCallback, useEffect, useMemo, useState } from 'react';
import { chatApi } from '../lib/apiChat';
import { releaseHold, waitingTurns, type QueuedTurn } from '../state/chatQueue';
import { settleSteered, settleUntilBack, steerQueued } from '../state/steering';
import { heldCommandOf } from '../components/Chat/runningShellTail';
import type { ChatMessage } from '../types';
import type { SendMessageOptions } from './useChat';
import { CLAIM_CLIENT_ID, type StopSessionOptions } from './chatShared';

const STEER_POLL_MS = 1_500;
const QUEUE_KICK_ATTEMPTS = 6;
const QUEUE_KICK_RETRY_MS = 150;

interface QueueSendArgs {
  sessionKey: string;
  queue: QueuedTurn[];
  /** A turn is in flight. */
  busy: boolean;
  messages: ChatMessage[];
  stopSession: (sessionKey: string, options?: StopSessionOptions) => Promise<boolean>;
  sendMessage: (sessionKey: string, content: string, options?: SendMessageOptions) => Promise<boolean>;
}

/**
 * The two ways a chat's queue leaves before its turn ends: handed to the
 * running turn (when it takes messages), or by stopping it.
 */
export function useQueueSend({ sessionKey, queue, busy, messages, stopSession, sendMessage }: QueueSendArgs) {
  const [answer, setAnswer] = useState<{ sessionKey: string; accepting: boolean }>({ sessionKey, accepting: false });
  const asking = busy && queue.some((i) => !i.steer);
  const following = queue.some((i) => i.steer);
  useEffect(() => {
    if (!asking && !following) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (following) await settleSteered(sessionKey);
      if (asking) {
        const accepting = await chatApi.takesSteer(sessionKey).catch(() => false);
        if (alive) setAnswer({ sessionKey, accepting });
      }
      if (alive) timer = setTimeout(tick, STEER_POLL_MS);
    };
    void tick();
    return () => { alive = false; clearTimeout(timer); };
  }, [sessionKey, asking, following]);

  /**
   * «Stop and send» (the only button when the turn takes no messages): do not
   * wait for the turn to end, make the queue leave NOW.
   *
   *  1. STOP. While the turn is in flight the server answers 409 to a second one
   *     on the same session. A stop on an idle session would paint «stopped by
   *     you» on a chat that is not running: the stranded queue (it survived a
   *     reload) only needs the hold lifted and the kick. Only the turn stops:
   *     the sub-agents it delegated to keep working.
   *  2. WAIT for what the stopped turn had not read: it comes back only once
   *     its command has died, and nothing else would send it afterwards.
   *  3. RELEASE THE HOLD a stop raises (`holdQueue` in `state/chatQueue.ts`):
   *     here a person asks for the opposite.
   *  4. ASK FOR THE DRAIN at the public door with an empty text: `enqueueTurn`
   *     drops it and `decideSend` sends the head of the queue. The stop can
   *     return a moment before the turn is taken down, so it is asked again
   *     while the queue stays as long as it was. NOT awaited: it is the promise
   *     of the whole turn.
   */
  const sendNow = useCallback(async () => {
    if (busy) await stopSession(sessionKey, { sendNow: true });
    await settleUntilBack(sessionKey);
    releaseHold(sessionKey);
    for (let attempt = 0; attempt < QUEUE_KICK_ATTEMPTS; attempt++) {
      const before = waitingTurns(sessionKey).length;
      if (before === 0) return;
      void sendMessage(sessionKey, '').catch(() => {});
      await new Promise((r) => setTimeout(r, QUEUE_KICK_RETRY_MS));
      if (waitingTurns(sessionKey).length < before) return;
    }
  }, [stopSession, sendMessage, sessionKey, busy]);
  const steer = useCallback(() => void steerQueued(sessionKey, CLAIM_CLIENT_ID), [sessionKey]);

  // The command the turn is on still stands in the heavy line: the bubble must not say «after this command» of one that has not started.
  const notStarted = busy && following && !!messages.at(-1)?.toolCalls?.some((tc) => heldCommandOf(tc)?.state === 'queued');
  const turns = useMemo(
    () => (notStarted ? queue.map((i) => (i.steer ? { ...i, steer: { ...i.steer, notStarted: true as const } } : i)) : queue),
    [queue, notStarted],
  );

  const accepting = asking && answer.sessionKey === sessionKey && answer.accepting;
  return { turns, sendNow, steerNow: accepting ? steer : undefined };
}
