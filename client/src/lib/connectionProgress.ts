/**
 * What the realtime connection is doing right now, in steps a person can read.
 *
 * `useWebSocket` reports every transition here (lost, retry scheduled, attempt
 * started, socket open, welcome, workspace state received) and the transport
 * alarm reads it back to say WHICH phase is running, since when, and when the
 * next attempt fires. Before this, every one of those moments printed the same
 * «Reconnecting…» with a spinner, so a server restart for a deploy, a phone in
 * a lift and a dead tunnel all looked identical.
 *
 * Progress is only ever counted where the total is known: the resync after a
 * socket opens has exactly three steps (socket open, server identified the
 * client with `welcome`, workspace state arrived with `ui-state:init`), so it
 * reads «step N of 3». Retrying has no known total, so it reads as an attempt
 * number and a countdown, never as a bar.
 */
import { useSyncExternalStore } from 'react';

export type LinkState = 'connecting' | 'reconnecting' | 'offline' | 'connected';

export interface ConnectionProgress {
  link: LinkState;
  /** No socket of this page has ever opened: the first boot. */
  firstBoot: boolean;
  /** The server said it was going down for a restart before the socket closed. */
  serverRestarting: boolean;
  /** When the live socket was lost; null while nothing has been lost yet. */
  lostAt: number | null;
  /** Reconnect attempts started since the loss. */
  attempt: number;
  /** When the next scheduled attempt fires; null while one is in flight. */
  nextRetryAt: number | null;
  /** Resync steps done after the last open: 0..RESYNC_STEPS. */
  synced: number;
  /** The server version the previous socket reported, and the current one. */
  previousServerVersion: string | null;
  serverVersion: string | null;
  /** When the last socket opened. */
  openedAt: number | null;
  /** The loss reached the screen (past the hook's grace period), so its
   *  resync is worth showing too. A healthy boot never sets it. */
  announced: boolean;
}

/**
 * A resync that has not finished this long after the open stops being shown:
 * a guest socket never receives `ui-state:init`, and a stuck «step 3 of 3»
 * would claim work that is not happening.
 */
export const RESYNC_SHOW_MAX_MS = 10_000;

/** Past this long without a socket the server reads as unreachable. */
export const UNREACHABLE_AFTER_S = 10;

/** Socket open, welcome, workspace state. */
export const RESYNC_STEPS = 3;

const INITIAL: ConnectionProgress = {
  link: 'connecting',
  firstBoot: true,
  serverRestarting: false,
  lostAt: null,
  attempt: 0,
  nextRetryAt: null,
  synced: 0,
  previousServerVersion: null,
  serverVersion: null,
  openedAt: null,
  announced: false,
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
  /** The socket in front was lost; the next attempt fires after `delayMs`. */
  lost(now: number, delayMs: number): void {
    set({
      link: state.link === 'offline' ? 'offline' : (state.firstBoot ? 'connecting' : 'reconnecting'),
      // The first loss starts the clock; later failed attempts keep it.
      lostAt: state.lostAt ?? now,
      nextRetryAt: now + delayMs,
      synced: 0,
    });
  },
  /** An attempt is going out now. Only retries count: the first dial of a
   *  boot is not «attempt 1», it is the boot itself, and its clock starts here. */
  attempting(now: number): void {
    if (state.lostAt === null) {
      if (state.firstBoot) set({ lostAt: now, nextRetryAt: null });
      return;
    }
    set({ attempt: state.attempt + 1, nextRetryAt: null });
  },
  offline(): void {
    set({ link: 'offline' });
  },
  /** Step 1 of the resync. */
  opened(now: number): void {
    set({ openedAt: now, link: 'connected', firstBoot: false, serverRestarting: false, nextRetryAt: null, attempt: 0, synced: 1 });
  },
  /** Step 2: the server identified this client (`welcome`). */
  welcomed(serverVersion: string | null): void {
    set({
      synced: Math.max(state.synced, 2),
      previousServerVersion: state.serverVersion,
      serverVersion,
    });
  },
  /** Step 3: the workspace state arrived (`ui-state:init`). The loss is over. */
  stateLoaded(): void {
    set({ synced: RESYNC_STEPS, lostAt: null, announced: false });
  },
  /** The loss is now on screen. */
  announce(): void {
    if (!state.announced) set({ announced: true });
  },
  /** The server announced a restart (`server:restarting`). */
  serverRestarting(): void {
    set({ serverRestarting: true });
  },
  /** The hook registers its "reconnect now"; the alarm's button calls it. */
  setRetryNow(fn: (() => void) | null): void { retryNow = fn; },
  retryNow(): void { retryNow?.(); },
  /** Tests only. */
  reset(): void { state = INITIAL; retryNow = null; for (const l of listeners) l(); },
};

export function useConnectionProgress(): ConnectionProgress {
  return useSyncExternalStore(connectionProgress.subscribe, connectionProgress.get, connectionProgress.get);
}

/** «42s», «3m 05s»: the time since the loss, readable at a glance. */
export function formatElapsed(totalS: number): string {
  if (totalS < 60) return `${totalS}s`;
  const m = Math.floor(totalS / 60);
  const s = totalS % 60;
  return `${m}m ${String(s).padStart(2, '0')}s`;
}

export type ConnectionPhaseKey =
  | 'connecting'
  | 'reconnecting'
  | 'offline'
  | 'serverRestarting'
  | 'resync';

export interface ConnectionView {
  phase: ConnectionPhaseKey;
  /** Seconds since the socket was lost, when it was. */
  sinceS: number | null;
  /** Attempts made so far (0 before the first retry). */
  attempt: number;
  /** Seconds to the next attempt; null while an attempt is in flight. */
  retryInS: number | null;
  /** Resync progress, only while resyncing: the step running now, of RESYNC_STEPS. */
  step: number | null;
  /** The server came back on a different version. */
  serverUpdatedTo: string | null;
}

/**
 * The one reading of the store every surface shows. Null when there is
 * nothing to say: connected and fully resynced.
 */
export function describeConnection(p: ConnectionProgress, now: number): ConnectionView | null {
  const sinceS = p.lostAt === null ? null : Math.max(0, Math.floor((now - p.lostAt) / 1000));
  const retryInS = p.nextRetryAt === null ? null : Math.max(0, Math.ceil((p.nextRetryAt - now) / 1000));
  const updated = p.serverVersion && p.previousServerVersion && p.serverVersion !== p.previousServerVersion
    ? p.serverVersion : null;
  if (p.link === 'connected') {
    if (p.synced >= RESYNC_STEPS || !p.announced) return null;
    if (p.openedAt !== null && now - p.openedAt > RESYNC_SHOW_MAX_MS) return null;
    return { phase: 'resync', sinceS, attempt: p.attempt, retryInS: null, step: p.synced + 1, serverUpdatedTo: updated };
  }
  const phase: ConnectionPhaseKey = p.serverRestarting
    ? 'serverRestarting'
    : p.link === 'offline' || (sinceS !== null && sinceS >= UNREACHABLE_AFTER_S)
      ? 'offline'
      : p.firstBoot ? 'connecting' : 'reconnecting';
  return { phase, sinceS, attempt: p.attempt, retryInS, step: null, serverUpdatedTo: null };
}
