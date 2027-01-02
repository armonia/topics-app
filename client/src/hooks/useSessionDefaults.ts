import { useEffect, useSyncExternalStore } from 'react';
import { sessionDefaultsApi, type SessionDefaultsView } from '../lib/api';
import { EMPTY_SESSION_DEFAULTS, type SessionDefaults } from '../../../shared/session-defaults';

/** Cache key of the global layer alone (no project). */
const NO_PROJECT = '';

const cache = new Map<string, SessionDefaultsView>();
const inflight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function load(key: string): Promise<void> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const req = sessionDefaultsApi.get(key || null)
    // An answer with no profile in it (the demo's generic one) is unknown too.
    .then((view) => { if (view?.defaults) { cache.set(key, view); emit(); } })
    .catch(() => { /* unknown stays empty: the provider's own defaults apply */ })
    .finally(() => { inflight.delete(key); });
  inflight.set(key, req);
  return req;
}

/** Drops every cached profile and refetches the ones on screen: called after
 *  a write to the global or a project layer, since a global change moves the
 *  resolved profile of every project. */
export function invalidateSessionDefaults(): void {
  const keys = [...cache.keys()];
  cache.clear();
  for (const key of keys) void load(key);
  emit();
}

/** Stores a view the server just answered with, without a refetch. */
export function primeSessionDefaults(projectId: string | null, view: SessionDefaultsView): void {
  cache.set(projectId ?? NO_PROJECT, view);
  emit();
}

const EMPTY_VIEW: SessionDefaultsView = {
  app: EMPTY_SESSION_DEFAULTS,
  project: null,
  defaults: EMPTY_SESSION_DEFAULTS,
};

/**
 * The default session profile a new chat in `projectId` starts from: the
 * project's override over the global one, field by field. `null` = no
 * project, the global layer alone. Until the server answers every field is
 * null, which means the provider's own default.
 */
export function useSessionDefaults(projectId: string | null | undefined): {
  defaults: SessionDefaults;
  app: SessionDefaults;
  project: SessionDefaults | null;
} {
  const key = projectId ?? NO_PROJECT;
  const view = useSyncExternalStore(subscribe, () => cache.get(key) ?? EMPTY_VIEW);
  useEffect(() => {
    if (!cache.has(key)) void load(key);
  }, [key]);
  return { defaults: view.defaults, app: view.app, project: view.project };
}
