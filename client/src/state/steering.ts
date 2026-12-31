/**
 * «Send now» without stopping anything: the queue is handed to the running turn
 * (`steer: true`), which reads it when its current step ends. The message stays
 * on screen until the server says what became of it.
 */
import { chatApi } from '../lib/apiChat';
import { ApiError } from '../lib/apiBase';
import { settleHandedOver, steerHandedOver, type HandoverApi } from './handedOver';
import { claimBatch, getQueue, holdQueue, isCommand, markSteered, mergeBatch, releaseClaim, releaseHold, removeTurn, requeueFront, releaseSteered } from './chatQueue';

export type SteerApi = Pick<typeof chatApi, 'steer' | 'steerStatus'> & Partial<HandoverApi>;

const RETURN_POLL_MS = 250;
/** A safety net only: a stopped turn always says what became of its messages. */
const RETURN_WAIT_MS = 120_000;

/**
 * After a stop: waits until the turn has said what became of every handed
 * message, however long its command takes to die, so the queue that leaves next
 * holds what was given back.
 */
export async function settleUntilBack(sessionKey: string, api: SteerApi = chatApi, pollMs = RETURN_POLL_MS): Promise<void> {
  for (let waited = 0; await settleSteered(sessionKey, api) > 0 && waited < RETURN_WAIT_MS; waited += pollMs) {
    await new Promise((done) => setTimeout(done, pollMs));
  }
}

/** Hands everything still waiting to the running turn. What the server refuses goes back where it was. */
export async function steerQueued(sessionKey: string, clientId: string, api: SteerApi = chatApi): Promise<void> {
  releaseHold(sessionKey);
  // What the server's line holds was written first: it joins this turn first.
  for (const item of getQueue(sessionKey)) {
    if (item.steer?.handedOver && !(await steerHandedOver(sessionKey, item, api))) return;
  }
  for (;;) {
    const batch = claimBatch(sessionKey, clientId);
    const head = batch[0];
    if (!head) return;
    // A slash command is for the chat, not words for the model: it waits for the turn's end.
    if (isCommand(head.content)) {
      requeueFront(sessionKey, batch);
      releaseClaim(sessionKey, clientId);
      return;
    }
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
    if (item.steer.handedOver) {
      pending += await settleHandedOver(sessionKey, item, { handOver: api.handOver ?? chatApi.handOver, steerStatus: api.steerStatus });
      continue;
    }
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
