/**
 * Routes the three `ui-state:*` WS frames to a per-key apply, for the adapters
 * that keep their own keys in sync (project tab records, tombstones). One
 * walker so the frame shapes are read in one place.
 */
export type ApplyUiStateValue = (key: string, value: unknown, serverSeq: number, sourceClientId: unknown) => void;

export function routeUiStateFrame(frame: unknown, accepts: (key: string) => boolean, apply: ApplyUiStateValue): void {
  const f = frame as Record<string, unknown>;
  if (f.type === 'ui-state:updated') {
    if (typeof f.key === 'string' && accepts(f.key) && typeof f.server_seq === 'number') {
      apply(f.key, f.value, f.server_seq, f.sourceClientId);
    }
    return;
  }
  if (f.type === 'ui-state:init') {
    const data = f.data as Record<string, unknown> | undefined;
    const meta = f.meta as Record<string, { server_seq?: number }> | undefined;
    if (!data || !meta) return;
    for (const key of Object.keys(data)) {
      const seq = meta[key]?.server_seq;
      if (accepts(key) && typeof seq === 'number') apply(key, data[key], seq, undefined);
    }
    return;
  }
  if (f.type === 'ui-state:patch') {
    const entries = f.entries as Record<string, { data?: unknown; server_seq?: number }> | undefined;
    if (!entries) return;
    for (const key of Object.keys(entries)) {
      const e = entries[key];
      if (accepts(key) && e && typeof e.server_seq === 'number') apply(key, e.data, e.server_seq, f.sourceClientId);
    }
  }
}
