/**
 * What a view may say about its sources: still reading, read, or not read.
 * «Nothing here» is a claim about the data, so it needs every source `ok`.
 */
export type ReadState = 'reading' | 'ok' | 'failed';

export interface ReadSource {
  state: ReadState;
  /** Asks again, for «Retry». */
  reread(): Promise<unknown> | void;
}

/**
 * Several sources behind one box. One that failed wins over one still on its
 * way: the person can act on it now. Retry asks again only the failed ones.
 */
export function joinSources(sources: readonly ReadSource[]): ReadSource {
  const failed = sources.filter((s) => s.state === 'failed');
  return {
    state: failed.length > 0 ? 'failed' : sources.some((s) => s.state === 'reading') ? 'reading' : 'ok',
    reread: () => Promise.all(failed.map((s) => s.reread())),
  };
}
