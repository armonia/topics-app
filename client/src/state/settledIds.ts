const NONE: ReadonlySet<string> = new Set();

/**
 * The ids a transcript names, without reading the whole of it on every chunk.
 *
 * A chunk replaces the LAST message and leaves every other one the same object,
 * so the ids of the rows above are kept and only the last row is read again.
 * What is left per chunk is a pointer comparison. Any other change (a row added,
 * patched further up, a history merge) reads everything once.
 *
 * One collector per reader: it remembers the last array it was given, so another
 * transcript is simply read whole.
 * While the last row names nothing new, the returned set is the same object.
 */
export function createIdCollector<M>(idsOf: (message: M) => readonly string[]): (messages: readonly M[]) => ReadonlySet<string> {
  let seen: readonly M[] = [];
  let settledIds = NONE;
  return (messages) => {
    if (messages.length === 0) return NONE;
    const last = messages.length - 1;
    let same = seen.length === messages.length;
    for (let i = 0; same && i < last; i++) same = seen[i] === messages[i];
    if (!same) {
      const ids = new Set<string>();
      for (let i = 0; i < last; i++) for (const id of idsOf(messages[i]!)) ids.add(id);
      settledIds = ids;
    }
    seen = messages;
    const fresh = idsOf(messages[last]!).filter((id) => !settledIds.has(id));
    return fresh.length ? new Set([...settledIds, ...fresh]) : settledIds;
  };
}
