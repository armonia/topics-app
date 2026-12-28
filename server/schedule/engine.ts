/**
 * The scheduled-jobs engine (rules R3 to R10 of change lavori-programmati-in-topics).
 *
 * A tick takes every enabled job whose `next_run_at` has passed and turns the
 * occurrence into ONE row of `scheduled_job_runs` with a state. The occurrence
 * key is the UTC instant, the insert is `ON CONFLICT DO NOTHING` and
 * `next_run_at` always moves forward, so a restart, a second tick or a second
 * server on the same file cannot start the same occurrence twice. The step
 * `pending` to `starting` is a conditional UPDATE: whoever changes the row owns
 * the launch.
 */
import type { Database } from "bun:sqlite";
import { isRepeatedWallTime, nextOccurrence, zoneUsedBy, type JobSchedule } from "../../shared/schedule";
import { deviceTimeZone } from "../lib/device-time-zone";
import { recordWouldRun } from "./shadow";
import { advanceWorkflow } from "./workflow";
import { hasOpenWorkflowRound } from "./workflow-state";
import { OPEN_RUNS, parseJob, parseRun, type ScheduledJobRow, type RunRow, type ScheduledJob, type ScheduledRun, type RunStatus, type MissedCause, type JobAction } from "./store";

export const TICK_INTERVAL_MS = 15_000;
/** A job whose action never reported a process or a turn this long after `starting` did not start. */
export const STARTING_GRACE_MS = 60_000;
const COMMAND_WINDOW_MS = 6 * 3_600_000;
const AT_WINDOW_MS = 24 * 3_600_000;
/** An `at` job with an agent held by a brake waits this long for the brake to lift, then is skipped (R8). */
const AT_AGENT_BRAKE_WAIT_MS = 12 * 3_600_000;
/** Commands running together; agent jobs are held by the plan and the budget, not by this cap. */
export const DEFAULT_MAX_CONCURRENT = 32;
/** Longest backlog the engine walks to count lost occurrences. */
const MAX_COUNTED_OCCURRENCES = 1_000;
/** The history of runs is kept this long (R14). */
export const HISTORY_DAYS = 30;
const PRUNE_EVERY_MS = 3_600_000;

export interface StartResult {
  /** `ok` = the action is already over; `running` = the engine waits for `finishRun`. */
  status: "ok" | "running";
  taskId?: string;
  processRef?: string;
}

export interface ActionExecutor {
  /** True when the action must happen inside the same transaction as the run (cards). */
  atomic: boolean;
  /** True when a previous run of the job is still open, judged from the real thing (R6). */
  isBusy?(job: ScheduledJob): boolean;
  start(job: ScheduledJob, run: ScheduledRun, now: Date): StartResult;
  /** Stops what the run started. The engine has already written the run's final state (R13, R25). */
  stop?(job: ScheduledJob, run: ScheduledRun): void;
  /**
   * A brake is in force for this job right now (R8, R27): why, or null. A recurring
   * occurrence it stops is `skipped` and the next one starts at its own time; an
   * `at` occurrence waits up to 12 hours. A person's «run now» never asks.
   */
  held?(job: ScheduledJob, now: Date): string | null;
  /** Called at every tick, before the occurrences are taken: reconciles open runs with the real thing and applies limits (R12, R13). */
  sweep?(now: Date): void;
}

export type Executors = Partial<Record<JobAction["kind"], ActionExecutor>>;

export interface TickResult { created: string[]; skipped: string[]; started: string[] }

export interface EngineOptions {
  executors: Executors;
  now?: () => Date;
  /** The user's zone right now, for schedules saved as `local`. Default: `deviceTimeZone()`. */
  resolveLocal?: () => string;
  /** Cap on command and agent runs open at once (R10). */
  maxConcurrent?: () => number;
  /** Called at the end of every tick: delivery of finished runs and failure alerts hang here (R22 to R24). */
  onTick?: (instant: Date) => void;
}

