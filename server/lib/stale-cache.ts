/**
 * Stale-while-revalidate cache, keyed, single-flight.
 *
 * A read never waits on a refresh once a value exists: it gets the last value
 * at once (marked `stale` with its age when older than `ttlMs`) and, if
 * needed, starts ONE background refresh for that key. N concurrent readers on
 * an expired key cause one load, not N.
 *
 * Every load is raced against `timeoutMs`: a hung source (a machine that is
 * off, a slow disk) frees its slot and keeps its previous value, so it cannot
 * pin the cache or slow other keys.
 *
 * Cold start (no value yet): the reader waits at most `firstWaitMs`, then gets
 * `fallback(key)` if given (the load keeps going and fills the cache), or keeps
 * waiting for the load when there is nothing sensible to answer without it.
 */

export interface StaleRead<V> {
  value: V;
  /** True when the value is older than the TTL (a refresh is under way) or is the cold-start fallback. */
  stale: boolean;
  /** Milliseconds since the value was loaded; null for a cold-start fallback. */
  ageMs: number | null;
}

export interface StaleOptions<K, V> {
  load: (key: K) => Promise<V> | V;
  ttlMs: number;
  /** Upper bound for one load; past it the load is abandoned and the old value kept. */
  timeoutMs: number;
  /** How long a reader waits on a cold key before taking the fallback. */
  firstWaitMs: number;
  fallback?: (key: K) => V;
  now?: () => number;
}

export interface StaleCache<K, V> {
  get(key: K): Promise<StaleRead<V>>;
  /** Drops a key (e.g. a machine was unpaired). */
  delete(key: K): void;
}

const TIMEOUT = Symbol("timeout");

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<typeof TIMEOUT>((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), ms); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export function createStaleCache<K, V>(opts: StaleOptions<K, V>): StaleCache<K, V> {
  const now = opts.now ?? Date.now;
  const entries = new Map<K, { at: number; value: V }>();
  const inFlight = new Map<K, Promise<void>>();

  function refresh(key: K, deferred: boolean): Promise<void> {
    const running = inFlight.get(key);
    if (running) return running;
    const run = (async () => {
      // When a value exists, defer the load by one tick: a blocking load then runs after the reply is sent.
      if (deferred) await new Promise((r) => setTimeout(r, 0));
      try {
        const v = await withTimeout(Promise.resolve().then(() => opts.load(key)), opts.timeoutMs);
        if (v !== TIMEOUT) entries.set(key, { at: now(), value: v });
      } catch {
        // A failed load keeps the previous value; its age tells the reader how old it is.
      } finally {
        inFlight.delete(key);
      }
    })();
    inFlight.set(key, run);
    return run;
  }

  async function get(key: K): Promise<StaleRead<V>> {
    const hit = entries.get(key);
    if (hit) {
      const ageMs = Math.max(0, now() - hit.at);
      const stale = ageMs >= opts.ttlMs;
      if (stale) void refresh(key, true);
      return { value: hit.value, stale, ageMs };
    }
    const run = refresh(key, false);
    if (opts.fallback) await withTimeout(run, opts.firstWaitMs);
    else await run;
    const fresh = entries.get(key);
    if (fresh) return { value: fresh.value, stale: false, ageMs: Math.max(0, now() - fresh.at) };
    if (opts.fallback) return { value: opts.fallback(key), stale: true, ageMs: null };
    // No fallback and the load failed or timed out: one more attempt is the caller's next request.
    throw new Error("stale-cache: no value");
  }

  return { get, delete: (key) => { entries.delete(key); } };
}
