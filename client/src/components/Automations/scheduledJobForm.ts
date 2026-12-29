/**
 * The form of a scheduled job as plain data: how a job becomes form fields and
 * the fields become the request. No React, so the rules are testable alone.
 */
import { cronPreset, presetCron, type CronPreset } from '../../lib/schedulePresets';
import { joinCommand, splitCommand, type JobAgentAction, type CommandAction, type JobAction, type JobInput, type JobSchedule, type ScheduledJob, type JobStep } from '../../lib/scheduledJobs';

export type WhenKind = CronPreset | 'every' | 'once';
/** What a new automation does. A `card` is never made here: it is a recurrence that already exists. */
export type NewKind = 'agent' | 'command' | 'workflow';
export type DraftKind = NewKind | 'card';

export interface StepDraft {
  title: string;
  kind: 'agent' | 'command';
  /** The prompt of an agent step, the command line of a script step. */
  text: string;
  ask: boolean;
  /** The step as stored, so an edit keeps what the form does not show. */
  base: JobStep['action'] | null;
}

export interface JobDraft {
  kind: DraftKind;
  name: string;
  /** The text an agent reads. */
  prompt: string;
  commandLine: string;
  /** Absolute directory commands run in; empty when the project gives it. */
  cwd: string;
  /** The action as stored, so an edit keeps what the form does not show (input, environment, time limit, model). */
  base: JobAction | null;
  steps: StepDraft[];
  whenKind: WhenKind;
  time: string;
  everyMinutes: string;
  onceAt: string;
  cron: string;
  timeZone: string;
  projectId: string;
  deliver: 'app' | 'owner';
}

export const browserTimeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Rome'; // tz-fixed: last-resort fallback when the browser reports no zone

export const emptyStep = (): StepDraft => ({ title: '', kind: 'agent', text: '', ask: false, base: null });

export function emptyDraft(): JobDraft {
  return {
    kind: 'agent', name: '', prompt: '', commandLine: '', cwd: '', base: null, steps: [emptyStep(), emptyStep()], whenKind: 'daily', time: '09:00',
    everyMinutes: '15', onceAt: '', cron: '0 9 * * 1', timeZone: browserTimeZone(), projectId: '', deliver: 'app',
  };
}

/** `datetime-local` wants the person's wall clock, not UTC. */
function localInput(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

const stepDraft = (step: JobStep): StepDraft => ({
  title: step.title, ask: step.ask, base: step.action, kind: step.action.kind,
  text: step.action.kind === 'command' ? joinCommand(step.action.argv) : step.action.prompt ?? '',
});

export function draftOf(job: ScheduledJob): JobDraft {
  const draft: JobDraft = { ...emptyDraft(), kind: job.action.kind, name: job.name, base: job.action, projectId: job.projectId ?? '', deliver: job.deliver ? 'owner' : 'app' };
  const { action } = job;
  if (action.kind === 'command') { draft.commandLine = joinCommand(action.argv); draft.cwd = action.cwd ?? ''; }
  if (action.kind === 'agent') draft.prompt = action.prompt ?? '';
  if (action.kind === 'card') draft.name = action.text;
  if (action.kind === 'workflow') {
    draft.steps = action.steps.map(stepDraft);
    draft.cwd = action.steps.map((step) => (step.action.kind === 'command' ? step.action.cwd : null)).find(Boolean) ?? '';
  }
  const schedule = job.schedule;
  if (schedule.kind === 'every') { draft.whenKind = 'every'; draft.everyMinutes = String(schedule.minutes); }
  else if (schedule.kind === 'at') { draft.whenKind = 'once'; draft.onceAt = localInput(schedule.at); }
  else {
    const found = cronPreset(schedule.expr);
    draft.whenKind = found.preset; draft.cron = schedule.expr; draft.timeZone = schedule.tz;
    if (found.time) draft.time = found.time;
  }
  return draft;
}

export function scheduleOf(draft: JobDraft): JobSchedule {
  if (draft.whenKind === 'every') return { kind: 'every', minutes: Number(draft.everyMinutes) };
  if (draft.whenKind === 'once') return { kind: 'at', at: draft.onceAt ? new Date(draft.onceAt).toISOString() : '' };
  const rule = draft.whenKind === 'custom' ? draft.cron : presetCron(draft.whenKind, draft.time);
  return { kind: 'cron', expr: rule, tz: draft.timeZone };
}

const commandOf = (line: string, cwd: string, base: JobAction | null): CommandAction =>
  ({ ...(base?.kind === 'command' ? base : {}), kind: 'command', argv: splitCommand(line), cwd: cwd.trim() || null });

const agentOf = (prompt: string, base: JobAction | null): JobAgentAction =>
  ({ ...(base?.kind === 'agent' ? base : {}), kind: 'agent', prompt: prompt.trim() });

function actionOf(draft: JobDraft): JobAction {
  if (draft.kind === 'command') return commandOf(draft.commandLine, draft.cwd, draft.base);
  if (draft.kind === 'agent') return agentOf(draft.prompt, draft.base);
  return {
    kind: 'workflow',
    steps: draft.steps.map((step) => ({
      title: step.title.trim(), ask: step.ask,
      action: step.kind === 'command' ? commandOf(step.text, draft.cwd, step.base) : agentOf(step.text, step.base),
    })),
  };
}

export function inputOf(draft: JobDraft): JobInput {
  return {
    name: draft.name.trim(),
    projectId: draft.projectId || null,
    schedule: scheduleOf(draft),
    action: actionOf(draft),
    deliver: draft.deliver === 'owner' ? { to: 'owner' } : null,
  };
}

/** A shadow job is another scheduler's on trial; a recurring card fires on a cron only. */
export function isEditable(job: ScheduledJob): boolean {
  return !job.shadow && (job.action.kind !== 'card' || (job.schedule.kind === 'cron' && !!job.projectId));
}
