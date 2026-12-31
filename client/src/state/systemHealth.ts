/**
 * The system health list (`GET /api/system/agents-health`, T7) as a hook, for
 * the bell's group «Sistema», the number on the menu's entry and the Health
 * section.
 * Nothing is kept between reads: a problem that was fixed is absent from the
 * next answer, so the number goes down by itself at the next round.
 */
import { useEffect, useSyncExternalStore } from 'react';
import { readJson } from '../lib/readJson';
import { startVisibleInterval } from './documentVisibility';
import type { HealthProblem, HealthSeverity } from '../../../shared/agents-health';

/** Asked again this often while the window is visible. */
const POLL_MS = 15_000;

export function parseHealth(body: unknown): HealthProblem[] | null {
  const list = (body as { problems?: unknown } | null)?.problems;
  return Array.isArray(list) ? (list as HealthProblem[]) : null;
}

/** The colour of the number: the highest severity present, or null when there is no problem. */
export function highestSeverity(problems: HealthProblem[]): HealthSeverity | null {
  if (problems.length === 0) return null;
  return problems.some((p) => p.severity === 'error') ? 'error' : 'warning';
}

// One reading shared by every reader: the panel and the sidebar number always
// show the same list, and a reload from one updates the other at once.
let current: HealthProblem[] | null = null;
// True while the last read did not answer: with no list at all, a reader says so instead of waiting.
let failed = false;
let inFlight: Promise<void> | null = null;
let inFlightFresh = false;
let readers = 0;
let stopPolling: (() => void) | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** Read the list now; calls made while a fetch is in flight share it. `fresh` skips the server's 30 s cache. */
export function reloadSystemHealth(fresh = false): Promise<void> {
  // A fresh read must not ride on a cached one already in flight; it may share a fresh one.
  if (fresh && inFlight && !inFlightFresh) return inFlight.then(() => reloadSystemHealth(true));
  if (!inFlight) inFlightFresh = fresh;
  inFlight ??= (async () => {
    try {
      const next = parseHealth(await readJson(`/api/system/agents-health${fresh ? '?fresh=1' : ''}`, { cache: 'no-store' }));
      // An unchanged list keeps its identity: the bell's ledger reads it, and a
      // new array every round would re-render everything that shows a badge.
      const changed = !!next && JSON.stringify(next) !== JSON.stringify(current);
      if (changed) current = next;
      if (changed || failed !== !next) { failed = !next; emit(); }
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

/** Every mounted reader reads again now, e.g. after a fix. */
export function refreshSystemHealth(): void {
  void reloadSystemHealth(true);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getSnapshot(): HealthProblem[] | null {
  return current;
}

const getFailed = (): boolean => failed;

export function useSystemHealth() {
  const problems = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const unread = useSyncExternalStore(subscribe, getFailed, getFailed);
  useEffect(() => {
    if (readers++ === 0) {
      void reloadSystemHealth();
      stopPolling = startVisibleInterval(() => { void reloadSystemHealth(); }, POLL_MS);
    } else if (current === null) {
      void reloadSystemHealth();
    }
    return () => {
      if (--readers === 0) { stopPolling?.(); stopPolling = null; }
    };
  }, []);
  // The Health section reads fresh: it is opened, or its refresh button pressed,
  // mostly right after a fix, and the server cache is 30 s.
  return { problems, failed: unread, reload: reloadFresh };
}

const reloadFresh = (): Promise<void> => reloadSystemHealth(true);
