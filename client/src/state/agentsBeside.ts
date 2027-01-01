/**
 * What the number of Agents needs with its page closed and nobody else reads:
 * the jobs of Topics that may ask something, and whether the self-check is red. Read once after the boot, then every five minutes while a
 * window is visible; a list of jobs that did not change is answered with no body.
 */
import { useSyncExternalStore } from 'react';
import { isBadRun } from '../lib/automationList';
import { readJson } from '../lib/readJson';
import { sameJsonValue } from '../lib/sameJsonValue';
import { scheduledJobsApi, type ScheduledJob } from '../lib/scheduledJobs';
import { startVisibleInterval } from './documentVisibility';

const AFTER_BOOT_MS = 3_000;
const REFRESH_MS = 300_000;

interface Beside {
  /** Null until the first read. */
  jobs: ScheduledJob[] | null;
  checkRed: boolean;
}

const NONE: Beside = { jobs: null, checkRed: false };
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

/** One that may be a row of «Now»: to switch on, stopped on an ok, or broken. */
const mayAsk = (job: ScheduledJob) => job.waitsForSwitchOn || !!job.asks || (job.enabled && isBadRun(job.lastRun));

/** Reads them again: the page that switches them on has just gone, or the bell lists other jobs. Before the first read there is nothing to refresh. */
export function refreshAgentsBeside(): void {
  if (state.jobs) void rereadAgentsBeside();
}

async function rereadAgentsBeside(): Promise<void> {
  const [jobs, check] = await Promise.all([scheduledJobsApi.listIfChanged(etag).catch(() => null), readJson('/api/topics-check')]);
  if (jobs) etag = jobs.etag;
  // A read that failed keeps what the last one said.
  const next: Beside = {
    // The demo of the site answers every call it does not know with no list in it.
    jobs: jobs ? (jobs.data.jobs ?? []).filter(mayAsk) : state.jobs,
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
