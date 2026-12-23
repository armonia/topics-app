/**
 * `Promise.all(items.map(fn))` with at most `limit` calls in flight, results in
 * input order. Used where each call spawns a process: starting hundreds at once
 * holds the server loop for the fork cost of all of them (card 85900bf0).
 */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return out;
}
