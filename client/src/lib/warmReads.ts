/**
 * Reads started ahead of their caller, adopted once by the caller that asks
 * for the same key shortly after.
 *
 * The case it exists for: the palette's Enter starts the first-page history
 * read of the chat it is about to open (`chatApi.warmHistory`), and the chat
 * pane's own `getHistory`, issued a render later, adopts the request already
 * in flight instead of sending a second one. Short-lived on purpose: a read is
 * only worth adopting across that gap.
 */
const WARM_READ_TTL_MS = 2_000;
/**
 * How old an ANSWER may be and still be adopted. A read held for long (an
 * intent prefetch waits up to its ttl for the click or the Enter) answers early
 * and then ages: a page answered seconds ago misses the rows and the turn that
 * reached the chat since, and adopting it put that old page in place of the
 * live one. Past this, it is dropped and the caller reads again.
 */
const WARM_ANSWER_FRESH_MS = 2_000;
const warm = new Map<string, { at: number; ttl: number; answeredAt: number | null; promise: Promise<unknown> }>();

function usable(held: { at: number; ttl: number; answeredAt: number | null }, now: number): boolean {
  if (now - held.at >= held.ttl) return false;
  return held.answeredAt === null || now - held.answeredAt < WARM_ANSWER_FRESH_MS;
}

/** Start `read` now under `key`, unless a fresh one is already held. */
export function warmRead<T>(key: string, read: () => Promise<T>, ttlMs: number = WARM_READ_TTL_MS): void {
  const held = warm.get(key);
  if (held && usable(held, Date.now())) return;
  const promise = read();
  const entry = { at: Date.now(), ttl: ttlMs, answeredAt: null as number | null, promise: promise as Promise<unknown> };
  // Nobody may ever adopt it: its failure must not surface as unhandled.
  promise.then(() => { entry.answeredAt = Date.now(); }, () => { entry.answeredAt = Date.now(); });
  warm.set(key, entry);
  setTimeout(() => {
    if (warm.get(key)?.promise === promise) warm.delete(key);
  }, ttlMs);
}

/**
 * The answer of the warm read under `key`, consumed (a key is adopted once), or
 * null when there is none, it is stale, or it failed: then the caller reads.
 */
export async function adoptWarmRead<T>(key: string): Promise<T | null> {
  const held = warm.get(key);
  if (!held) return null;
  warm.delete(key);
  if (!usable(held, Date.now())) return null;
  return (await held.promise.catch(() => null)) as T | null;
}
