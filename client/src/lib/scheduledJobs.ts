/**
 * The client of `/api/scheduled-jobs`: the jobs Topics runs on its own (a
 * command, a board card), their runs, and the preview of when a schedule fires.
 * The preview is computed with `shared/schedule.ts`, the same module the server
 * schedules with, so the three occurrences shown are the ones that will happen.
 */
import { firstOccurrence, nextOccurrence, ScheduleError, validateSchedule, type JobSchedule } from '../../../shared/schedule';
import { apiFetch } from './shell/net';
import type { GestureInit } from './shell/personGesture';

export type { JobSchedule } from '../../../shared/schedule';

export type JobAction =
  | { kind: 'command'; argv: string[]; cwd?: string | null; stdin?: string | null; env?: Record<string, string>; timeoutSec?: number }
  | { kind: 'card'; text: string; prompt?: string; model?: string | null }
  | { kind: 'agent'; agentId?: string | null; model?: string | null };

export interface JobRun {
  id: string;
  scheduledFor: string;
  status: string;
  cause: string | null;
  reason: string | null;
  missedCount: number;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  stdout: string | null;
  stderr: string | null;
  delivery: { state: string; detail: string | null } | null;
}

export interface ScheduledJob {
  id: string;
  name: string;
  projectId: string | null;
  schedule: JobSchedule;
  action: JobAction;
  deliver: unknown;
  enabled: boolean;
  /** Imported on trial: it only records what it would run, and the external engine still owns it. */
  shadow?: boolean;
  nextRunAt: string | null;
  createdBy: string;
  lastRun: JobRun | null;
  /** Made without the person and never switched on: it waits for them. */
  waitsForSwitchOn: boolean;
  /** Names the version read: sent back with what the person signs, so a job rewritten meanwhile is refused. */
  contentDigest: string;
}

/** The jobs to list: those whose name holds the query, the ones waiting to be switched on first. */
export function listedJobs<T extends Pick<ScheduledJob, 'name' | 'waitsForSwitchOn'>>(jobs: T[], query: string): T[] {
  const q = query.trim().toLocaleLowerCase('it');
  return jobs
    .filter((job) => job.name.toLocaleLowerCase('it').includes(q))
    .sort((a, b) => Number(b.waitsForSwitchOn) - Number(a.waitsForSwitchOn));
}

/** Who made a job, as the row words it: the person, an agent (with its short id when known), or the name stored. */
export function jobAuthor(createdBy: string): { kind: 'you' | 'agent' | 'importer' | 'named'; name: string } {
  if (createdBy === 'user') return { kind: 'you', name: '' };
  if (createdBy === 'importer') return { kind: 'importer', name: '' };
  if (!createdBy.startsWith('agent:')) return { kind: 'named', name: createdBy };
  const id = createdBy.slice('agent:'.length);
  return { kind: 'agent', name: id === 'unknown' || id === 'unidentified' ? '' : id.slice(0, 8) };
}

/** The version of a job as the list on screen holds it. */
export const shownVersion = (jobs: Array<Pick<ScheduledJob, 'id' | 'contentDigest'>> | null, id: string): string | undefined =>
  jobs?.find((job) => job.id === id)?.contentDigest;

/** What the form writes; the server validates it again and says no in words. */
export interface JobInput {
  name: string;
  projectId: string | null;
  schedule: JobSchedule;
  action: JobAction;
  deliver: { to: 'owner' } | null;
  enabled?: boolean;
}

const BASE = '/api/scheduled-jobs';

async function call<T>(path: string, init?: GestureInit): Promise<T> {
  const response = await apiFetch(path, {
    ...init,
    // The mark says the person did it: without it, and with the setting on «ask», a job is born paused (the server's rule).
    headers: { 'X-Topics-Action-Origin': 'interface', ...(init?.body ? { 'content-type': 'application/json' } : {}) },
  });
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message = body && typeof body === 'object' && typeof (body as { error?: unknown }).error === 'string' ? (body as { error: string }).error : `HTTP ${response.status}`;
    throw new Error(message);
  }
  return body as T;
}

export const scheduledJobsApi = {
  list: () => call<{ jobs: ScheduledJob[]; startsPaused: boolean }>(BASE),
  create: (input: JobInput) => call<ScheduledJob>(BASE, { method: 'POST', personGesture: true, body: JSON.stringify(input) }),
  /** `seen`: the `contentDigest` of the job as it was shown to the person. */
  update: (id: string, input: Partial<JobInput>, seen: string | undefined) => call<ScheduledJob>(`${BASE}/${encodeURIComponent(id)}`, { method: 'PATCH', personGesture: true, body: JSON.stringify({ ...input, seen }) }),
  remove: (id: string) => call<{ ok: boolean }>(`${BASE}/${encodeURIComponent(id)}`, { method: 'DELETE', personGesture: true }),
  runNow: (id: string, seen: string | undefined) => call<unknown>(`${BASE}/${encodeURIComponent(id)}/run`, { method: 'POST', personGesture: true, body: JSON.stringify({ seen }) }),
  convertToCard: (id: string, projectId: string, seen: string | undefined) => call<ScheduledJob>(`${BASE}/${encodeURIComponent(id)}/convert-to-card`, { method: 'POST', personGesture: true, body: JSON.stringify({ projectId, seen }) }),
  runs: (id: string, limit = 20) => call<{ runs: JobRun[] }>(`${BASE}/${encodeURIComponent(id)}/runs?limit=${limit}`).then((r) => r.runs),
};

export type Preview = { ok: true; at: Date[] } | { ok: false; error: string };

/** The next `count` times a schedule fires, or why it cannot (a rule the server would refuse). */
export function previewOccurrences(schedule: JobSchedule, now: Date, isNew: boolean, count = 3): Preview {
  try {
    const valid = validateSchedule(schedule, { now, rejectPast: true, requireZone: true });
    const first = isNew ? firstOccurrence(valid, now) : nextOccurrence(valid, now);
    const at: Date[] = [];
    for (let next = first; next && at.length < count; next = nextOccurrence(valid, next)) at.push(next);
    return { ok: true, at };
  } catch (error) {
    if (error instanceof ScheduleError) return { ok: false, error: error.message };
    throw error;
  }
}

/** Splits a command line into words; a quoted stretch stays one word. */
export function splitCommand(line: string): string[] {
  const words: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = pattern.exec(line); m; m = pattern.exec(line)) words.push(m[1] ?? m[2] ?? m[3] ?? '');
  return words;
}

/** The inverse of `splitCommand`, for showing an argv in one line. */
export function joinCommand(argv: string[]): string {
  return argv.map((word) => (/\s/.test(word) || word === '' ? `"${word}"` : word)).join(' ');
}
