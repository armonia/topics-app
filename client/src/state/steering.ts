/**
 * «Send now» without stopping anything: the queue is handed to the running turn
 * (`steer: true`), which reads it when its current step ends. The message stays
 * on screen until the server says what became of it.
 */
import { chatApi } from '../lib/apiChat';
import { ApiError } from '../lib/apiBase';
import { claimBatch, getQueue, holdQueue, markSteered, mergeBatch, releaseClaim, releaseHold, removeTurn, requeueFront, releaseSteered } from './chatQueue';

export type SteerApi = Pick<typeof chatApi, 'steer' | 'steerStatus'>;

/** Hands everything still waiting to the running turn. What the server refuses goes back where it was. */
export async function steerQueued(sessionKey: string, clientId: string, api: SteerApi = chatApi): Promise<void> {
  releaseHold(sessionKey);
  for (;;) {
    const batch = claimBatch(sessionKey, clientId);
    const head = batch[0];
    if (!head) return;
    const sent = mergeBatch(batch);
    try {
      const { fastMode, provider, model } = sent.options ?? {};
      const { steerId } = await api.steer({
        sessionKey,
        messages: [{ role: 'user', content: sent.content }],
        clientMessageId: head.id,
        origin: 'composer',
        ...(fastMode ? { fastMode } : {}),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
      });
      if (steerId) markSteered(sessionKey, batch, sent, steerId);
    } catch (err) {
      const refused = err instanceof ApiError;
      if (refused && (err as { code?: unknown }).code === 'duplicate_message') continue; // already stored: nothing left to send
      // A refusal the server wrote stored nothing; anything else may have reached it.
      requeueFront(sessionKey, batch, undefined, refused ? undefined : sent);
      return;
    } finally {
      releaseClaim(sessionKey, clientId);
    }
  }
}

/** Asks what became of the handed messages and updates the queue. Returns how many are still unread. */
export async function settleSteered(sessionKey: string, api: SteerApi = chatApi): Promise<number> {
  let pending = 0;
  for (const item of getQueue(sessionKey)) {
    if (!item.steer) continue;
    let status: { state: string; messageId?: string };
    try {
      status = await api.steerStatus(sessionKey, item.steer.id);
    } catch (err) {
      // 404: a server that restarted knows nothing of it. Other failures are asked again.
      if (!(err instanceof ApiError && err.status === 404)) { pending++; continue; }
      status = { state: 'unknown' };
    }
    if (status.state === 'taken' || (status.state === 'returned' && status.messageId)) removeTurn(sessionKey, item.id);
    else if (status.state === 'pending' || status.state === 'returned') pending++;
    else {
      releaseSteered(sessionKey, item.id);
      // Not surely unread: the person decides, nothing leaves on its own.
      if (status.state !== 'held') holdQueue(sessionKey);
    }
  }
  return pending;
}
