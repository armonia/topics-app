/**
 * What the number of Agents needs with its page closed and nobody else reads:
 * the automations an agent prepared and nobody switched on, and whether the
 * self-check is red. Read once after the boot, then every five minutes while a
 * window is visible; a list of jobs that did not change is answered with no body.
 */
import { useSyncExternalStore } from 'react';
import { readJson } from '../lib/readJson';
import { sameJsonValue } from '../lib/sameJsonValue';
import { scheduledJobsApi } from '../lib/scheduledJobs';
import { startVisibleInterval } from './documentVisibility';

const AFTER_BOOT_MS = 3_000;
const REFRESH_MS = 300_000;

interface Beside {
  toSwitchOn: readonly string[];
  checkRed: boolean;
}

const NONE: Beside = { toSwitchOn: [], checkRed: false };
let state: Beside = NONE;
let etag: string | null = null;
let stop: (() => void) | null = null;
const listeners = new Set<() => void>();

/** Red, or no longer running: whatever «Now» lists as a row of its own. */
export function isCheckRed(body: unknown): boolean {
  const { state: round = 'live', voices } = (body ?? {}) as { state?: string; voices?: Array<{ red?: boolean }> };
  if (!Array.isArray(voices) || round === 'waiting') return false;
  return round !== 'live' || voices.some((voice) => voice.red);
}

/** Reads them again: the page that switches them on has just gone. */
export async function rereadAgentsBeside(): Promise<void> {
  const [jobs, check] = await Promise.all([scheduledJobsApi.listIfChanged(etag).catch(() => null), readJson('/api/topics-check')]);
  if (jobs) etag = jobs.etag;
  // A read that failed keeps what the last one said.
  const next: Beside = {
    toSwitchOn: jobs ? jobs.data.jobs.filter((job) => job.waitsForSwitchOn).map((job) => job.id) : state.toSwitchOn,
    checkRed: check ? isCheckRed(check) : state.checkRed,
  };
  if (sameJsonValue(next, state)) return;
  state = next;
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!stop) {
    const first = setTimeout(() => { void rereadAgentsBeside(); }, AFTER_BOOT_MS);
    const rounds = startVisibleInterval(() => { void rereadAgentsBeside(); }, REFRESH_MS);
    stop = () => { clearTimeout(first); rounds(); };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    stop?.();
    stop = null;
  };
}

export const useAgentsBeside = (): Beside => useSyncExternalStore(subscribe, () => state, () => NONE);
