/**
 * The project icons the hub serves (`/api/hub/project-icon?name=`), one read
 * per path shared by every row and kept for the window's life.
 *
 * Only an answer is kept. A read that failed because the hub was down is asked
 * again when the hub is back: cached as «no icon», it left the rows bare until
 * a reload (HUBBR-04).
 */
import { useCallback, useSyncExternalStore } from 'react';
import { hubFetch, isHubSilent, subscribeHubLive } from './hubLive';

/** The blob's URL, or null when the hub said there is no icon. A missing path is not known yet. */
const icons = new Map<string, string | null>();
const reading = new Set<string>();
const watchers = new Map<string, Set<() => void>>();
let stopHub: (() => void) | null = null;
let wasSilent = false;

async function read(path: string): Promise<void> {
  if (icons.has(path) || reading.has(path)) return;
  reading.add(path);
  try {
    const r = await hubFetch(path);
    // 5xx: the hub, or the bridge to it, did not answer. Nothing was learned.
    if (r.status >= 500) return;
    const image = r.ok && (r.headers.get('content-type') ?? '').startsWith('image/');
    icons.set(path, image ? URL.createObjectURL(await r.blob()) : null);
    watchers.get(path)?.forEach((cb) => cb());
  } catch {
    // The network failed: the next mount, or the hub's return, asks again.
  } finally {
    reading.delete(path);
  }
}

function onHub(): void {
  const silent = isHubSilent();
  if (wasSilent && !silent) for (const path of watchers.keys()) void read(path);
  wasSilent = silent;
}

/** Watch one icon, reading it if nobody has yet. */
export function subscribeHubIcon(path: string, cb: () => void): () => void {
  if (!stopHub) {
    wasSilent = isHubSilent();
    stopHub = subscribeHubLive(onHub);
  }
  const set = watchers.get(path) ?? new Set();
  watchers.set(path, set.add(cb));
  void read(path);
  return () => {
    set.delete(cb);
    if (set.size === 0) watchers.delete(path);
    if (watchers.size === 0) {
      stopHub?.();
      stopHub = null;
    }
  };
}

/** The icon's URL; null while unknown and when there is none: the row draws nothing in both cases. */
export function useHubIcon(path: string | null): string | null {
  const subscribe = useCallback((cb: () => void) => (path ? subscribeHubIcon(path, cb) : () => {}), [path]);
  const snapshot = () => (path ? icons.get(path) ?? null : null);
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
