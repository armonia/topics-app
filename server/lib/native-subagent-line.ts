/**
 * A NATIVE CHILD'S TASK, SENT WHEN ITS PLACE COMES (`services/turn-ceiling.ts`):
 * over the machine ceiling it waits in line, and a chat somebody wrote in
 * meanwhile is waited out instead of failing the task.
 */
import { BUSY_RETRY_MS, sleep } from "./unref-sleep";
import { waitPlace } from "./turn-ceiling-door";
import { sharedTurnCeiling } from "../services/turn-ceiling";

export async function sendInLine(o: {
  sessionKey: string;
  parentSessionKey: string;
  send: () => Response | null | Promise<Response | null>;
  /** The task has to wait: called before the wait starts. */
  onQueued: () => void;
  /** A Stop reached the child while it waited. */
  stopped: () => boolean;
  /** The task left for a paired node while it waited: resolves once that is settled. */
  movedAway?: () => Promise<boolean>;
  isBusy: (sessionKey: string) => boolean;
  pollMs?: number;
  /** After the chat route answered it is busy (ms, default `BUSY_RETRY_MS`). */
  busyRetryMs?: number;
  /** Sent again after a restart: a turn already open on the chat is waited out, queued or not. */
  retryBusy?: boolean;
}): Promise<Response | null> {
  let waited = false;
  for (;;) {
    if (await waitPlace(o.sessionKey, () => {
      waited = true;
      o.onQueued();
      // The parent has paid this line: the turn that brings it the result does not queue again.
      sharedTurnCeiling()?.credit(o.parentSessionKey);
    })) {
      if (await o.movedAway?.()) throw new Error("moved to a paired node while waiting for a place");
      if (o.stopped()) throw new Error("stopped while waiting for a place on the machine");
    }
    const resp = await o.send();
    if (resp?.status !== 409 || !(waited || o.retryBusy)) return resp;
    const code = ((await resp.clone().json().catch(() => null)) as { code?: unknown } | null)?.code;
    if (code !== "stream_in_flight") return resp;
    // Read as busy too: its end is seen at the poll's pace. Read as free, the route knows better: ask rarely.
    if (!o.isBusy(o.sessionKey)) await sleep(o.busyRetryMs ?? BUSY_RETRY_MS);
    while (o.isBusy(o.sessionKey)) await sleep(o.pollMs ?? 1_000);
    if (o.stopped()) throw new Error("stopped while waiting for the chat to be free");
  }
}
