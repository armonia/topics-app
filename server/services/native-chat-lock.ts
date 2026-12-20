/**
 * One lock per native-chat checkout, shared by `ensureIsolatedWorkspace` (a turn
 * starting) and `native-chat-sweep.ts` (a checkout going).
 *
 * Why: the sweep judges a checkout for seconds (tree walk, `git status`), and a
 * turn can start meanwhile, find `.git`, reuse the folder and then run its
 * tools in a folder the sweep just removed. Under the lock the two never
 * interleave: a turn arriving during a removal waits and makes the checkout
 * again; a turn that claimed the checkout after the sweep started makes the
 * sweep skip it (the turn may not be "live" yet when the sweep looks).
 */
const tails = new Map<string, Promise<unknown>>();
const claims = new Map<string, number>();

/** Runs `fn` alone for checkout `id`: callers queue in arrival order. */
export async function withNativeChatLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = tails.get(id) ?? Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  tails.set(id, tail);
  try {
    return await run;
  } finally {
    if (tails.get(id) === tail) tails.delete(id);
  }
}

/** A turn is about to use checkout `id` (call under the lock). */
export function claimNativeChat(id: string, at = Date.now()): void {
  claims.set(id, at);
}

/** When a turn last claimed checkout `id`, or -Infinity. */
export function lastNativeChatClaim(id: string): number {
  return claims.get(id) ?? -Infinity;
}

let liveSource: (() => Iterable<string>) | null = null;

/** The server tells which checkout ids have a turn in flight (set once at boot). */
export function setLiveNativeChatSource(fn: (() => Iterable<string>) | null): void {
  liveSource = fn;
}

/** True when a turn is in flight for checkout `id`. */
export function isNativeChatLive(id: string): boolean {
  if (!liveSource) return false;
  for (const k of liveSource()) if (k === id) return true;
  return false;
}
