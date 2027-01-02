import { useEffect, useRef, useSyncExternalStore } from 'react';
import { scriptsApi } from '../lib/api';
import type { ScriptProcessInfo } from '../lib/api';
import type { WSMessage } from '../types';
import { subscribeFrames, subscribeLifecycle } from '../lib/wsFrameBus';
import { DEFAULT_VISIBLE_INTERVAL_ENV, startVisibleInterval, type VisibleIntervalEnv } from '../state/documentVisibility';

const POLL_VISIBLE = 3000;
const POLL_BACKGROUND = 15000;
/**
 * With the WS channel held and no ports drawn, `scripts:updated` brings every change: this round only repairs a
 * missed frame. Ports are not on the frame, so a consumer that draws them keeps the 15 s poll.
 */
const POLL_SAFETY = 5 * 60_000;

// ── Shared singleton store ──────────────────────────────────────────────────
// All consumers share the same poll interval and data, preventing duplicate fetches.

let scripts: ScriptProcessInfo[] = [];
const listeners = new Set<() => void>();
/** Stops the poll; null when none runs. The poll sleeps while the page is hidden. */
let stopPoll: (() => void) | null = null;
let visibility: VisibleIntervalEnv = DEFAULT_VISIBLE_INTERVAL_ENV;
let subscriberCount = 0;
/**
 * How many mounted consumers draw ports (the Processes panel). Ports cost the
 * server an lsof and wake its process detection: asked for only while one is
 * mounted, not by the sidebars that only count the running rows.
 */
let portsConsumers = 0;
let fetchingNow = false;
/** A command started while a read was in flight: that answer may not hold its port. */
let portsOwed = false;
let currentInterval = POLL_VISIBLE;
let visibleCount = 0; // number of visible subscribers
/**
 * How many mounted consumers hold the WS channel. A count, not a boolean: with
 * a boolean the FIRST consumer to unmount (a project window leaving residency)
 * set it to false while the others were still listening, and the shared poll
 * dropped from 15 s to 3 s for the rest of the session.
 */
let wsSubscribers = 0;
/** Leaves the socket's lifecycle; set while anyone is subscribed. */
let offSocket: (() => void) | null = null;
/** The serialized list last published: an identical answer publishes nothing. */
let scriptsKey = JSON.stringify(scripts);

function getSnapshot(): ScriptProcessInfo[] {
  return scripts;
}

function emit() {
  for (const l of listeners) l();
}

/**
 * Adopt `next` and notify, unless it is the list already published. Every
 * poll answers with a NEW array, and publishing it re-rendered every mounted
 * project sidebar (and its file tree) every 3 s with nothing changed. The
 * comparison covers every field, not just id/status/ports: watchers,
 * exitCode and completedAt are rendered too.
 */
function publish(next: ScriptProcessInfo[]): void {
  const key = JSON.stringify(next);
  if (key === scriptsKey) return;
  scripts = next;
  scriptsKey = key;
  emit();
}

async function fetchScripts() {
  if (fetchingNow) return;
  fetchingNow = true;
  try {
    const data = await scriptsApi.list({ ports: portsConsumers > 0 });
    publish(data.scripts);
  } catch {
    // ignore errors
  } finally {
    fetchingNow = false;
    const owed = portsOwed;
    portsOwed = false;
    if (owed && portsConsumers > 0) void fetchScripts();
  }
}

function updateInterval() {
  // No subscribers, no poll. `markVisible(false)` runs in the unmount cleanup
  // and calls this after the last unsubscribe has stopped the poll: falling
  // through to the restart below brought back a poll nobody stopped, one more
  // per open/close of the panel, each with its own fetch of `/api/scripts`.
  if (subscriberCount === 0) {
    endPoll();
    return;
  }
  const desired = wsSubscribers > 0
    ? (portsConsumers > 0 ? POLL_BACKGROUND : POLL_SAFETY)
    : (visibleCount > 0 ? POLL_VISIBLE : POLL_BACKGROUND);
  if (desired === currentInterval && stopPoll) return;
  currentInterval = desired;
  startPoll();
}

/** (Re)start the poll at `currentInterval`, replacing the one running. */
function startPoll() {
  stopPoll?.();
  stopPoll = startVisibleInterval(fetchScripts, currentInterval, visibility);
}

function endPoll() {
  stopPoll?.();
  stopPoll = null;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  subscriberCount++;
  if (subscriberCount === 1) {
    // First subscriber — start polling. `startPoll` stops any poll still
    // running before replacing it: overwriting its handle was the other half
    // of the leak above.
    fetchScripts();
    startPoll();
    // The frames sent while the socket was down are lost: read once it is back.
    offSocket = subscribeLifecycle((e) => { if (e === 'open') void fetchScripts(); });
  }
  return () => {
    listeners.delete(listener);
    subscriberCount--;
    if (subscriberCount === 0) {
      endPoll();
      offSocket?.();
      offSocket = null;
    }
  };
}

