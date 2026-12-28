/**
 * The `workflow` action (change automazioni-pannello-unico, AUTO-02 to AUTO-04):
 * steps run one after the other, each an agent turn or a command, and a step may
 * stop for the person's ok before it starts.
 *
 * One occurrence is still ONE run. `workflow_json` holds the run's own copy of
 * the steps; `action_json` holds the step in flight, so the command and agent
 * actions launch, watch and close it as they do their own runs. While no step
 * is in flight (waiting for an ok, or between two steps) `action_json` is the
 * workflow itself and neither of them looks at it.
 */
import type { Database } from "bun:sqlite";
import { WORKFLOW_MAX_STEPS, WORKFLOW_NOTE_MAX } from "../../shared/automation-workflow";
import { stepKey, workflowStateOf, type WorkflowJobAction, type WorkflowState, type WorkflowStep } from "./workflow-state";
import { ScheduleError } from "../../shared/schedule";
import { normalizeAgentAction, type KnownAgentChoices } from "./agent-action";
import { normalizeCommandAction } from "./command-spec";
import type { ActionExecutor } from "./engine";
import { OPEN_RUNS, parseJob, parseRun, type RunRow, type ScheduledJob, type ScheduledJobRow, type ScheduledRun } from "./store";

const TITLE_MAX = 120;

export function normalizeWorkflowAction(input: unknown, known?: KnownAgentChoices): WorkflowJobAction {
  const raw = (input as { steps?: unknown } | null)?.steps;
  if (!Array.isArray(raw) || raw.length === 0) throw new ScheduleError("A workflow needs at least one step.");
  if (raw.length > WORKFLOW_MAX_STEPS) throw new ScheduleError(`A workflow has at most ${WORKFLOW_MAX_STEPS} steps.`);
  const steps = raw.map((value): WorkflowStep => {
    const step = (value ?? {}) as { title?: unknown; ask?: unknown; action?: unknown };
    const title = typeof step.title === "string" ? step.title.trim().slice(0, TITLE_MAX) : "";
    if (!title) throw new ScheduleError("Every step needs a title.");
    const kind = (step.action as { kind?: unknown } | null)?.kind;
    if (kind !== "command" && kind !== "agent") throw new ScheduleError("A step runs an agent or a command.");
    // A step is one turn: it never keeps a chat across rounds.
    const action = kind === "command" ? normalizeCommandAction(step.action) : { ...normalizeAgentAction(step.action, known), chatMode: "fresh" as const };
    return { title, ask: step.ask === true, action };
  });
  return { kind: "workflow", steps };
}

const IDLE = JSON.stringify({ kind: "workflow" });

/**
 * A step of a run ended. True when the run goes on (the next step is set up and
 * the run stays open); false when it is the run's own end, which the caller
 * writes. Rows that are not workflows, or already closed, answer false.
 */
export function advanceWorkflow(db: Database, runId: string, status: string, output: string | null): boolean {
  const row = db.query("SELECT workflow_json FROM scheduled_job_runs WHERE id = ? AND status IN ('pending','starting','running')")
    .get(runId) as { workflow_json: string | null } | null;
  const state = workflowStateOf(row?.workflow_json);
  if (!state) return false;
  const step = state.steps[state.at];
  if (!step) return false;
  const running = step.state === "running";
  if (running) {
    step.state = status === "ok" ? "done" : "failed";
    step.note = output?.trim() ? output.trim().slice(-WORKFLOW_NOTE_MAX) : null;
  }
  const goesOn = running && status === "ok" && state.at + 1 < state.steps.length;
  if (goesOn) state.at += 1;
  db.prepare("UPDATE scheduled_job_runs SET workflow_json = ?, action_json = ?, process_ref = CASE WHEN ? THEN NULL ELSE process_ref END WHERE id = ?")
    .run(JSON.stringify(state), goesOn ? IDLE : JSON.stringify(step.action), goesOn ? 1 : 0, runId);
  return goesOn;
}

export interface WorkflowOptions {
  command?: ActionExecutor;
  agent?: ActionExecutor;
  now?: () => Date;
}

