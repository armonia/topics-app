/**
 * The realtime connection's state, and the one place that names its phases.
 *
 * `useWebSocket` drives it (attempt, lost, open, welcome, workspace state,
 * offline, refused) and reads its `link` back as its own status: there is no
 * second state machine. The transport alarm reads the same store to say WHICH
 * phase is running, since when, and when the next attempt fires. Before this,
 * every one of those moments printed the same «Reconnecting…», so a deploy, a
 * phone in a lift and a dead tunnel all looked identical.
 *
 * Progress is counted only where the total is known: after a socket opens the
 * resync has exactly three steps (socket open, `welcome`, `ui-state:init`), so
 * it reads «step N of 3». Retrying has no known total: an attempt number and a
 * countdown, never a bar.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';

type LinkState = 'connecting' | 'reconnecting' | 'offline' | 'connected';

interface ConnectionProgress {
  link: LinkState;
  /** No socket of this page has opened yet. */
  firstBoot: boolean;
  /** The server closed for good on this device (revoked): no retry will help. */
  refused: boolean;
  /** The server announced a restart (`server:restarting`) before closing. */
  serverRestarting: boolean;
  /** When the current outage began (or the boot's first dial); null while linked. */
  lostAt: number | null;
  /** Retries started in this outage. */
  attempt: number;
  /** When the next scheduled attempt fires; null while one is in flight. */
  nextRetryAt: number | null;
  /** Resync steps done after the last open: 0..RESYNC_STEPS. */
  synced: number;
  /** This socket ended an outage that was shown, so its resync is worth showing. */
  resyncAfterLoss: boolean;
  previousServerVersion: string | null;
  serverVersion: string | null;
  openedAt: number | null;
}

/** Past this long without a socket the server reads as unreachable. */
export const OFFLINE_AFTER_MS = 10_000;
/** Socket open, welcome, workspace state. */
export const RESYNC_STEPS = 3;
/**
 * A resync not finished this long after the open stops being shown: a guest
 * socket never receives `ui-state:init`, and a stuck «step 3 of 3» would claim
 * work that is not happening.
 */
export const RESYNC_SHOW_MAX_MS = 10_000;
/**
 * An outage shorter than this is not shown anywhere, at the boot as after a
 * loss: a link that comes back by itself gives the person nothing to do, and a
 * row that flashes on a reload reads as a fault. A final refusal is not an
 * outage and shows at once.
 */
export const OUTAGE_QUIET_MS = 2_000;
/** The first retry is part of the wait; its count and countdown are news from this attempt on. */
export const ATTEMPT_SHOWN_FROM = 2;

const INITIAL: ConnectionProgress = {
  link: 'connecting',
  firstBoot: true,
  refused: false,
  serverRestarting: false,
  lostAt: null,
  attempt: 0,
  nextRetryAt: null,
  synced: 0,
  resyncAfterLoss: false,
  previousServerVersion: null,
  serverVersion: null,
  openedAt: null,
};

let state: ConnectionProgress = INITIAL;
const listeners = new Set<() => void>();
let retryNow: (() => void) | null = null;

