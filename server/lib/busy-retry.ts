import { sleep } from "./unref-sleep";

/**
 * A notice refused by a busy chat (409 `stream_in_flight`) is asked again at
 * most this often. The wake's own probe can read "free" while the route says
 * "busy", and at its poll of half a second that was 10,528 refusals in 98
 * minutes (28/12).
 */
export const BUSY_RETRY_MS = 30_000;

/**
 * The wait after that refusal, for a sender somebody is waiting on. A chat seen
 * busy and then free is asked at once: its turn ended. One the probe never saw
 * busy waits the whole `retryMs`.
 */
export async function waitBusyRefusal(isBusy: () => boolean, pollMs: number, retryMs = BUSY_RETRY_MS): Promise<void> {
  const until = Date.now() + retryMs;
  let seenBusy = false;
  for (;;) {
    if (isBusy()) seenBusy = true;
    else if (seenBusy || Date.now() >= until) return;
    await sleep(pollMs);
  }
}
