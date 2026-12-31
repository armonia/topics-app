/**
 * WHAT WAITS FOR THE PERSON REACHES THE BELL (change one-automations-panel,
 * AUTO-05). Read off the tables at every tick, so a restart, an approval or a
 * switch-on needs no second bookkeeping:
 *  - a workflow stopped on a step, and a job waiting to be switched on, are a
 *    wait of the subject `job:<id>`;
 *  - a job whose last round failed ends a turn of that subject with an error,
 *    once per round; the next good round takes it off, and so does switching the job off.
 */
import type { Database } from "bun:sqlite";
import { isSpentOneTime, type JobSchedule } from "../../shared/schedule";
import { OPEN_RUNS } from "./store";
import { workflowStateOf } from "./workflow-state";

export interface AutomationBell {
  /** A wait is open (the same id again is the same wait). */
  waits(jobId: string, waitId: string, words: string): void;
  /** Nothing of this job waits any more. */
  clear(jobId: string): void;
  /** A good round, or the job is gone or switched off: a failure still on the bell is over. */
  recovered(jobId: string): void;
  failed(jobId: string, turnId: string, words: string): void;
}

/** The wait of a job nobody has switched on yet: nothing of it runs, so it is `parked`, not a turn stopped on a step. */
export const SWITCH_ON = "switch-on";

const BAD = ["error", "timeout", "failed_to_start", "interrupted"];

/** A one-time job past its date: nobody can switch it on. An unreadable schedule is not called spent. */
function spent(scheduleJson: string, instant: Date): boolean {
  try { return isSpentOneTime(JSON.parse(scheduleJson) as JobSchedule, instant); } catch { return false; }
}

/** A one-time job is off as soon as it has run: its failure is still news. Any other job that is off was put away. */
function oneTime(scheduleJson: string): boolean {
  try { return (JSON.parse(scheduleJson) as JobSchedule).kind === "at"; } catch { return false; }
}

/** How the last round that ended well or badly did; a round at work, missed or cancelled says nothing. */
function lastOutcome(db: Database, jobId: string): string | null {
  const row = db.query(`SELECT status FROM scheduled_job_runs WHERE job_id = ? AND status IN ('ok', ${BAD.map((status) => `'${status}'`).join(", ")}) ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(jobId) as { status: string } | null;
  return row?.status ?? null;
}

export function syncAutomationAttention(db: Database, bell: AutomationBell, instant: Date): void {
  const jobs = db.query("SELECT id, name, enabled, awaiting_owner, deleted_at, schedule_json FROM scheduled_jobs")
    .all() as { id: string; name: string; enabled: number; awaiting_owner: number; deleted_at: string | null; schedule_json: string }[];
  const asking = new Map<string, { waitId: string; title: string }>();
  const open = db.query(`SELECT id, job_id, workflow_json FROM scheduled_job_runs WHERE status = 'running' AND ${OPEN_RUNS} AND workflow_json IS NOT NULL`)
    .all() as { id: string; job_id: string; workflow_json: string }[];
  for (const row of open) {
    const state = workflowStateOf(row.workflow_json)!;
    const step = state.steps[state.at];
    if (step?.state === "asking") asking.set(row.job_id, { waitId: `${row.id}:${state.at}`, title: step.title });
  }
  for (const job of jobs) {
    const ask = job.deleted_at ? undefined : asking.get(job.id);
    if (ask) bell.waits(job.id, ask.waitId, `${job.name} · ${ask.title}`);
    else if (!job.deleted_at && job.awaiting_owner === 1 && !spent(job.schedule_json, instant)) bell.waits(job.id, SWITCH_ON, job.name);
    else bell.clear(job.id);
    if (job.deleted_at || (!job.enabled && !oneTime(job.schedule_json)) || lastOutcome(db, job.id) === "ok") bell.recovered(job.id);
    if (job.deleted_at || !job.enabled) continue;
    const last = db.query("SELECT id, status, bell_at FROM scheduled_job_runs WHERE job_id = ? AND status != 'missed' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(job.id) as { id: string; status: string; bell_at: string | null } | null;
    if (!last || last.bell_at || !BAD.includes(last.status)) continue;
    db.prepare("UPDATE scheduled_job_runs SET bell_at = ? WHERE id = ?").run(instant.toISOString(), last.id);
    bell.failed(job.id, `job-run:${last.id}`, job.name);
  }
}
