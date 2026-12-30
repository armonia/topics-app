import { useCallback, useEffect, useState } from 'react';
import { chatApi } from '../lib/apiChat';
import type { QueuedTurn } from '../state/chatQueue';
import { settleSteered, steerQueued } from '../state/steering';
import { CLAIM_CLIENT_ID } from './chatShared';

const STEER_POLL_MS = 1_500;

/**
 * For one chat: whether its running turn takes messages (asked only while
 * something is queued) and the follow-up of those already handed to it.
 */
export function useSteering(sessionKey: string, queue: QueuedTurn[], busy: boolean) {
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
  const steerNow = useCallback(() => void steerQueued(sessionKey, CLAIM_CLIENT_ID), [sessionKey]);
  return { accepting: asking && answer.sessionKey === sessionKey && answer.accepting, steerNow };
}
