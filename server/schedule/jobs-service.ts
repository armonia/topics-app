/**
 * The door of scheduled jobs for the API (rule R25): create, change, delete,
 * run now, postpone, history. It validates; the engine decides when to run.
 *
 * Two rules from a failure of the old engine are enforced here and tested:
 * changing or postponing a recurring job never changes its kind, and nothing
 * here archives a recurring job on its own. A job leaves only through `remove`.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { listWouldRun } from "./shadow";
import { hasOpenWorkflowRound } from "./workflow-state";
import type { Database } from "bun:sqlite";
import { isSpentOneTime, firstOccurrence, nextOccurrence, ScheduleError, validateSchedule, zoneUsedBy, type JobSchedule } from "../../shared/schedule";
import { normalizeCommandAction } from "./command-spec";
import { normalizeAgentAction, type KnownAgentChoices } from "./agent-action";
import { normalizeWorkflowAction } from "./workflow";
import { workflowStateOf } from "./workflow-state";
import type { WorkflowAsk, WorkflowStepView } from "../../shared/automation-workflow";
import { deviceTimeZone } from "../lib/device-time-zone";
import { startRecord, UNJUDGED_START, verdictAllows, type StartSubject, type StartVerdict } from "./unsigned-start";
import { parseJob, parseRun, type ScheduledJob, type JobAction, type JobPolicy, type RunRow, type ScheduledJobRow } from "./store";

export class JobsError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const NAME_MAX = 120;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 500;

export interface JobsEngine {
  runNow(jobId: string): { id: string; status: string } | null;
  cancelOpenRuns(jobId: string, reason: string): number;
}

export interface JobsServiceOptions {
  engine: JobsEngine;
  /** A job was made, changed, postponed, deleted or run by hand: the chats it keeps read it again (BGVIS-11). Never throws into a write. */
  onChanged?: () => void;
  now?: () => Date;
  /** The user's zone right now, for schedules saved as `local`. Default: `deviceTimeZone()`. */
  resolveLocal?: () => string;
  /** The directory of a project, or null when it does not exist. */
  projectPath: (projectId: string) => string | null;
  /** `ask`: a job made without the person is born paused. `auto`: it starts as asked, with a delivery too (R26). Default `ask`. */
  agentJobMode?: () => "ask" | "auto";
  /** Called once for a job made or rewritten without the person that was put in pause, so they are told. */
  onPausedByAgent?: (job: { id: string; name: string }) => void;
  /** Called when the jobs switched on without the person reach `AGENT_JOBS_ON_LIMIT`, or one more is held by it. */
  onAgentLimit?: (limit: number) => void;
  /** Ids an agent job may name (registry agents, known models); absent = any value is accepted. Unknown id = 400 with the name. */
  knownChoices?: KnownAgentChoices;
  /** Called when a job is turned off or deleted, so its last chat can be archived (R20). */
  onTurnedOff?: (job: ScheduledJob) => void;
  /** The person's answer to a workflow step (`workflow.ts`); false when that step is not waiting any more. */
  workflow?: { approve(jobId: string, runId: string, step: number): boolean; reject(jobId: string, runId: string): boolean };
}

/** Who may take a job out of shadow mode: the person, or the declared cutover. Agents are not on the list. */
export const HANDOVER_ACTORS = ["user", "cutover"];
/** The creator name an agent's tool writes (`agent:<session>`); the people and the importer write anything else. */
export const AGENT_CREATOR_PREFIX = "agent:";
/** Off by the person's own hand, or brought over paused from another scheduler: nobody is waiting on those. */
const OWN_CREATORS = ["user", "importer"];

/** How many jobs started without the person may be on at once, in the whole installation (PERSON-SIG-16). */
export const AGENT_JOBS_ON_LIMIT = 20;
const PERSON_AUTHOR = "user";

/** True when a run's outcome goes nowhere or to the owner's own destination: every other one waits for the person. */
export function reachesOnlyOwner(deliver: unknown): boolean {
  return deliver === undefined || deliver === null || (typeof deliver === "object" && (deliver as { to?: unknown }).to === "owner");
}

