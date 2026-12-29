/** Sleep whose timer never keeps the process alive: a pending wait must not block shutdown. */
export const sleep = (ms: number) =>
  new Promise<void>((r) => { const t = setTimeout(r, ms); (t as { unref?: () => void }).unref?.(); });

/**
 * How long a wake the chat route turned away as busy (409) waits before it asks
 * again. The route can hold a chat busy that `isBusy` reads as free, and at the
 * poll's pace that was a request every half second per wake: 10,528 refusals in
 * 98 minutes for four stuck chats (28/12).
 */
export const BUSY_RETRY_MS = 30_000;