export const FAIL_STALE_STARTING_SQL = `UPDATE scheduled_job_runs SET status = 'failed_to_start', finished_at = ?, reason = 'Never started.'
  WHERE status = 'starting' AND ${OPEN_RUNS} AND process_ref IS NULL AND task_id IS NULL AND started_at < ?`;
/** A workflow with no step in flight holds no slot: it waits for the person, maybe for days. */
const HOLDS_A_SLOT = "(workflow_json IS NULL OR json_extract(action_json, '$.kind') != 'workflow')";
export const IN_FLIGHT_COUNT_SQL = `SELECT COUNT(*) AS n FROM scheduled_job_runs WHERE status IN ('starting','running') AND ${OPEN_RUNS} AND ${HOLDS_A_SLOT}`;

export function createScheduleEngine(db: Database, options: EngineOptions) {
  const now = options.now ?? (() => new Date());
  const resolveLocal = options.resolveLocal ?? deviceTimeZone;
  const maxConcurrent = options.maxConcurrent ?? (() => DEFAULT_MAX_CONCURRENT);
  let startsPaused = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  /** Only the primary decides; `start` wires the real question, until then every tick may run (tests, boot). */
  let active: () => boolean = () => true;
  let lastPruneAt = 0;

  const readJob = (id: string) => {
    const row = db.query("SELECT * FROM scheduled_jobs WHERE id = ?").get(id) as ScheduledJobRow | null;
    return row ? parseJob(row) : null;
  };

  function lastTickAt(): Date | null {
    const row = db.query("SELECT last_tick_at FROM scheduled_engine_state WHERE id = 1").get() as { last_tick_at: string | null } | null;
    return row?.last_tick_at ? new Date(row.last_tick_at) : null;
  }

  function writeHeartbeat(at: Date) {
    db.prepare("INSERT INTO scheduled_engine_state (id, last_tick_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET last_tick_at = excluded.last_tick_at").run(at.toISOString());
  }

  function insertRun(job: ScheduledJob, key: string, scheduledFor: Date, status: RunStatus, extra: { cause?: MissedCause | "overlap" | null; reason?: string | null; missed?: number }, at: Date): ScheduledRun | null {
    const id = crypto.randomUUID();
    const finished = status === "pending" ? null : at.toISOString();
    const changed = db.prepare(`INSERT INTO scheduled_job_runs (id, job_id, occurrence_key, scheduled_for, status, cause, reason, missed_count, created_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(job_id, occurrence_key) DO NOTHING`)
      .run(id, job.id, key, scheduledFor.toISOString(), status, extra.cause ?? null, extra.reason ?? null, extra.missed ?? 0, at.toISOString(), finished).changes;
    if (changed !== 1) return null;
    return parseRun(db.query("SELECT * FROM scheduled_job_runs WHERE id = ?").get(id) as RunRow);
  }

  function awaitingOwner(jobId: string): boolean {
    return (db.query("SELECT awaiting_owner FROM scheduled_jobs WHERE id = ?").get(jobId) as { awaiting_owner: number } | null)?.awaiting_owner === 1;
  }

  /** The runs of this job that are still open. */
  function hasOpenRun(jobId: string): boolean {
    // `INDEXED BY`: by `job_id` alone a job with no open run reads its whole history (DBSLOW-10).
    return db.query(`SELECT 1 FROM scheduled_job_runs INDEXED BY scheduled_job_runs_open WHERE job_id = ? AND ${OPEN_RUNS} LIMIT 1`).get(jobId) !== null;
  }

  function finish(runId: string, status: RunStatus, at: Date, reason?: string | null) {
    db.prepare("UPDATE scheduled_job_runs SET status = ?, finished_at = ?, reason = COALESCE(?, reason) WHERE id = ?")
      .run(status, at.toISOString(), reason ?? null, runId);
  }

  /** pending to starting to the action. Returns the task id a card action created. */
  function launch(run: ScheduledRun, at: Date): StartResult | null {
    // The one place two engines on the same file are told apart: only the one that changes the row launches.
    const claimed = db.prepare("UPDATE scheduled_job_runs SET status = 'starting', started_at = ? WHERE id = ? AND status = 'pending'").run(at.toISOString(), run.id).changes;
    if (claimed !== 1) return null;
    const job = readJob(run.jobId);
    const executor = job ? options.executors[job.action.kind] : undefined;
    if (job && (job.deletedAt || (!job.enabled && job.schedule.kind !== "at"))) {
      finish(run.id, "cancelled", at, "The job was turned off or deleted before the run started.");
      return null;
    }
    // R32: a shadow job never launches, a manual run included.
    if (job?.shadow) {
      finish(run.id, "cancelled", at, "The job is in shadow mode: it only records what it would run.");
      return null;
    }
    // R26: with `ask`, a job made without the person waits for them; no door, a manual run included, starts it before that.
    if (job && awaitingOwner(job.id)) {
      finish(run.id, "cancelled", at, "The job waits for the owner to turn it on.");
      return null;
    }
    if (!job || !executor) {
      finish(run.id, "failed_to_start", at, job ? `No executor for action ${job.action.kind}.` : "The job is gone.");
      return null;
    }
    try {
      // The action is written on the run: whoever rewrites the job later does not change a round already started.
      db.prepare("UPDATE scheduled_job_runs SET action_json = ? WHERE id = ?").run(JSON.stringify(job.action), run.id);
      const result = executor.start(job, { ...run, status: "starting", action: job.action }, at);
      if (result.status === "ok") {
        db.prepare("UPDATE scheduled_job_runs SET status = 'ok', finished_at = ?, task_id = ?, process_ref = ? WHERE id = ?")
          .run(at.toISOString(), result.taskId ?? null, result.processRef ?? null, run.id);
      } else {
        db.prepare("UPDATE scheduled_job_runs SET status = 'running', task_id = ?, process_ref = ? WHERE id = ?")
          .run(result.taskId ?? null, result.processRef ?? null, run.id);
      }
      return result;
    } catch (error) {
      finish(run.id, "failed_to_start", at, error instanceof Error ? error.message : String(error));
      return null;
    }
  }

  function windowMs(job: ScheduledJob): number | null {
    if (job.policy.windowMs !== undefined) return job.policy.windowMs;
    if (job.action.kind === "card") return null;
    return job.schedule.kind === "at" ? AT_WINDOW_MS : COMMAND_WINDOW_MS;
  }

  /** Every occurrence from `first` up to `instant`, oldest first, with the repeated wall times already dropped. */
  function dueOccurrences(schedule: JobSchedule, first: Date, instant: Date): { list: Date[]; truncated: boolean } {
    if (schedule.kind === "at") return { list: [first], truncated: false };
    const list: Date[] = [];
    if (schedule.kind === "every") {
      const step = schedule.minutes * 60_000;
      const count = Math.floor((instant.getTime() - first.getTime()) / step) + 1;
      for (let i = 0; i < Math.min(count, MAX_COUNTED_OCCURRENCES); i++) list.push(new Date(first.getTime() + i * step));
      return { list, truncated: count > MAX_COUNTED_OCCURRENCES };
    }
    let cursor: Date | null = first;
    while (cursor && cursor.getTime() <= instant.getTime() && list.length < MAX_COUNTED_OCCURRENCES) {
      if (!isRepeatedWallTime(schedule.tz, cursor, resolveLocal)) list.push(cursor);
      cursor = nextOccurrence(schedule, cursor, resolveLocal);
    }
    return { list, truncated: cursor !== null && cursor.getTime() <= instant.getTime() };
  }

  /** The slot after `instant`, always strictly in the future and never counted from the start of the run. */
  function slotAfter(schedule: JobSchedule, scheduledFor: Date, instant: Date): Date | null {
    if (schedule.kind === "every") {
      const step = schedule.minutes * 60_000;
      return new Date(scheduledFor.getTime() + step * (Math.floor((instant.getTime() - scheduledFor.getTime()) / step) + 1));
    }
    return nextOccurrence(schedule, instant, resolveLocal);
  }

  function processDue(jobId: string, instant: Date, previousTick: Date | null, out: TickResult) {
    db.transaction(() => {
      const job = readJob(jobId);
      if (!job || !job.enabled || job.deletedAt || !job.nextRunAt || job.nextRunAt.getTime() > instant.getTime()) return;
      const executor = options.executors[job.action.kind];
      const first = job.nextRunAt;
      const { list, truncated } = dueOccurrences(job.schedule, first, instant);
      if (job.shadow) {
        // R32: the occurrences are counted and written down, nothing is launched and no run row exists.
        recordWouldRun(db, job.id, list, instant);
        const following = job.schedule.kind === "at" ? null : slotAfter(job.schedule, first, instant);
        db.prepare("UPDATE scheduled_jobs SET next_run_at = ?, next_run_zone = ?, enabled = ?, updated_at = ? WHERE id = ?")
          .run(following ? following.toISOString() : null, zoneUsedBy(job.schedule, resolveLocal), job.schedule.kind === "at" ? 0 : 1, instant.toISOString(), job.id);
        return;
      }
      const cause: MissedCause = !previousTick || instant.getTime() - previousTick.getTime() > 2 * TICK_INTERVAL_MS ? "down" : "stall";

      // Which occurrence runs. The others are lost and counted, never replayed.
      let chosen: Date | null = null;
      let lost = list.slice();
      if (list.length) {
        const limit = windowMs(job);
        if (job.schedule.kind === "cron" && job.action.kind !== "card") {
          const last = list[list.length - 1];
          if (instant.getTime() - last.getTime() <= (limit ?? Infinity)) { chosen = last; lost = list.slice(0, -1); }
        } else if (job.schedule.kind === "at" && job.action.kind !== "card") {
          const never = db.query("SELECT 1 FROM scheduled_job_runs WHERE job_id = ? AND status NOT IN ('missed','skipped') LIMIT 1").get(job.id) === null;
          if (never && instant.getTime() - list[0].getTime() <= (limit ?? Infinity)) { chosen = list[0]; lost = []; }
        } else { chosen = list[0]; lost = list.slice(1); }
      }

      // A command or agent that is still running makes an `every` job wait: it restarts when the run ends.
      const busy = chosen ? hasOpenRun(job.id) || (executor?.isBusy?.(job) ?? false) : false;
      if (busy && job.schedule.kind === "every" && job.action.kind !== "card") return;

      const lostCount = lost.length + (truncated ? 1 : 0);
      if (lostCount > 0) {
        insertRun(job, `missed:${lost[0]?.toISOString() ?? first.toISOString()}`, lost[0] ?? first, "missed", { cause: busy ? "overlap" : cause, missed: lostCount }, instant);
      }
      if (chosen) {
        if (busy) {
          insertRun(job, chosen.toISOString(), chosen, "skipped", { cause: "overlap", reason: job.action.kind === "card" ? "La card precedente è ancora aperta." : "Il giro precedente è ancora in corso." }, instant);
          out.skipped.push(job.id);
        } else {
          const run = insertRun(job, chosen.toISOString(), chosen, "pending", {}, instant);
          if (run && executor?.atomic) {
            const result = launch(run, instant);
            if (result?.taskId) out.created.push(result.taskId);
          }
        }
      }
      const next = job.schedule.kind === "at" ? null : slotAfter(job.schedule, first, instant);
      db.prepare("UPDATE scheduled_jobs SET next_run_at = ?, next_run_zone = ?, enabled = ?, updated_at = ? WHERE id = ?")
        .run(next ? next.toISOString() : null, zoneUsedBy(job.schedule, resolveLocal), job.schedule.kind === "at" ? 0 : job.enabled ? 1 : 0, instant.toISOString(), job.id);
    }).immediate();
  }

  /** Calendar day of an instant in a zone, as YYYY-MM-DD. */
  const dayIn = (at: Date, zone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);

  /**
   * The occurrence to store after the zone changed, with one run per calendar day
   * of the new zone for crons that run at most once a day: a day already served
   * there is not served twice (Rome to London would fire 19:20Z and again 20:20Z),
   * and a day whose stored occurrence has not run yet is not lost (Rome to Dubai
   * in the evening). A cron that runs several times a day keeps every slot.
   */
  function rebaseLocalOccurrence(jobId: string, schedule: JobSchedule, zone: string, instant: Date, storedNext: Date): Date | null {
    let next = nextOccurrence(schedule, instant, resolveLocal);
    if (!next) return null;
    const probe = [next];
    for (let i = 0; i < 2; i++) { const more = nextOccurrence(schedule, probe[probe.length - 1]!, resolveLocal); if (!more) break; probe.push(more); }
    const severalPerDay = probe.some((at, i) => i > 0 && dayIn(at, zone) === dayIn(probe[i - 1]!, zone));
    if (severalPerDay) return next;
    const served = db.query(`SELECT MAX(scheduled_for) AS at FROM scheduled_job_runs
      WHERE job_id = ? AND status != 'missed' AND occurrence_key NOT LIKE 'manual:%'`).get(jobId) as { at: string | null } | null;
    const lastServedDay = served?.at ? dayIn(new Date(served.at), zone) : null;
    for (let guard = 0; next && lastServedDay && dayIn(next, zone) === lastServedDay && guard < 3; guard++) {
      next = nextOccurrence(schedule, next, resolveLocal);
    }
    // The stored occurrence still falls on a day of the new zone that has not run and the new one skips it: keep it.
    const storedDay = dayIn(storedNext, zone);
    if (next && storedDay !== lastServedDay && dayIn(next, zone) > storedDay) return storedNext;
    return next;
  }

  /**
   * A `local` cron follows the user, but `next_run_at` is an instant fixed when it
   * was calculated. When the zone resolved now differs from the one saved next to
   * it (the user changed zone, or the device did), the occurrence is calculated
   * again from now in the new zone: otherwise the first run after a trip still
   * fires at the old wall clock. A job already due is left alone: it fires, and
   * the occurrence after it is counted in the new zone. A row with no saved zone
   * (written before the column) just adopts the current one.
   */
  function recalculateLocalCrons(instant: Date) {
    const rows = db.query(`SELECT id, schedule_json, next_run_zone, next_run_at FROM scheduled_jobs
      WHERE enabled = 1 AND deleted_at IS NULL AND next_run_at > ? AND json_extract(schedule_json, '$.kind') = 'cron'`)
      .all(instant.toISOString()) as { id: string; schedule_json: string; next_run_zone: string | null; next_run_at: string }[];
    for (const row of rows) {
      try {
        const schedule = JSON.parse(row.schedule_json) as JobSchedule;
        const zone = zoneUsedBy(schedule, resolveLocal);
        if (!zone || zone === row.next_run_zone) continue;
        // Not the zone it was calculated in, and not known: only the label moves.
        const next = row.next_run_zone === null ? null : rebaseLocalOccurrence(row.id, schedule, zone, instant, new Date(row.next_run_at));
        db.prepare("UPDATE scheduled_jobs SET next_run_at = COALESCE(?, next_run_at), next_run_zone = ?, updated_at = ? WHERE id = ?")
          .run(next ? next.toISOString() : null, zone, instant.toISOString(), row.id);
      } catch (error) {
        console.warn("[schedule] could not recalculate a local schedule", row.id, error);
      }
    }
  }

  /** `starting` rows that never got a process or a turn within the grace do not block the next occurrences. */
  function failStaleStarting(instant: Date) {
    db.prepare(FAIL_STALE_STARTING_SQL)
      .run(instant.toISOString(), new Date(instant.getTime() - STARTING_GRACE_MS).toISOString());
  }

  /** Rows `pending` (taken by this or another engine, not launched yet) move on at every tick, within the cap. */
  function advancePending(instant: Date, out: TickResult) {
    const pending = db.query(`SELECT * FROM scheduled_job_runs WHERE status = 'pending' AND ${OPEN_RUNS} ORDER BY scheduled_for, id`).all() as RunRow[];
    let open = (db.query(`SELECT COUNT(*) AS n FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id
      WHERE r.status IN ('starting','running') AND r.${OPEN_RUNS} AND json_extract(j.action_json, '$.kind') = 'command'`).get() as { n: number }).n;
    const cap = maxConcurrent();
    for (const row of pending) {
      const job = readJob(row.job_id);
      const reason = job && !row.occurrence_key.startsWith("manual:") ? options.executors[job.action.kind]?.held?.(job, instant) ?? null : null;
      if (job && reason) {
        // R8: a recurring occurrence is not replayed later (a 7:30 brief does not start at 11); an `at` waits for the brake up to 12 hours.
        const waited = instant.getTime() - new Date(row.scheduled_for).getTime();
        if (job.schedule.kind === "at" && waited <= AT_AGENT_BRAKE_WAIT_MS) continue;
        db.prepare("UPDATE scheduled_job_runs SET status = 'skipped', cause = 'provider', reason = ?, finished_at = ? WHERE id = ? AND status = 'pending'")
          .run(reason, instant.toISOString(), row.id);
        out.skipped.push(job.id);
        continue;
      }
      if (job && job.action.kind === "command") {
        if (open >= cap) continue;
        open += 1;
      }
      const result = launch(parseRun(row), instant);
      if (result?.taskId) out.created.push(result.taskId);
      if (result) out.started.push(row.id);
    }
  }

  /** Each executor reconciles its open runs. One that throws must not hold the others back. */
  function sweepExecutors(instant: Date) {
    for (const executor of Object.values(options.executors)) {
      try { executor?.sweep?.(instant); } catch (error) { console.warn("[schedule] sweep failed:", error); }
    }
  }

  /** R14: closed runs older than the history window go, at most once an hour. */
  function pruneHistory(instant: Date) {
    if (instant.getTime() - lastPruneAt < PRUNE_EVERY_MS) return;
    lastPruneAt = instant.getTime();
    db.prepare("DELETE FROM scheduled_job_runs WHERE finished_at IS NOT NULL AND finished_at < ?")
      .run(new Date(instant.getTime() - HISTORY_DAYS * 86_400_000).toISOString());
    db.prepare("DELETE FROM scheduled_shadow_runs WHERE created_at < ?")
      .run(new Date(instant.getTime() - HISTORY_DAYS * 86_400_000).toISOString());
  }

  function tick(): TickResult {
    const out: TickResult = { created: [], skipped: [], started: [] };
    // Every caller asks the role, not only the timer: a run that closes calls tick too.
    if (startsPaused || !active()) return out;
    const instant = now();
    const previousTick = lastTickAt();
    writeHeartbeat(instant);
    failStaleStarting(instant);
    sweepExecutors(instant);
    pruneHistory(instant);
    recalculateLocalCrons(instant);
    const due = db.query("SELECT id FROM scheduled_jobs WHERE enabled = 1 AND deleted_at IS NULL AND next_run_at <= ? ORDER BY next_run_at, id")
      .all(instant.toISOString()) as { id: string }[];
    for (const { id } of due) {
      try {
        processDue(id, instant, previousTick, out);
      } catch (error) {
        // A job with broken data must not hold the others back: it is switched off and the failure is recorded.
        db.prepare("UPDATE scheduled_jobs SET enabled = 0, next_run_at = NULL, updated_at = ? WHERE id = ?").run(instant.toISOString(), id);
        console.error("[schedule] job switched off after an error", id, error);
      }
    }
    advancePending(instant, out);
    try { options.onTick?.(instant); } catch (error) { console.warn("[schedule] after-tick hook failed:", error); }
    return out;
  }

  /** Closes a run the action reported over. A job that was waiting on it restarts right away (R9). */
  function finishRun(runId: string, status: Extract<RunStatus, "ok" | "error" | "timeout" | "cancelled" | "interrupted">, reason?: string): TickResult {
    db.prepare("UPDATE scheduled_job_runs SET status = ?, finished_at = ?, reason = COALESCE(?, reason) WHERE id = ? AND status IN ('starting','running')")
      .run(status, now().toISOString(), reason ?? null, runId);
    return tick();
  }

  /** A run still open, closed as `status` only if nobody closed it first. True when this call closed it. */
  function closeIfOpen(runId: string, status: RunStatus, reason: string | null, extra: { exitCode?: number | null; stdoutTail?: string; stderrTail?: string } = {}): boolean {
    // A workflow step that ended well hands over to the next: the run stays open.
    if (advanceWorkflow(db, runId, status, extra.stdoutTail ?? null)) return true;
    return db.prepare(`UPDATE scheduled_job_runs SET status = ?, finished_at = ?, reason = COALESCE(?, reason),
      exit_code = COALESCE(?, exit_code), stdout_tail = COALESCE(?, stdout_tail), stderr_tail = COALESCE(?, stderr_tail)
      WHERE id = ? AND status IN ('pending','starting','running')`)
      .run(status, now().toISOString(), reason, extra.exitCode ?? null, extra.stdoutTail ?? null, extra.stderrTail ?? null, runId).changes === 1;
  }

  /** R25: a job that is deleted or cancelled stops the run in flight: `cancelled` first, then the process, and nothing is delivered. */
  function cancelOpenRuns(jobId: string, reason: string): number {
    const job = readJob(jobId);
    const open = db.query(`SELECT * FROM scheduled_job_runs INDEXED BY scheduled_job_runs_open WHERE job_id = ? AND ${OPEN_RUNS}`).all(jobId) as RunRow[];
    let cancelled = 0;
    for (const row of open) {
      if (!closeIfOpen(row.id, "cancelled", reason)) continue;
      cancelled++;
      if (job) try { options.executors[job.action.kind]?.stop?.(job, parseRun(row)); } catch (error) { console.warn("[schedule] stop failed:", error); }
    }
    return cancelled;
  }

  /** R5: `run now` has its own key and never moves `next_run_at`. */
  function runNow(jobId: string): ScheduledRun | null {
    const job = readJob(jobId);
    if (!job || job.deletedAt || job.shadow || awaitingOwner(jobId) || hasOpenWorkflowRound(db, jobId)) return null;
    const at = now();
    const run = insertRun(job, `manual:${crypto.randomUUID()}`, at, "pending", {}, at);
    if (!run) return null;
    tick();
    return parseRun(db.query("SELECT * FROM scheduled_job_runs WHERE id = ?").get(run.id) as RunRow);
  }

  /** Runs that hold a slot: what a shutdown or a planned restart has to wait for (R28). */
  /** The runs that hold a slot, one by one: what a primary switch waits for or parks. */
  function inFlightRuns(): Array<{ runId: string; jobId: string }> {
    return (db.query(`SELECT id, job_id FROM scheduled_job_runs WHERE status IN ('starting','running') AND ${HOLDS_A_SLOT} ORDER BY id`).all() as { id: string; job_id: string }[])
      .map((r) => ({ runId: r.id, jobId: r.job_id }));
  }

  function inFlight(): number {
    return (db.query(IN_FLIGHT_COUNT_SQL).get() as { n: number }).n;
  }

  return {
    tick,
    finishRun,
    closeIfOpen,
    cancelOpenRuns,
    runNow,
    inFlight,
    inFlightRuns,
    /** R28: no occurrence starts while paused. Shutdown calls it before anything else. */
    pauseStarts() { startsPaused = true; },
    resumeStarts() { startsPaused = false; },
    isPaused: () => startsPaused,
    /** Starts the 15 s timer. `active` is asked at every beat: only the primary server decides. */
    start(isActive: () => boolean, onResult?: (result: TickResult) => void) {
      if (timer) return timer;
      active = isActive;
      timer = setInterval(() => {
        if (!active()) return;
        try { onResult?.(tick()); } catch (error) { console.warn("[scheduled-jobs] tick failed:", error); }
      }, TICK_INTERVAL_MS);
      return timer;
    },
    /** Stops the timer and the starts. First thing in the shutdown (R3). */
    stop() {
      startsPaused = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
