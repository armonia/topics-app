/**
 * A notice refused by a busy chat (409 `stream_in_flight`) is asked again at
 * most this often. The wake's own probe can read "free" while the route says
 * "busy", and at its poll of half a second that was 10,528 refusals in 98
 * minutes (28/12).
 */
export const BUSY_RETRY_MS = 30_000;