export interface CreateInput {
  id?: unknown; name?: unknown; projectId?: unknown; schedule?: unknown; action?: unknown;
  deliver?: unknown; policy?: unknown; enabled?: unknown; createdBy?: unknown; shadow?: unknown; handoverReason?: unknown; handoverBy?: unknown;
}
/**
 * What the route knows about who is asking. Kept out of the body on purpose: a caller must not be able to write it.
 * `signed: false` = the request did not carry the person's signature, whatever name `createdBy` declares.
 * `author`: who the request is from, read off its credential and its interface mark; it wins over `createdBy`.
 * `start`: without the signature, the judgement of what would start (PERMPOL-08); absent or about another action, nothing starts.
 */
export interface CreateCaller { signed: boolean; start?: StartVerdict; author?: string }
export type UpdateInput = Omit<CreateInput, "id" | "createdBy">;
export interface PostponeInput { until?: unknown; minutes?: unknown }

export interface ScheduledJobView {
  id: string; name: string; projectId: string | null; schedule: JobSchedule; action: JobAction; deliver: unknown;
  policy: JobPolicy; enabled: boolean; shadow: boolean; nextRunAt: string | null; createdBy: string; createdAt: string; updatedAt: string;
  /** Never switched on since it was made, and only the person can do it: the view lists these first (SCHED-15). */
  waitsForSwitchOn: boolean;
  /** Names what the job says now (name, action, schedule, project, delivery): who switches it on sends it back, so the signature covers it. */
  contentDigest: string;
  lastRun: RunView | null;
  /** The step an open workflow run is stopped on, waiting for the person. */
  asks: WorkflowAsk | null;
  /** In a list only: the last 24 hours, newest first. One entry per outcome and quarter of an hour, `n` rounds in it (absent: one). */
  day?: Array<{ at: number; outcome: "ok" | "error" | "skipped"; n?: number }>;
}
export interface RunView {
  id: string; jobId: string; occurrenceKey: string; scheduledFor: string; status: string; cause: string | null; reason: string | null;
  missedCount: number; processRef: string | null; startedAt: string | null; finishedAt: string | null;
  exitCode: number | null; stdout: string | null; stderr: string | null;
  /** What happened to the outcome outside the app (R22/R23); null while nothing was recorded for this run. */
  delivery: { state: string; detail: string | null } | null;
  /** A workflow run's steps and where each stands. */
  steps?: WorkflowStepView[];
}

const kindOf = (schedule: JobSchedule) => schedule.kind === "at" ? "at" : "recurring";

function policyOf(value: unknown): JobPolicy {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) throw new JobsError("policy must be an object.");
  const input = value as Record<string, unknown>;
  const policy: JobPolicy = {};
  if (input.windowMs !== undefined) {
    if (typeof input.windowMs !== "number" || !Number.isFinite(input.windowMs) || input.windowMs < 0) throw new JobsError("policy.windowMs must be a number of milliseconds.");
    policy.windowMs = input.windowMs;
  }
  if (input.repeatable !== undefined) {
    if (typeof input.repeatable !== "boolean") throw new JobsError("policy.repeatable must be true or false.");
    policy.repeatable = input.repeatable;
  }
  return policy;
}

