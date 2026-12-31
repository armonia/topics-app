/**
 * The client of `/api/scheduled-jobs`: the jobs Topics runs on its own (an
 * agent, a command, a workflow, a board card), their runs, and the preview of when a schedule fires.
 * The preview is computed with `shared/schedule.ts`, the same module the server
 * schedules with, so the three occurrences shown are the ones that will happen.
 */
import { firstOccurrence, nextOccurrence, ScheduleError, validateSchedule, type JobSchedule } from '../../../shared/schedule';
import { requestIfChanged } from './apiBase';
import { jobRequest, type JobCommand } from './automations';
import { apiFetch } from './shell/net';
import type { GestureInit } from './shell/personGesture';
import type { ScheduledStatus } from '../../../shared/scheduled-cards';
import type { TaskLabel } from '../../../shared/task-labels';

export type { JobSchedule } from '../../../shared/schedule';
import type { WorkflowAsk, WorkflowStepView } from '../../../shared/automation-workflow';

export type CommandAction = { kind: 'command'; argv: string[]; cwd?: string | null; stdin?: string | null; env?: Record<string, string>; timeoutSec?: number };
export type JobAgentAction = { kind: 'agent'; prompt?: string; chatMode?: 'fresh' | 'keep'; agentId?: string | null; model?: string | null; timeoutMs?: number };
export interface JobStep { title: string; ask: boolean; action: CommandAction | JobAgentAction }

export type JobAction =
  | CommandAction
  | JobAgentAction
  | { kind: 'card'; text: string; status: ScheduledStatus; labels: TaskLabel[]; prompt?: string; model?: string | null }
  | { kind: 'workflow'; steps: JobStep[] };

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
  /** A workflow round's steps and where each stands. */
  steps?: WorkflowStepView[];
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
  /** The step a workflow is stopped on, waiting for the person. */
  asks?: WorkflowAsk | null;
  /** The rounds of the last 24 hours, newest first; absent on an older server. */
  day?: Array<{ at: number; outcome: 'ok' | 'error' | 'skipped'; n?: number }>;
  /** Made without the person and never switched on: it waits for them. */
  waitsForSwitchOn: boolean;
  /** Names the version read: sent back with what the person signs, so a job rewritten meanwhile is refused. */
  contentDigest: string;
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
  /** Null when the list is still the one `etag` names. */
  listIfChanged: (etag: string | null) => requestIfChanged<{ jobs: ScheduledJob[]; startsPaused: boolean }>('/scheduled-jobs', etag),
  create: (input: JobInput) => call<ScheduledJob>(BASE, { method: 'POST', personGesture: true, body: JSON.stringify(input) }),
  /** `seen`: the `contentDigest` of the job as it was shown to the person. */
  update: (id: string, input: Partial<JobInput>, seen: string | undefined) => call<ScheduledJob>(`${BASE}/${encodeURIComponent(id)}`, { method: 'PATCH', personGesture: true, body: JSON.stringify({ ...input, seen }) }),
  remove: (id: string) => call<{ ok: boolean }>(`${BASE}/${encodeURIComponent(id)}`, { method: 'DELETE', personGesture: true }),
  runNow: (id: string, seen: string | undefined) => call<unknown>(`${BASE}/${encodeURIComponent(id)}/run`, { method: 'POST', personGesture: true, body: JSON.stringify({ seen }) }),
  /** The person's answer to the step a workflow is stopped on; `step` is the one they were shown. */
  answerStep: (id: string, runId: string, step: number, answer: 'approve' | 'reject') => call<ScheduledJob>(`${BASE}/${encodeURIComponent(id)}/runs/${encodeURIComponent(runId)}/${answer}`, { method: 'POST', personGesture: true, body: JSON.stringify({ step }) }),
  runs: (id: string, limit = 20) => call<{ runs: JobRun[] }>(`${BASE}/${encodeURIComponent(id)}/runs?limit=${limit}`).then((r) => r.runs),
};

/** A command on a job of `jarvis-channels`, sent as something the person just asked for: the server keeps the switch-on and the run for them. */
export function sendJobCommand(jobId: string, c: JobCommand): Promise<Response> {
  const { path, method, body } = jobRequest(jobId, c);
  return apiFetch(path, {
    method,
    personGesture: true,
    headers: { 'X-Topics-Action-Origin': 'interface', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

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
