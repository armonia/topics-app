/**
 * THE QUEUE A PHONE LEFT WITH THE SERVER (CHAT-QUEUE-12).
 *
 * The turn's queue lives on the device, and iOS suspends a hidden app: what was
 * written then left only when the phone was opened again. As the app is hidden
 * the queue goes to the server's line (`hooks/queueHandover.ts`), and the copy
 * stays here, marked, until the server says the chat has it. Every send uses
 * the copy's own id as its key, so sending twice stores once.
 */
import type { chatApi } from '../lib/apiChat';
import { ApiError } from '../lib/apiBase';
import { getQueue, holdQueue, liftedStop, nameHandedOver, releaseSteered, removeTurn, stopHolds, type QueuedTurn } from './chatQueue';
import { lastStopOf } from './serverTurn';

export type HandoverApi = Pick<typeof chatApi, 'handOver' | 'steerStatus'>;

/** Posts not answered yet: asked about, they are pending, not to be sent again. */
const inFlight = new Set<string>();

/**
 * Posts one marked item. The request has left when this returns its promise, not
 * later: the app may be suspended right after.
 */
export async function postHandedOver(sessionKey: string, item: QueuedTurn, api: Pick<HandoverApi, 'handOver'>): Promise<void> {
  if (inFlight.has(item.id)) return;
  inFlight.add(item.id);
  const { fastMode, provider, model, retry } = item.options ?? {};
  try {
    const { steerId, started } = await api.handOver({
      sessionKey,
      messages: [{ role: 'user', content: item.content }],
      clientMessageId: item.id,
      origin: 'composer',
      ...(fastMode ? { fastMode } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(retry ? { retry } : {}),
    });
    if (steerId) nameHandedOver(sessionKey, item.id, steerId);
    else if (started) removeTurn(sessionKey, item.id);
    // Held where it cannot be followed: the queue sends it again, under the same key.
    else releaseSteered(sessionKey, item.id);
  } catch (err) {
    if (err instanceof ApiError && (err as { code?: unknown }).code === 'duplicate_message') removeTurn(sessionKey, item.id);
    // Refused or never arrived: it is an ordinary waiting message again.
    else releaseSteered(sessionKey, item.id);
  } finally {
    inFlight.delete(item.id);
  }
}

/** A Stop gives it back to the person: held, like the rest of the queue. */
function giveBack(sessionKey: string, id: string): void {
  releaseSteered(sessionKey, id);
  holdQueue(sessionKey, lastStopOf(sessionKey));
}

/** Asks what became of one handed-over item. Returns 1 while the server still has it in line. */
export async function settleHandedOver(sessionKey: string, item: QueuedTurn, api: HandoverApi): Promise<number> {
  if (inFlight.has(item.id)) return 1;
  const stopped = () => stopHolds(lastStopOf(sessionKey), liftedStop(sessionKey), item);
  let status: { state: string; messageId?: string } = { state: 'unknown' };
  if (item.steer?.id) {
    try {
      status = await api.steerStatus(sessionKey, item.steer.id);
    } catch (err) {
      // 404: a server that restarted. Other failures are asked again.
      if (!(err instanceof ApiError && err.status === 404)) return 1;
    }
  }
  if (status.state === 'taken' || (status.state === 'returned' && status.messageId)) removeTurn(sessionKey, item.id);
  else if (status.state === 'pending' || status.state === 'returned') return 1;
  else if (status.state === 'held') giveBack(sessionKey, item.id);
  // The server gave up on it: the person decides.
  else if (status.state === 'failed') { releaseSteered(sessionKey, item.id); holdQueue(sessionKey); }
  else if (stopped()) giveBack(sessionKey, item.id);
  // No answer, or a server that forgot: said again, the key stores it once.
  else {
    await postHandedOver(sessionKey, item, api);
    return getQueue(sessionKey).some((i) => i.id === item.id && i.steer) ? 1 : 0;
  }
  return 0;
}
