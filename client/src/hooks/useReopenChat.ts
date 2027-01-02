import { useCallback, type RefObject } from 'react';
import type { Topic } from '../types';
import { ApiError } from '../lib/apiBase';
import { startReopening } from '../state/reopenings';
import type { EnsureTopic, TopicAskOpts } from './useTopics';

/** Without an end, a server that takes the request and never answers left the chat half open for good. */
const REOPEN_TIMEOUT_MS = 20_000;
/** A proxy answering for a server that is not there: no reason of its own. */
const AWAY = new Set([502, 503, 504]);

/** What the server said, for a refusal of its own; nothing when it did not answer. */
function reasonOf(err: unknown): string | undefined {
  if (!(err instanceof ApiError) || AWAY.has(err.status)) return undefined;
  return typeof err.details === 'string' && err.details ? err.details : err.message;
}

/**
 * Opening a closed chat reopens it on the server, whatever brought the person there.
 * One function for every road (a link, a row, ⇧⌘T, an undo), so that each keeps its
 * tab while the answer travels and says it when it fails (`ReopenStrip`). One this
 * window does not hold is read first: it may be the coordinator, archived by design,
 * or open already, and a chat that is open is never asked to be reopened.
 */
export function useReopenChat({ topicsRef, archiveTopic, ensureTopic }: {
  topicsRef: RefObject<Record<string, Topic>>;
  archiveTopic: (id: string, archived: boolean, opts?: TopicAskOpts) => Promise<boolean>;
  ensureTopic: EnsureTopic;
}): (id: string) => void {
  return useCallback((id: string) => startReopening(id, async () => {
    const held = topicsRef.current[id];
    if (held && (!held.archived || held.isGlobalOrchestrator)) return { found: 'reopened' };
    let failure: unknown;
    const late = new AbortController();
    const timer = setTimeout(() => { late.abort(); }, REOPEN_TIMEOUT_MS);
    const opts = { signal: late.signal, onFail: (err: unknown) => { failure = err; } };
    try {
      if (held ? await archiveTopic(id, false, opts) : await ensureTopic(id, { ...opts, reopen: true })) return { found: 'reopened' };
    } finally { clearTimeout(timer); }
    if (failure instanceof ApiError && failure.status === 404) return { found: 'gone' };
    return { found: 'failed', reason: reasonOf(failure) };
  }), [topicsRef, archiveTopic, ensureTopic]);
}