export function createJobsService(db: Database, options: JobsServiceOptions) {
  const now = options.now ?? (() => new Date());
  const resolveLocal = options.resolveLocal ?? deviceTimeZone;

  const read = (id: string) => db.query("SELECT * FROM scheduled_jobs WHERE id = ?").get(id) as ScheduledJobRow | null;
  const live = (id: string) => {
    const row = read(id);
    if (!row || row.deleted_at) throw new JobsError("Job not found.", 404);
    return row;
  };
  const lastRunOf = (id: string) => db.query("SELECT * FROM scheduled_job_runs WHERE job_id = ? AND status != 'missed' ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id) as RunRow | null;

  // The register keys a run's delivery on the run id.
  const deliveryOf = (runId: string) => db.query("SELECT state, detail FROM deliveries WHERE key = ?").get(runId) as { state: string; detail: string | null } | null;

  function stepsOf(row: RunRow): { steps?: WorkflowStepView[] } {
    const state = workflowStateOf(row.workflow_json);
    return state ? { steps: state.steps.map(({ title, ask, state: at, note }) => ({ title, ask, state: at, note })) } : {};
  }

  /** Read from the open runs, not the newest one: a later occurrence skipped as overlapping must not hide the wait. */
  function asksOf(jobId: string): WorkflowAsk | null {
    const rows = db.query("SELECT id, workflow_json FROM scheduled_job_runs INDEXED BY scheduled_job_runs_open WHERE job_id = ? AND status IN ('pending','starting','running')")
      .all(jobId) as { id: string; workflow_json: string | null }[];
    for (const row of rows) {
      const state = workflowStateOf(row.workflow_json);
      const step = state?.steps[state.at];
      if (state && step?.state === "asking") return { runId: row.id, step: state.at, title: step.title };
    }
    return null;
  }

  function runView(row: RunRow): RunView {
    const run = parseRun(row);
    return {
      id: run.id, jobId: run.jobId, occurrenceKey: run.occurrenceKey, scheduledFor: run.scheduledFor.toISOString(), status: run.status,
      cause: run.cause, reason: run.reason, missedCount: run.missedCount, processRef: run.processRef,
      startedAt: row.started_at, finishedAt: row.finished_at, exitCode: row.exit_code ?? null, stdout: row.stdout_tail ?? null, stderr: row.stderr_tail ?? null,
      delivery: deliveryOf(run.id),
      ...stepsOf(row),
    };
  }

  function view(row: ScheduledJobRow): ScheduledJobView {
    const job = parseJob(row);
    const last = lastRunOf(row.id);
    // An unsigned HTTP create is born off without `awaiting_owner`, under whatever name the tool writes. A job never
    // switched on has no next occurrence and no run; one whose single instant is gone cannot be switched on any more.
    const bornOff = !job.enabled && !last && row.next_run_at === null && !OWN_CREATORS.includes(row.created_by);
    const spent = isSpentOneTime(job.schedule, now());
    return {
      id: job.id, name: job.name, projectId: job.projectId, schedule: job.schedule, action: job.action,
      deliver: row.deliver_json ? JSON.parse(row.deliver_json) : null, policy: job.policy, enabled: job.enabled, shadow: job.shadow,
      nextRunAt: row.next_run_at, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at,
      lastRun: last ? runView(last) : null,
      asks: asksOf(row.id),
      contentDigest: createHash("sha256").update(JSON.stringify([row.name, row.action_json, row.schedule_json, row.project_id, row.deliver_json])).digest("hex"),
      waitsForSwitchOn: !job.shadow && !spent && (row.awaiting_owner === 1 || bornOff),
    };
  }

  function parseSchedule(value: unknown, onlyFuture: boolean): JobSchedule {
    try { return validateSchedule(value, { now: now(), rejectPast: onlyFuture, resolveLocal }); }
    catch (error) { throw error instanceof ScheduleError ? new JobsError(error.message) : error; }
  }

  function parseAction(value: unknown): JobAction {
    const kind = (value as { kind?: unknown } | null)?.kind;
    if (kind !== "command" && kind !== "agent" && kind !== "workflow") throw new JobsError("A job runs an agent, a command or a workflow.");
    try {
      if (kind === "workflow") return normalizeWorkflowAction(value, options.knownChoices);
      return kind === "agent" ? normalizeAgentAction(value, options.knownChoices) : normalizeCommandAction(value);
    }
    catch (error) { throw error instanceof ScheduleError ? new JobsError(error.message) : error; }
  }

  function checkWhere(projectId: string | null, action: JobAction) {
    if (projectId && !options.projectPath(projectId)) throw new JobsError("Unknown project.");
    const commands = action.kind === "workflow" ? action.steps.map((step) => step.action) : [action];
    if (!projectId && commands.some((each) => each.kind === "command" && !each.cwd)) throw new JobsError("A command needs a directory (cwd) or a project.");
  }

  /** A hook that throws must not undo a change the database already holds. */
  function turnedOff(job: ScheduledJob): void {
    try { options.onTurnedOff?.(job); } catch (error) { console.warn("[schedule] turned-off hook failed:", error); }
  }

  function parseName(value: unknown): string {
    const name = typeof value === "string" ? value.trim() : "";
    if (!name) throw new JobsError("A job needs a name.");
    return name.slice(0, NAME_MAX);
  }

  const projectOf = (value: unknown): string | null => {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string") throw new JobsError("projectId must be text.");
    return value;
  };

  const shadowOf = (value: unknown, fallback: boolean): boolean => {
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") throw new JobsError("shadow must be true or false.");
    return value;
  };

  /** The deliver block is stored as given; the delivery track gives it its meaning. */
  const deliverOf = (value: unknown): string | null => {
    if (value === undefined || value === null) return null;
    if (typeof value !== "object" || Array.isArray(value)) throw new JobsError("deliver must be an object.");
    return JSON.stringify(value);
  };

  function dayOf(jobId: string): NonNullable<ScheduledJobView["day"]> {
    const since = new Date(now().getTime() - 86_400_000).toISOString();
    const runs = db.query("SELECT status, coalesce(started_at, created_at) AS at FROM scheduled_job_runs WHERE job_id = ? AND created_at >= ? AND status NOT IN ('pending', 'starting', 'running') ORDER BY created_at DESC LIMIT 1440")
      .all(jobId, since) as Array<{ status: string; at: string }>;
    // A job of every minute has 1440 rounds a day, and the list is read every few seconds: what is drawn is one cell an hour.
    const slots = new Map<string, { at: number; outcome: "ok" | "error" | "skipped"; n?: number }>();
    for (const run of runs) {
      const at = Date.parse(run.at);
      const outcome = run.status === "ok" ? "ok" : run.status === "skipped" || run.status === "would_run" ? "skipped" : "error";
      const key = `${outcome}${Math.floor(at / 900_000)}`;
      const slot = slots.get(key);
      if (slot) slot.n = (slot.n ?? 1) + 1; else slots.set(key, { at, outcome });
    }
    return [...slots.values()];
  }

  /** The owner's choice about the jobs agents make, read at every use: it holds from the next request. */
  const agentJobMode = () => options.agentJobMode?.() ?? "ask";

  const authorOf = (caller: CreateCaller) => caller.author ?? (caller.signed ? PERSON_AUTHOR : AGENT_CREATOR_PREFIX + "unknown");

  /** Jobs on now that started without the person, not counting `but`. */
  const startedByAgents = (but = "") => (db.query("SELECT COUNT(*) AS n FROM scheduled_jobs WHERE enabled = 1 AND deleted_at IS NULL AND unsigned_start IS NOT NULL AND id != ?").get(but) as { n: number }).n;
  const limitReached = () => {
    try { options.onAgentLimit?.(AGENT_JOBS_ON_LIMIT); } catch (error) { console.warn("[schedule] limit notice failed:", error); }
  };

  /** Would the job, after this change, send its outcome somewhere else than to the owner? */
  function sendsElsewhere(id: string, input: UpdateInput = {}): boolean {
    const stored = live(id).deliver_json;
    return !reachesOnlyOwner(input.deliver !== undefined ? input.deliver : stored ? JSON.parse(stored) : null);
  }

  const placed = (action: JobAction, projectId: string | null): StartSubject => ({ action, projectId, projectPath: projectId ? options.projectPath(projectId) : null });

  /** Does this change turn the job on: `enabled:true`, or taking a job that is on out of shadow mode, where it only recorded? */
  function switchesOn(id: string, input: UpdateInput): boolean {
    const current = parseJob(live(id));
    return input.enabled === true || (current.shadow && input.shadow === false && (input.enabled ?? current.enabled) === true);
  }

  /** What a request without the signature would start, or null when it starts nothing new: `create` without an id, a change with one. */
  function startWithoutPerson(input: UpdateInput, id?: string): StartSubject | null {
    const row = id === undefined ? null : live(id);
    const current = row && parseJob(row);
    const enabled = input.enabled ?? current?.enabled ?? true;
    if (enabled !== true || current?.action.kind === "card") return null;
    const action = current && input.action === undefined ? current.action : parseAction(input.action);
    const projectId = current && input.projectId === undefined ? current.projectId : projectOf(input.projectId);
    const schedule = current && input.schedule !== undefined ? parseSchedule(input.schedule, false) : current?.schedule;
    // Running at another time, or for real after a trial, is a start too.
    if (current?.enabled && !(current.shadow && input.shadow === false)
      && isDeepStrictEqual([action, projectId, schedule], [current.action, current.projectId, current.schedule])) return null;
    return placed(action, projectId);
  }

  /** The instant a postponed occurrence moves to, or why it cannot. */
  function postponedTo(id: string, input: PostponeInput): Date {
    const job = parseJob(live(id));
    if (!job.enabled || !job.nextRunAt) throw new JobsError("Only a job that is waiting for its next occurrence can be postponed.", 409);
    let until: Date;
    if (typeof input.minutes === "number" && Number.isFinite(input.minutes) && input.minutes > 0) until = new Date(job.nextRunAt.getTime() + input.minutes * 60_000);
    else if (typeof input.until === "string" && !Number.isNaN(Date.parse(input.until))) until = new Date(input.until);
    else throw new JobsError("Say `minutes` or `until`.");
    if (until.getTime() <= now().getTime()) throw new JobsError("The new time is in the past.");
    if (until.getTime() <= job.nextRunAt.getTime()) throw new JobsError("A postponed occurrence moves later, not earlier.");
    if (job.schedule.kind !== "at") {
      const following = nextOccurrence(job.schedule, job.nextRunAt, resolveLocal);
      if (following && until.getTime() > following.getTime()) throw new JobsError("An occurrence cannot be postponed past the one after it.");
    }
    return until;
  }

  /** What postponing changes in the schedule: the instant of a one-time job; null for a recurring one, whose schedule stays. */
  function postponement(id: string, input: PostponeInput): UpdateInput | null {
    const until = postponedTo(id, input);
    return parseJob(live(id)).schedule.kind === "at" ? { schedule: { kind: "at", at: until.toISOString() } } : null;
  }

  const service = {
    sendsElsewhere,
    /** The person switched it off and it is still off: only they switch it back on, or delete it. */
    switchedOffByPerson: (id: string): boolean => {
      const row = live(id);
      return !row.enabled && row.switched_off_by === PERSON_AUTHOR;
    },
    postponement,
    startWithoutPerson,
    switchesOn,

    list(filter: { projectId?: string } = {}): ScheduledJobView[] {
      const rows = filter.projectId
        ? db.query("SELECT * FROM scheduled_jobs WHERE deleted_at IS NULL AND project_id = ? ORDER BY created_at, id").all(filter.projectId)
        : db.query("SELECT * FROM scheduled_jobs WHERE deleted_at IS NULL ORDER BY created_at, id").all();
      return (rows as ScheduledJobRow[]).map((row) => ({ ...view(row), day: dayOf(row.id) }));
    },

    get(id: string): ScheduledJobView { return view(live(id)); },

    /** With an id and an initial state given, so an importer can bring jobs over as they were (R31). */
    create(input: CreateInput, caller: CreateCaller = { signed: true }): ScheduledJobView {
      const name = parseName(input.name);
      const asked = input.enabled === undefined ? true : input.enabled;
      if (typeof asked !== "boolean") throw new JobsError("enabled must be true or false.");
      let enabled: boolean = asked;
      const declared = typeof input.createdBy === "string" ? input.createdBy.trim().slice(0, 80) : "";
      const createdBy = caller.author ?? (declared || PERSON_AUTHOR);
      // R26: with `ask`, a job asked ON without the person is born in pause and waits for them; one asked off waits for nobody.
      // The missing signature decides, not only the name: `jarvis-channels` is an agent too. Not a security fence: an agent already has a shell.
      const byAgent = !caller.signed || createdBy.startsWith(AGENT_CREATOR_PREFIX);
      // The state the caller ASKED for decides about the past: a job an agent pauses still has to be a job that can run once turned on.
      const schedule = parseSchedule(input.schedule, asked);
      const action = parseAction(input.action);
      const projectId = projectOf(input.projectId);
      checkWhere(projectId, action);
      // PERMPOL-08: with `auto` too, only what the fixed refusals and the permission policy let through starts without the person.
      const judged = !caller.signed && verdictAllows(caller.start, { action, projectId }) ? caller.start : null;
      const waits = enabled && ((byAgent && (agentJobMode() === "ask" || action.kind === "workflow" || (!caller.signed && !judged)))
        || (!caller.signed && !reachesOnlyOwner(input.deliver)));
      const overLimit = enabled && !waits && !caller.signed && startedByAgents() >= AGENT_JOBS_ON_LIMIT;
      const pausedByAgent = waits || overLimit;
      if (pausedByAgent) enabled = false;
      const unsignedStart = caller.signed ? null : judged ? startRecord(judged) : UNJUDGED_START;
      let id: string;
      if (input.id === undefined) id = crypto.randomUUID();
      else if (typeof input.id === "string" && JOB_ID.test(input.id)) {
        id = input.id;
        const existing = read(id);
        // A trial (shadow) job that was deleted does not keep its id: the tombstone goes, with its runs (cascade).
        if (existing?.deleted_at && existing.shadow === 1) db.prepare("DELETE FROM scheduled_jobs WHERE id = ?").run(id);
        else if (existing) throw new JobsError("A job with this id already exists.", 409);
      } else throw new JobsError("The id is not valid.");
      const at = now();
      const next = enabled ? firstOccurrence(schedule, at, resolveLocal) : null;
      const deliver = deliverOf(input.deliver);
      const shadow = shadowOf(input.shadow, false);
      db.prepare(`INSERT INTO scheduled_jobs (id, name, project_id, schedule_json, action_json, deliver_json, deliver_since, policy_json, enabled, awaiting_owner, next_run_at, next_run_zone, created_by, created_at, updated_at, shadow, unsigned_start, switched_off_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, name, projectId, JSON.stringify(schedule), JSON.stringify(action), deliver, deliver ? at.toISOString() : null, JSON.stringify(policyOf(input.policy)),
          enabled ? 1 : 0, pausedByAgent ? 1 : 0, next?.toISOString() ?? null, next ? zoneUsedBy(schedule, resolveLocal) : null, createdBy, at.toISOString(), at.toISOString(), shadow ? 1 : 0, unsignedStart, asked ? null : authorOf(caller));
      // Held by the limit: one notice for all of them, not a row each.
      if (waits) options.onPausedByAgent?.({ id, name });
      if (overLimit || (enabled && !caller.signed && startedByAgents() >= AGENT_JOBS_ON_LIMIT)) limitReached();
      return view(read(id)!);
    },

    /** True when the change rewrites what an approved job runs, when, or where its result goes. */
    changesApproved(id: string, input: UpdateInput): boolean {
      const row = live(id);
      if (row.awaiting_owner) return false;
      const current = parseJob(row);
      const differs = (next: unknown, was: unknown) => !isDeepStrictEqual(next, was);
      return (input.schedule !== undefined && differs(parseSchedule(input.schedule, false), current.schedule))
        || (input.action !== undefined && differs(parseAction(input.action), current.action))
        || (input.projectId !== undefined && differs(projectOf(input.projectId), current.projectId))
        || (input.deliver !== undefined && differs(deliverOf(input.deliver), row.deliver_json));
    },

    /** A change never turns a recurring job into a one-time one or the other way, and never changes the kind of its action. */
    update(id: string, input: UpdateInput, caller: CreateCaller & { revokeApproval?: boolean } = { signed: true }): ScheduledJobView {
      const row = live(id);
      const current = parseJob(row);
      const name = input.name === undefined ? current.name : parseName(input.name);
      const schedule = input.schedule === undefined ? current.schedule : parseSchedule(input.schedule, false);
      if (kindOf(schedule) !== kindOf(current.schedule)) throw new JobsError("A job cannot change between recurring and one-time.");
      const action = input.action === undefined ? current.action : parseAction(input.action);
      if (action.kind !== current.action.kind) throw new JobsError("A job cannot change the kind of its action.");
      // A kept chat lives in its agent's workspace: moving the job to another agent would keep running in the old one.
      if (action.kind === "agent" && current.action.kind === "agent" && action.chatMode === "keep"
        && (action.agentId ?? "") !== (current.action.agentId ?? "")) {
        throw new JobsError("A job that keeps its chat cannot change agent: create a new job, or switch it to a fresh chat first.");
      }
      const projectId = input.projectId === undefined ? current.projectId : projectOf(input.projectId);
      checkWhere(projectId, action);
      // What this request starts, or rewrites, without the signature: judged (PERMPOL-08), or it waits for the person.
      const started = caller.signed ? null : startWithoutPerson(input, id);
      const judged = started && verdictAllows(caller.start, started) ? caller.start : null;
      const deliver = input.deliver === undefined ? row.deliver_json : deliverOf(input.deliver);
      const shadow = shadowOf(input.shadow, current.shadow);
      // A switch-on, or the end of a trial, adds one to the jobs started without the person: there is a limit.
      const joins = !caller.signed && (input.enabled ?? current.enabled) === true && (!current.enabled || (current.shadow && !shadow));
      const overLimit = joins && startedByAgents(id) >= AGENT_JOBS_ON_LIMIT;
      const revokeApproval = caller.revokeApproval === true || (started !== null && !judged) || overLimit;
      const actionChanged = !isDeepStrictEqual([action, projectId], [current.action, current.projectId]);
      const unsignedStart = caller.signed ? (actionChanged || switchesOn(id, input) ? null : row.unsigned_start)
        : judged && !revokeApproval ? startRecord(judged) : actionChanged ? UNJUDGED_START : row.unsigned_start;
      const enabled = revokeApproval ? false : input.enabled === undefined ? current.enabled : input.enabled;
      if (typeof enabled !== "boolean") throw new JobsError("enabled must be true or false.");
      const policy = input.policy === undefined ? current.policy : policyOf(input.policy);
      const at = now();
      const scheduleChanged = JSON.stringify(schedule) !== JSON.stringify(current.schedule);
      const reEnabled = enabled && !current.enabled;
      // A one-time job turned on (or moved) while its instant is gone would be accepted and never run.
      if (enabled && schedule.kind === "at" && (scheduleChanged || reEnabled)) parseSchedule(schedule, true);
      let next = row.next_run_at;
      let nextZone = row.next_run_zone;
      if (enabled && (scheduleChanged || reEnabled || !next)) {
        next = firstOccurrence(schedule, at, resolveLocal)?.toISOString() ?? null;
        nextZone = next ? zoneUsedBy(schedule, resolveLocal) : null;
      }
      if (revokeApproval) next = nextZone = null;
      // Only runs that finish after the delivery was added or changed are sent.
      const deliverSince = !deliver ? null : deliver === row.deliver_json ? row.deliver_since : at.toISOString();
      // Turned on (by the person, or by an agent once the setting is `auto`): nothing is waited for any more (R26).
      const awaitingOwner = revokeApproval ? 1 : enabled ? 0 : row.awaiting_owner;
      // Who switched it off, kept until it is on again. A rewrite or a pause by an agent does not take the person's.
      const author = authorOf(caller);
      const switchedOffBy = enabled ? null : input.enabled === false && (author === PERSON_AUTHOR || current.enabled) ? author : row.switched_off_by;
      // Leaving shadow turns the job on at the next tick, so it is a declared handover: a named actor and a reason, both recorded.
      const handover = current.shadow && !shadow;
      let handoverActor = "";
      let handoverReason = "";
      if (handover) {
        // handoverBy is self-declared by the caller (no caller identity reaches this layer); the allow-list plus the recorded reason is the audit trail, not authentication.
        handoverActor = input.handoverBy === undefined ? "user" : String(input.handoverBy);
        if (!HANDOVER_ACTORS.includes(handoverActor)) throw new JobsError(`Only ${HANDOVER_ACTORS.join(" or ")} can take a job out of shadow mode.`, 403);
        handoverReason = typeof input.handoverReason === "string" ? input.handoverReason.trim().slice(0, 500) : "";
        if (!handoverReason) throw new JobsError("Taking a job out of shadow mode needs a handoverReason.", 409);
      }
      db.prepare("UPDATE scheduled_jobs SET name=?, project_id=?, schedule_json=?, action_json=?, deliver_json=?, deliver_since=?, policy_json=?, enabled=?, awaiting_owner=?, next_run_at=?, next_run_zone=?, updated_at=?, shadow=?, unsigned_start=?, switched_off_by=? WHERE id=?")
        .run(name, projectId, JSON.stringify(schedule), JSON.stringify(action), deliver, deliverSince, JSON.stringify(policy), enabled ? 1 : 0, awaitingOwner, next, nextZone, at.toISOString(), shadow ? 1 : 0, unsignedStart, switchedOffBy, id);
      if (handover) db.prepare("INSERT INTO scheduled_job_handovers (job_id, at, actor, reason) VALUES (?, ?, ?, ?)").run(id, at.toISOString(), handoverActor, handoverReason);
      if (current.enabled && !enabled) turnedOff(current);
      // A round already going, or waiting to be tried again, belongs to what the job was before this rewrite.
      if (!caller.signed && (actionChanged || deliver !== row.deliver_json)) options.engine.cancelOpenRuns(id, "The job was rewritten without the person's signature.");
      if (revokeApproval && !overLimit) options.onPausedByAgent?.({ id, name });
      if (overLimit || (joins && enabled && startedByAgents() >= AGENT_JOBS_ON_LIMIT)) limitReached();
      return view(read(id)!);
    },

    /** Deleting stops the run in flight (`cancelled`, nothing delivered) and keeps the history. */
    remove(id: string): void {
      const current = parseJob(live(id));
      const at = now().toISOString();
      db.prepare("UPDATE scheduled_jobs SET enabled = 0, deleted_at = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL").run(at, at, id);
      options.engine.cancelOpenRuns(id, "The job was deleted.");
      turnedOff(current);
    },

    runNow(id: string, caller: CreateCaller = { signed: true }): RunView {
      if (live(id).awaiting_owner) throw new JobsError("This job was created without the person's signature and waits for the owner to turn it on.", 409);
      if (live(id).shadow) throw new JobsError("This job is in shadow mode: it only records what it would run.", 409);
      // A second round beside a stopped one would run again the steps already done (AUTO-02).
      if (hasOpenWorkflowRound(db, id)) throw new JobsError("A round of this workflow is still open: answer it or wait for it to end.", 409);
      // Running a job that is off is starting it for one run: the person's own, or judged like a switch-on (PERMPOL-08).
      const started = startWithoutPerson({ enabled: true }, id);
      if (started) {
        const judged = !caller.signed && verdictAllows(caller.start, started) ? caller.start : null;
        if (!caller.signed && !judged) throw new JobsError("This job is off and the permission policy does not let it run without the person.", 403);
        db.prepare("UPDATE scheduled_jobs SET unsigned_start = ? WHERE id = ?").run(judged && startRecord(judged), id);
      }
      const run = options.engine.runNow(id);
      if (!run) throw new JobsError("The run could not be created.", 409);
      return runView(db.query("SELECT * FROM scheduled_job_runs WHERE id = ?").get(run.id) as RunRow);
    },

    /**
     * Moves the NEXT occurrence only. The schedule, the kind and `enabled` stay
     * as they are, so the job goes on at its usual times afterwards. The new time
     * cannot pass the occurrence after the next: that would skip one.
     *
     * A one-time job has nothing but that instant: moving it is a change of its schedule. The route sends it
     * through its own gates (`postponement`); here it is the person's.
     */
    postpone(id: string, input: PostponeInput): ScheduledJobView {
      const moved = postponement(id, input);
      if (moved) return service.update(id, moved);
      const until = postponedTo(id, input);
      const { schedule } = parseJob(live(id));
      db.prepare("UPDATE scheduled_jobs SET next_run_at = ?, next_run_zone = ?, updated_at = ? WHERE id = ?")
        .run(until.toISOString(), zoneUsedBy(schedule, resolveLocal), now().toISOString(), id);
      return view(read(id)!);
    },

    runs(id: string, limit?: number): RunView[] {
      const bounded = Math.min(Math.max(Math.floor(limit ?? DEFAULT_HISTORY_LIMIT) || DEFAULT_HISTORY_LIMIT, 1), MAX_HISTORY_LIMIT);
      if (!read(id)) throw new JobsError("Job not found.", 404);
      const real = (db.query("SELECT * FROM scheduled_job_runs WHERE job_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?").all(id, bounded) as RunRow[]).map(runView);
      // R32: what a shadow job would have run sits next to its real runs, as `would_run`.
      const shadow: RunView[] = listWouldRun(db, id, bounded).map((row) => ({
        id: row.id, jobId: row.job_id, occurrenceKey: row.occurrence_key, scheduledFor: row.scheduled_for, status: row.status, cause: null, reason: null,
        missedCount: 0, processRef: null, startedAt: null, finishedAt: null, exitCode: null, stdout: null, stderr: null, delivery: null,
      }));
      return [...real, ...shadow].slice(0, bounded);
    },

    /** Yes or «not now» to the step a workflow run is stopped on. `step` is the one the person was shown. */
    answerStep(id: string, runId: string, answer: "approve" | "reject", step: number): ScheduledJobView {
      live(id);
      const done = answer === "approve" ? options.workflow?.approve(id, runId, step) : options.workflow?.reject(id, runId);
      if (!done) throw new JobsError("That step is not waiting any more. Reload the job and look again.", 409);
      return view(live(id));
    },
  };
  const announced = <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A): R => {
    const result = fn(...args);
    try { options.onChanged?.(); } catch (error) { console.warn("[schedule] change listener failed:", error); }
    return result;
  };
  return {
    ...service,
    agentJobMode,
    create: announced(service.create),
    update: announced(service.update),
    remove: announced(service.remove),
    runNow: announced(service.runNow),
    postpone: announced(service.postpone),
    answerStep: announced(service.answerStep),
  };
}
