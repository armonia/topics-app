/**
 * A list of waits held by the server, with their withdrawal: the hook behind the waits for a mail and the local
 * waits. ONE read per path, shared by every screen that shows it: it reads again when the server says one changed,
 * when the socket comes back, and every half minute while the window is visible, because an expiry or a failed read
 * may send no frame of its own.
 */
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react';
import { apiFetch } from '../lib/shell/net';
import { subscribeFrames, subscribeLifecycle } from '../lib/wsFrameBus';
import { startVisibleInterval } from './documentVisibility';

const POLL_MS = 30_000;
const SETTLE_MS = 250;
const NONE: readonly never[] = [];

/** Whether a frame can have changed the list on hand. */
export type WaitsFrameFilter = (frame: unknown, waits: readonly unknown[]) => boolean;

interface Feed {
  waits: readonly unknown[];
  subs: Set<() => void>;
  read(): Promise<void>;
  stop(): void;
}

const feeds = new Map<string, Feed>();

function startFeed(path: string, types: string[], concerns?: WaitsFrameFilter): Feed {
  let seq = 0;
  let settle: ReturnType<typeof setTimeout> | null = null;
  const feed: Feed = { waits: NONE, subs: new Set(), read, stop: () => {} };

  async function read(): Promise<void> {
    const mine = ++seq;
    try {
      const res = await apiFetch(path);
      if (!res.ok) return;
      const body = (await res.json()) as { waits?: unknown[] };
      if (mine !== seq) return;
      feed.waits = Array.isArray(body.waits) ? body.waits : NONE;
      for (const notify of [...feed.subs]) notify();
    } catch { /* offline: the next round reads again */ }
  }
  const soon = () => {
    if (settle !== null) return;
    settle = setTimeout(() => { settle = null; void read(); }, SETTLE_MS);
  };

  // Deferred, so the screens mounted by the same commit share this first read.
  soon();
  const offFrames = subscribeFrames((f) => { if (!concerns || concerns(f, feed.waits)) soon(); }, { types });
  const offSocket = subscribeLifecycle((e) => { if (e === 'open') soon(); });
  const stopPoll = startVisibleInterval(() => { void read(); }, POLL_MS);
  feed.stop = () => {
    seq++;
    offFrames(); offSocket(); stopPoll();
    if (settle !== null) clearTimeout(settle);
  };
  return feed;
}

/** Joins the shared feed of `path`; the returned function leaves it, and the last one out stops it. */
export function watchWaits(path: string, types: string[], notify: () => void, concerns?: WaitsFrameFilter): () => void {
  let feed = feeds.get(path);
  if (!feed) {
    feed = startFeed(path, types, concerns);
    feeds.set(path, feed);
  }
  const joined = feed;
  joined.subs.add(notify);
  return () => {
    joined.subs.delete(notify);
    if (joined.subs.size > 0 || feeds.get(path) !== joined) return;
    joined.stop();
    feeds.delete(path);
  };
}

export function useServerWaits<T>(path: string, cancelPath: (id: string) => string, frames: string[], concerns?: WaitsFrameFilter) {
  const [cancelling, setCancelling] = useState<string | null>(null);
  // The path the failed cancel belongs to: a new path shows no error, with no effect to reset it.
  const [failedPath, setFailedPath] = useState<string | null>(null);
  const types = frames.join(' ');
  const subscribe = useMemo(() => (notify: () => void) => watchWaits(path, types.split(' '), notify, concerns), [path, types, concerns]);
  const snapshot = useCallback(() => (feeds.get(path)?.waits ?? NONE) as T[], [path]);
  const waits = useSyncExternalStore(subscribe, snapshot, snapshot);

  const cancel = useCallback(async (id: string) => {
    setCancelling(id);
    setFailedPath(null);
    try {
      const res = await apiFetch(cancelPath(id), { method: 'DELETE' });
      if (!res.ok) setFailedPath(path);
    } catch { setFailedPath(path); }
    setCancelling(null);
    await feeds.get(path)?.read();
  }, [path, cancelPath]);

  return { waits, cancel, cancelling, failed: failedPath === path };
}
