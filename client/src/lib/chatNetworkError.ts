/**
 * A chat operation that failed on the transport, and how to say and redo it.
 *
 * The browser's own text for it ("Load failed", "Failed to fetch",
 * "NetworkError…", one per engine) is English and says nothing about what was
 * lost, so it is never shown: the error slot carries a marker naming the
 * operation instead, which `ChatErrorLine` turns into a sentence with a Retry.
 */

/** What did not go through. */
export type ChatOperation = 'reply' | 'history' | 'edit' | 'regenerate' | 'delete' | 'switch' | 'answer';

const MARK = 'network:';

/** The three engines' text for a failed request, and for a stream cut half way. */
const TRANSPORT_TEXT = /load failed|failed to fetch|networkerror|network error|error in input stream|network connection was lost/i;

export function isNetworkFailureText(text: string): boolean {
  return TRANSPORT_TEXT.test(text);
}

const retries = new Map<string, () => void>();

/** The value for the session's error slot: a marker for a transport failure, the error's own text otherwise. */
export function chatFailure(sessionKey: string, err: unknown, operation: ChatOperation, fallback: string, retry?: () => void): string {
  const text = err instanceof Error ? err.message : '';
  if (!isNetworkFailureText(text)) return text || fallback;
  if (retry) retries.set(sessionKey, retry);
  else retries.delete(sessionKey);
  return `${MARK}${operation}`;
}

export function networkFailureOf(value: string | null | undefined): ChatOperation | null {
  return value?.startsWith(MARK) ? (value.slice(MARK.length) as ChatOperation) : null;
}

export function retryChatFailure(sessionKey: string): void {
  retries.get(sessionKey)?.();
}

/**
 * What the person wrote and the server never got. An edit has already left the
 * composer, so its line is the only trace of it.
 */
const UNSENT: ReadonlySet<ChatOperation> = new Set<ChatOperation>(['edit', 'answer']);

/**
 * The error slots once the server is back: transport failures go by themselves,
 * anything the server actually said stays, and so does the line of something
 * unsent. A conversation that never loaded is read again, or the pane would be
 * left empty and silent.
 */
export function withoutNetworkFailures(errors: Record<string, string | null>): Record<string, string | null> {
  const gone = Object.keys(errors).filter((key) => {
    const operation = networkFailureOf(errors[key]);
    return operation !== null && !UNSENT.has(operation);
  });
  if (gone.length === 0) return errors;
  const next = { ...errors };
  for (const key of gone) {
    if (networkFailureOf(errors[key]) === 'history') retries.get(key)?.();
    next[key] = null;
  }
  return next;
}