export function createWorkflowAction(db: Database, options: WorkflowOptions) {
  const now = options.now ?? (() => new Date());
  const inner = (kind: string | undefined) => (kind === "command" ? options.command : kind === "agent" ? options.agent : undefined);
  const jobOf = (id: string): ScheduledJob | null => {
    const row = db.query("SELECT * FROM scheduled_jobs WHERE id = ?").get(id) as ScheduledJobRow | null;
    return row ? parseJob(row) : null;
  };
  const rowOf = (id: string) => db.query("SELECT * FROM scheduled_job_runs WHERE id = ?").get(id) as RunRow | null;
  const save = (runId: string, state: WorkflowState) => db.prepare("UPDATE scheduled_job_runs SET workflow_json = ? WHERE id = ?").run(JSON.stringify(state), runId);

  /** Starts the step the run is at, or stops it there for the person. Returns the step's process reference. */
  function launch(job: ScheduledJob, run: ScheduledRun, state: WorkflowState, instant: Date): string | undefined {
    const step = state.steps[state.at]!;
    if (step.ask && !step.approved) {
      step.state = "asking";
      db.prepare("UPDATE scheduled_job_runs SET workflow_json = ?, action_json = ?, process_ref = NULL WHERE id = ?").run(JSON.stringify(state), IDLE, run.id);
      return undefined;
    }
    const executor = inner(step.action.kind);
    if (!executor) throw new Error(`No executor for a ${step.action.kind} step.`);
    step.state = "running";
    // `started_at` is the step's: the command's time limit and the turn's cap count from it.
    db.prepare("UPDATE scheduled_job_runs SET workflow_json = ?, action_json = ?, process_ref = NULL, started_at = ? WHERE id = ?")
      .run(JSON.stringify(state), JSON.stringify(step.action), instant.toISOString(), run.id);
    const result = executor.start(
      { ...job, action: step.action },
      { ...run, action: step.action, occurrenceKey: stepKey(run.occurrenceKey, state.at), startedAt: instant },
      instant,
    );
    db.prepare("UPDATE scheduled_job_runs SET process_ref = ? WHERE id = ?").run(result.processRef ?? null, run.id);
    return result.processRef;
  }

  /** A step that could not start ends the run, with why. */
  function fail(runId: string, reason: string): void {
    const state = workflowStateOf(rowOf(runId)?.workflow_json);
    if (state?.steps[state.at]) { state.steps[state.at]!.state = "failed"; save(runId, state); }
    db.prepare("UPDATE scheduled_job_runs SET status = 'error', finished_at = ?, reason = ? WHERE id = ? AND status IN ('starting','running')")
      .run(now().toISOString(), reason, runId);
  }

  function open(row: RunRow | null): { job: ScheduledJob; run: ScheduledRun; state: WorkflowState } | null {
    const state = workflowStateOf(row?.workflow_json);
    if (!row || !state || row.status !== "running") return null;
    const job = jobOf(row.job_id);
    return job ? { job, run: parseRun(row), state } : null;
  }

  function go(row: RunRow, instant: Date): void {
    const at = open(row);
    if (!at) return;
    try { launch(at.job, at.run, at.state, instant); }
    catch (error) { fail(row.id, error instanceof Error ? error.message : String(error)); }
  }

  const executor: ActionExecutor = {
    atomic: false,
    held(job, instant) {
      const action = job.action as unknown as WorkflowJobAction;
      const agentStep = action.steps.find((step) => step.action.kind === "agent");
      return agentStep ? options.agent?.held?.({ ...job, action: agentStep.action }, instant) ?? null : null;
    },
    start(job, run, instant) {
      const action = job.action as unknown as WorkflowJobAction;
      const state: WorkflowState = { at: 0, steps: action.steps.map((step) => ({ ...step, state: "todo", note: null })) };
      save(run.id, state);
      return { status: "running", processRef: launch(job, run, state, instant) };
    },
    stop(job, run) {
      const kind = run.action?.kind;
      inner(kind)?.stop?.({ ...job, action: run.action! }, run);
    },
    sweep(instant) {
      const rows = db.query(`SELECT * FROM scheduled_job_runs WHERE status = 'running' AND ${OPEN_RUNS} AND workflow_json IS NOT NULL`).all() as RunRow[];
      for (const row of rows) {
        const state = workflowStateOf(row.workflow_json)!;
        if (state.steps[state.at]?.state === "todo") go(row, instant);
      }
    },
  };

  return {
    executor,
    /**
     * The person's ok to the step a run is stopped on. `step` is the one they
     * were shown: a run that moved on since is refused.
     */
    approve(jobId: string, runId: string, step: number): boolean {
      const row = rowOf(runId);
      const at = open(row);
      if (!row || !at || row.job_id !== jobId || at.state.at !== step || at.state.steps[step]?.state !== "asking") return false;
      at.state.steps[step]!.approved = true;
      at.state.steps[step]!.state = "todo";
      save(runId, at.state);
      go(rowOf(runId)!, now());
      return true;
    },
    /** «Not now»: the round ends here, nothing else of it runs. */
    reject(jobId: string, runId: string): boolean {
      const row = rowOf(runId);
      const at = open(row);
      if (!row || !at || row.job_id !== jobId || at.state.steps[at.state.at]?.state !== "asking") return false;
      return db.prepare("UPDATE scheduled_job_runs SET status = 'cancelled', finished_at = ?, reason = 'You said no to this step.' WHERE id = ? AND status = 'running'")
        .run(now().toISOString(), runId).changes === 1;
    },
  };
}
