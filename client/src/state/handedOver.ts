/**
 * THE QUEUE A PHONE LEFT WITH THE SERVER (CHAT-QUEUE-12).
 *
 * The turn's queue lives on the device, and iOS suspends a hidden app: what was
 * written then left only when the phone was opened again. As the app is hidden
 * the queue goes to the server's line (`hooks/queueHandover.ts`), and the copy
 * stays here, marked, until the server says the chat has it. Every send uses
 * the copy's own id as its key, so sending twice stores once. A request with no
 * answer may have arrived: the copy stays marked until the server, asked by
 * that key, says what became of it.
 */
import type { chatApi } from '../lib/apiChat';
import { ApiError } from '../lib/apiBase';
import { getQueue, holdQueue, isHeld, liftedStop, nameHandedOver, releaseSteered, removeTurn, stopHolds, type QueuedTurn } from './chatQueue';
import { lastStopOf, serverTurnOf } from './serverTurn';

export type HandoverApi = Pick<typeof chatApi, 'handOver' | 'steerStatus'>;

/** Posts not answered yet: asked about, they are pending, not to be sent again. */
const inFlight = new Set<string>();

/** Posted or moved, and the server has not said it has it: nothing written after it may leave. */
export const isUnconfirmed = (item: QueuedTurn): boolean => !!item.steer?.handedOver && !item.steer.id;

const CONFIRM_RETRY_MS = 3_000;
/** Chats whose unconfirmed messages are being asked about. */
const confirming = new Set<string>();

const isDuplicate = (err: unknown): boolean => err instanceof ApiError && (err as { code?: unknown }).code === 'duplicate_message';

/** The server said no, and stored nothing. A timeout or a gateway's 5xx says nothing of the message. */
const refused = (err: unknown): boolean =>
  err instanceof ApiError && err.status !== 408 && (err.status < 500 || (err.status === 503 && typeof err.code === 'string'));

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
    if (isDuplicate(err)) removeTurn(sessionKey, item.id);
    // Refused: an ordinary waiting message again. Otherwise it may be on the server: asked about.
    else if (refused(err)) releaseSteered(sessionKey, item.id);
  } finally {
    inFlight.delete(item.id);
  }
}

/**
 * «Send now» on a message left with the server: it joins the running turn under
 * its own key, ahead of what was written after it. False: it has not, and what
 * follows must not overtake it.
 */
export async function steerHandedOver(sessionKey: string, item: QueuedTurn, api: Pick<typeof chatApi, 'steer'>): Promise<boolean> {
  if (inFlight.has(item.id)) return false;
  inFlight.add(item.id);
  const { fastMode, provider, model } = item.options ?? {};
  // The server renames it: until it answers, only the key finds it.
  nameHandedOver(sessionKey, item.id, '');
  try {
    const { steerId, queued } = await api.steer({
      sessionKey,
      messages: [{ role: 'user', content: item.content }],
      clientMessageId: item.id,
      origin: 'composer',
      ...(fastMode ? { fastMode } : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
    });
    if (!steerId) return false;
    // `queued`: the turn takes no messages any more, and it is still in the line.
    nameHandedOver(sessionKey, item.id, steerId, !queued);
    return true;
  } catch (err) {
    if (!isDuplicate(err)) return false;
    removeTurn(sessionKey, item.id);
    return true;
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
  try {
    // No id: the answer to its request never came. The server knows it by its key.
    status = await api.steerStatus(sessionKey, item.steer?.id || item.id);
  } catch (err) {
    // 404: a server that restarted. Other failures are asked again.
    if (!(err instanceof ApiError && err.status === 404)) return 1;
  }
  if (status.state === 'taken' || (status.state === 'returned' && status.messageId)) removeTurn(sessionKey, item.id);
  else if (status.state === 'pending' || status.state === 'returned') {
    // The server has it: what was written after it may follow.
    if (!item.steer?.id) nameHandedOver(sessionKey, item.id, item.id);
    return 1;
  }
  else if (status.state === 'held') giveBack(sessionKey, item.id);
  // The server gave up on it: the person decides.
  else if (status.state === 'failed') { releaseSteered(sessionKey, item.id); holdQueue(sessionKey); }
  else if (isHeld(sessionKey) || stopped()) giveBack(sessionKey, item.id);
  // Nothing heard of the chat's turns yet, and a Stop may be in it: wait.
  else if (!serverTurnOf(sessionKey)) return 1;
  // No answer, or a server that forgot: said again, the key stores it once.
  else {
    await postHandedOver(sessionKey, item, api);
    return getQueue(sessionKey).some((i) => i.id === item.id && i.steer) ? 1 : 0;
  }
  return 0;
}

/**
 * One look at every handed-over message of a chat, oldest first. Past one still
 * unconfirmed, no other unconfirmed one is asked about: said again, it would
 * reach the server first. Returns how many the server may still have.
 */
export async function settleHandedOverItems(sessionKey: string, api: HandoverApi): Promise<number> {
  let pending = 0;
  let blocked = false;
  for (const item of getQueue(sessionKey)) {
    if (!item.steer?.handedOver) continue;
    if (blocked && isUnconfirmed(item)) { pending++; continue; }
    pending += await settleHandedOver(sessionKey, item, api);
    blocked ||= getQueue(sessionKey).some((i) => i.id === item.id && isUnconfirmed(i));
  }
  return pending;
}

/**
 * True while the chat has an unconfirmed message: the caller sends nothing now.
 * It is asked about until none is left, then `then` runs.
 */
export function awaitsConfirmation(sessionKey: string, api: HandoverApi, then: () => void, retryMs: number = CONFIRM_RETRY_MS): boolean {
  if (!getQueue(sessionKey).some(isUnconfirmed)) return false;
  if (confirming.has(sessionKey)) return true;
  confirming.add(sessionKey);
  void (async () => {
    try {
      for (;;) {
        await settleHandedOverItems(sessionKey, api);
        if (!getQueue(sessionKey).some(isUnconfirmed)) break;
        await new Promise((r) => setTimeout(r, retryMs));
      }
    } finally {
      confirming.delete(sessionKey);
    }
    then();
  })();
  return true;
}