function set(patch: Partial<ConnectionProgress>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export const connectionProgress = {
  get: (): ConnectionProgress => state,
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  /** A socket is being dialled. The boot's first dial starts its clock; later
   *  dials within an outage are retries and are counted. */
  attempting(now: number): void {
    if (state.lostAt === null) {
      if (state.firstBoot) set({ lostAt: now, nextRetryAt: null });
      return;
    }
    set({ attempt: state.attempt + 1, nextRetryAt: null });
  },
  /** The socket failed or dropped; the next attempt fires after `delayMs`. */
  lost(now: number, delayMs: number): void {
    const freshOutage = state.link === 'connected';
    set({
      link: state.firstBoot ? 'connecting' : state.link === 'offline' ? 'offline' : 'reconnecting',
      lostAt: freshOutage ? now : (state.lostAt ?? now),
      attempt: freshOutage ? 0 : state.attempt,
      nextRetryAt: now + delayMs,
      synced: 0,
    });
  },
  offline(): void {
    set({ link: 'offline' });
  },
  /** «Retry now»: a fresh attempt, the backoff forgotten, the outage clock kept. */
  connecting(): void {
    set({
      link: state.firstBoot ? 'connecting' : 'reconnecting',
      refused: false,
      attempt: 0,
      nextRetryAt: null,
    });
  },
  /** Step 1 of the resync. The outage is over. */
  opened(now: number): void {
    set({
      link: 'connected',
      resyncAfterLoss: !state.firstBoot && outageShown(state, now),
      firstBoot: false,
      refused: false,
      serverRestarting: false,
      lostAt: null,
      attempt: 0,
      nextRetryAt: null,
      synced: 1,
      openedAt: now,
    });
  },
  /** Step 2: the server identified this client (`welcome`). */
  welcomed(serverVersion: string | null): void {
    set({ synced: Math.max(state.synced, 2), previousServerVersion: state.serverVersion, serverVersion });
  },
  /** Step 3: the workspace state arrived (`ui-state:init`). */
  stateLoaded(): void {
    set({ synced: RESYNC_STEPS });
  },
  serverRestarting(): void {
    set({ serverRestarting: true });
  },
  /** The server closed for good (device revoked): no retry is scheduled. */
  refused(now: number): void {
    set({ link: 'offline', refused: true, lostAt: state.lostAt ?? now, nextRetryAt: null, synced: 0 });
  },
  /** The hook registers its reconnect; the alarm's button calls it. */
  setRetryNow(fn: (() => void) | null): void { retryNow = fn; },
  retryNow(): void { retryNow?.(); },
  /** Tests only. */
  reset(): void { state = INITIAL; retryNow = null; for (const l of listeners) l(); },
};

export function useConnectionProgress(): ConnectionProgress {
  return useSyncExternalStore(connectionProgress.subscribe, connectionProgress.get, connectionProgress.get);
}

/** No server to talk to right now: the link is down, or the server said it is restarting. */
export function isServerUnreachable(p: Pick<ConnectionProgress, 'link' | 'serverRestarting'>): boolean {
  return p.link !== 'connected' || p.serverRestarting;
}

export function useServerUnreachable(): boolean {
  return isServerUnreachable(useConnectionProgress());
}

/** Is the link down for long enough to say so? The one rule, for the row and for the dots. */
function outageShown(p: ConnectionProgress, now: number): boolean {
  if (p.link === 'connected') return false;
  return p.refused || (p.lostAt !== null && now - p.lostAt >= OUTAGE_QUIET_MS);
}

/** `outageShown` for a surface with no clock of its own: it renders once when the quiet time is over. */
export function useOutageShown(): boolean {
  const p = useConnectionProgress();
  const [now, setNow] = useState(() => Date.now());
  const down = p.link !== 'connected';
  useEffect(() => {
    if (!down || p.lostAt === null) return;
    const id = setTimeout(() => setNow(Date.now()), Math.max(0, p.lostAt + OUTAGE_QUIET_MS - Date.now()));
    return () => clearTimeout(id);
  }, [down, p.lostAt]);
  return outageShown(p, now);
}

type ConnectionPhaseKey =
  | 'connecting'
  | 'reconnecting'
  | 'offline'
  | 'serverRestarting'
  | 'refused'
  | 'resync';

interface ConnectionView {
  phase: ConnectionPhaseKey;
  /** Seconds since the outage began (or the boot's first dial). */
  sinceS: number | null;
  /** Retries made in this outage. */
  attempt: number;
  /** Seconds to the next attempt; null while one is in flight or none is coming. */
  retryInS: number | null;
  /** The resync step running now, of RESYNC_STEPS. */
  step: number | null;
  /** The server came back on a different version. */
  serverUpdatedTo: string | null;
}

/** The one reading every surface shows. Null when there is nothing to say. */
export function describeConnection(p: ConnectionProgress, now: number): ConnectionView | null {
  if (p.link === 'connected') {
    if (!p.resyncAfterLoss || p.synced >= RESYNC_STEPS) return null;
    if (p.openedAt !== null && now - p.openedAt > RESYNC_SHOW_MAX_MS) return null;
    const updated = p.serverVersion && p.previousServerVersion && p.serverVersion !== p.previousServerVersion
      ? p.serverVersion : null;
    return { phase: 'resync', sinceS: null, attempt: 0, retryInS: null, step: p.synced + 1, serverUpdatedTo: updated };
  }
  if (!outageShown(p, now)) return null;
  const sinceS = p.lostAt === null ? null : Math.max(0, Math.floor((now - p.lostAt) / 1000));
  const retryInS = p.nextRetryAt === null ? null : Math.max(0, Math.ceil((p.nextRetryAt - now) / 1000));
  const phase: ConnectionPhaseKey = p.refused
    ? 'refused'
    : p.serverRestarting ? 'serverRestarting'
      : p.link === 'offline' ? 'offline'
        : p.firstBoot ? 'connecting' : 'reconnecting';
  return { phase, sinceS, attempt: p.attempt, retryInS, step: null, serverUpdatedTo: null };
}
