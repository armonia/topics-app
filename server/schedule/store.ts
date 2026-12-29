/** Row shapes of `scheduled_jobs` and `scheduled_job_runs`, and their parsed form. */
import type { JobSchedule } from "../../shared/schedule";
import type { ScheduledStatus } from "../../shared/scheduled-cards";
import type { WorkflowJobAction } from "./workflow-state";

export type RunStatus = "pending" | "starting" | "running" | "ok" | "error" | "timeout" | "cancelled" | "skipped" | "missed" | "failed_to_start" | "interrupted";
export type MissedCause = "down" | "stall" | "provider" | "cap" | "paused";

/** What a `command` job runs: an argv (no shell), the text it reads on stdin, a hard time limit that is always written. */
export interface CommandJobAction {
  kind: "command";
  argv: string[];
  stdin: string | null;
  /** Absolute directory; when absent the project of the job. */
  cwd: string | null;
  env: Record<string, string>;
  timeoutSec: number;
}

/** What an `agent` job runs: one turn of a chat per occurrence (rules R15 to R20). */
export interface AgentJobAction {
  kind: "agent";
  /** The text the agent reads, WITHOUT the rules block: the engine adds that at send time. */
  prompt: string;
  /** `fresh`: a new chat every occurrence (default). `keep`: the same chat across occurrences. */
  chatMode: "fresh" | "keep";
  /** Longest a turn may run before it is stopped and the run closes `timeout` (R19). Absent: the engine's default. */
  timeoutMs?: number;
  /** The registry agent whose workspace the job's chat lives in. Absent: an ordinary chat of the project, as before. */
  agentId?: string;
  /** The model every turn of the job runs with. Absent: the project's own resolution, as before. */
  model?: string;
}

/**
 * What a `card` job makes: a card on the job's board each occurrence. With a `prompt` it is a recurring
 * agent card (SCHED-10): the prompt is the card's description and `model` its model.
 */
export interface CardJobAction {
  kind: "card";
  text: string;
  status: ScheduledStatus;
  labels: string[];
  prompt?: string;
  model?: string;
  /** The registry agent each card runs as: in its workspace, with no worktree. */
  agentId?: string;
}

export type JobAction =
  | CardJobAction
  | CommandJobAction
  | AgentJobAction
  | WorkflowJobAction;

export interface JobPolicy {
  /** Overrides the default catch-up window for this job. */
  windowMs?: number;
  /** False: a run lost with its process is never started again (R12). Absent means it can be. */
  repeatable?: boolean;
}

export interface ScheduledJobRow {
  id: string; name: string; project_id: string | null; schedule_json: string; action_json: string;
  deliver_json: string | null; policy_json: string; enabled: number; next_run_at: string | null; next_run_zone: string | null;
  created_by: string; created_at: string; updated_at: string; deleted_at: string | null;
  /** Who switched it off, while it is off: `user` = the person (PERSON-SIG-16). */
  switched_off_by: string | null;
  /** 1 while a job made without the person waits for them to turn it on (R26). */
  awaiting_owner: number;
  /** When the job got its delivery block: older runs are never delivered. */
  deliver_since: string | null;
  /** 1: the job only writes `would_run` rows and launches nothing (R32). */
  shadow: number;
  /** NULL: the person let it start. Else the judgement it starts under without them (`unsigned-start.ts`). */
  unsigned_start: string | null;
}

// The WHERE of the partial index `scheduled_job_runs_open`, written again next
// to a narrower `status` term: SQLite uses the index only on a term written like
// that, and without it the statement reads the whole run history (DBSLOW-07,
// DBSLOW-09). After an alias it reads `r.status IN (...)`.
export const OPEN_RUNS = "status IN ('pending', 'starting', 'running')";

export interface RunRow {
  id: string; job_id: string; occurrence_key: string; scheduled_for: string; status: RunStatus;
  cause: string | null; reason: string | null; missed_count: number; task_id: string | null;
  process_ref: string | null; created_at: string; started_at: string | null; finished_at: string | null;
  exit_code: number | null; stdout_tail: string | null; stderr_tail: string | null;
  /** What the run started with; null before it starts, and on runs older than the column. */
  action_json: string | null;
  /** A workflow run's own steps and where it is (`workflow.ts`). */
  workflow_json?: string | null;
}

export interface ScheduledJob {
  id: string; name: string; projectId: string | null; schedule: JobSchedule; action: JobAction; policy: JobPolicy;
  enabled: boolean; nextRunAt: Date | null; deletedAt: string | null; shadow: boolean;
  unsignedStart: string | null;
}

export interface ScheduledRun {
  id: string; jobId: string; occurrenceKey: string; scheduledFor: Date; status: RunStatus;
  cause: string | null; reason: string | null; missedCount: number; taskId: string | null;
  processRef: string | null; startedAt: Date | null; exitCode: number | null;
  action: JobAction | null;
}

export function parseJob(row: ScheduledJobRow): ScheduledJob {
  return {
    id: row.id, name: row.name, projectId: row.project_id,
    schedule: JSON.parse(row.schedule_json) as JobSchedule,
    action: JSON.parse(row.action_json) as JobAction,
    policy: JSON.parse(row.policy_json) as JobPolicy,
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at ? new Date(row.next_run_at) : null,
    deletedAt: row.deleted_at,
    shadow: row.shadow === 1,
    unsignedStart: row.unsigned_start ?? null,
  };
}

export function parseRun(row: RunRow): ScheduledRun {
  return {
    id: row.id, jobId: row.job_id, occurrenceKey: row.occurrence_key, scheduledFor: new Date(row.scheduled_for),
    status: row.status, cause: row.cause, reason: row.reason, missedCount: row.missed_count, taskId: row.task_id,
    processRef: row.process_ref, startedAt: row.started_at ? new Date(row.started_at) : null, exitCode: row.exit_code ?? null,
    action: row.action_json ? JSON.parse(row.action_json) as JobAction : null,
  };
}