// Called by WS handler when scripts:updated arrives
function handleWSUpdate(incoming: ScriptProcessInfo[]) {
  // The broadcast snapshot omits ports (the server skips the lsof lookup to
  // stay cheap): a row already known keeps the ones it had, and only a command
  // that was not running before is worth a read now, or its :port link would
  // wait for the next poll. Asking whenever a running row had no port asked at
  // every start and stop of anything: most commands never open one, and with
  // agents at work that was 19 more reads a minute, each with its lsof.
  const known = new Map(scripts.filter((s) => s.status === 'running').map((s) => [s.processId, s]));
  const running = incoming.filter((s) => s.status === 'running');
  publish(incoming.map((s) => {
    const before = s.status === 'running' && !s.ports?.length ? known.get(s.processId)?.ports : undefined;
    return before?.length ? { ...s, ports: before } : s;
  }));
  if (portsConsumers === 0 || running.every((s) => known.has(s.processId))) return;
  if (fetchingNow) portsOwed = true;
  else void fetchScripts();
}

// Called when a consumer that draws ports mounts (true) or unmounts (false).
function markPorts(drawn: boolean) {
  const before = portsConsumers;
  portsConsumers = drawn ? portsConsumers + 1 : Math.max(0, portsConsumers - 1);
  // The panel that opens gets its ports now, not at the next poll.
  if (before === 0 && portsConsumers > 0) fetchScripts();
  // Only a running poll is retimed: with nobody subscribed there is none to start.
  if (stopPoll) updateInterval();
}

// Called when a consumer attaches (true) or detaches (false) the WS channel.
function setWSConnected(connected: boolean) {
  const was = wsSubscribers > 0;
  wsSubscribers = connected ? wsSubscribers + 1 : Math.max(0, wsSubscribers - 1);
  const now = wsSubscribers > 0;
  if (was !== now) updateInterval();
  // On reconnect, fetch immediately to catch up
  if (now && !was) fetchScripts();
}

function markVisible(visible: boolean) {
  if (visible) visibleCount++;
  else visibleCount = Math.max(0, visibleCount - 1);
  updateInterval();
}

/** @internal Test seam: the shared store, driven without React. */
export const __scriptsStoreForTests = {
  subscribe,
  getSnapshot,
  fetchScripts,
  handleWSUpdate,
  setWSConnected,
  markVisible,
  markPorts,
  pollIntervalMs: () => (stopPoll ? currentInterval : null),
  /** A scripted page visibility in place of the document's; null restores it. */
  setVisibility: (env: VisibleIntervalEnv | null) => { visibility = env ?? DEFAULT_VISIBLE_INTERVAL_ENV; },
};

let peekArmed = false;
/** The server pushes the whole list on every start and stop. */
function subscribePeek(listener: () => void) {
  if (!peekArmed) {
    peekArmed = true;
    subscribeFrames((frame) => {
      const msg = frame as WSMessage;
      if (msg.type === 'scripts:updated' && Array.isArray(msg.scripts)) handleWSUpdate(msg.scripts);
    }, { types: ['scripts:updated'] });
    // Once a page, the list the server holds: what started before the page did.
    if (subscriberCount === 0) void fetchScripts();
  }
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * A project's running processes as ALREADY known: it starts no poll, for a
 * surface drawn once per tab (LAYOUT-TABS-02). The first one reads the list
 * once, without ports, so nothing is detected for it.
 */
export function useRunningCountPeek(projectPath: string): number {
  const read = () => scripts.filter((s) => s.projectPath === projectPath && s.status === 'running').length;
  return useSyncExternalStore(subscribePeek, read, read);
}

// ── Public hook ─────────────────────────────────────────────────────────────

interface UseScriptsOptions {
  projectPath?: string;
  onMessage?: (handler: (msg: WSMessage) => void) => () => void;
  /** This consumer draws the rows' ports (the Processes panel). */
  ports?: boolean;
}

export function useScripts({ projectPath, onMessage, ports = false }: UseScriptsOptions = {}) {
  const allScripts = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const visibleRef = useRef(false);

  // Track visibility
  useEffect(() => {
    visibleRef.current = true;
    markVisible(true);
    return () => {
      visibleRef.current = false;
      markVisible(false);
    };
  }, []);

  useEffect(() => {
    if (!ports) return;
    markPorts(true);
    return () => markPorts(false);
  }, [ports]);

  // Listen to WS messages
  useEffect(() => {
    if (!onMessage) return;
    const unsub = onMessage((msg: WSMessage) => {
      if (msg.type === 'scripts:updated' && Array.isArray(msg.scripts)) {
        handleWSUpdate(msg.scripts);
      }
    });
    setWSConnected(true);
    return () => {
      unsub();
      setWSConnected(false);
    };
  }, [onMessage]);

  // Filter by projectPath if provided
  const filtered = projectPath
    ? allScripts.filter(s => s.projectPath === projectPath)
    : allScripts;

  return {
    scripts: filtered,
    allScripts,
    refresh: fetchScripts,
    runningCount: filtered.filter(s => s.status === 'running').length,
  };
}
