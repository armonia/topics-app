/**
 * The `agent` action (rules R15, R16, R17, R18, R20 of change
 * lavori-programmati-in-topics), plus R19 (a transient fault is retried after
 * 5, 15 and 45 minutes, never past the next round, with no error written; a
 * turn over its duration cap is stopped and the run closes `timeout`) and R27
 * (the board's brakes, read through `dispatchBrakes()` filtered by provider,
 * never `isProviderHeld`, so a job does not spend the reserve kept for the
 * person).
 *
 * The engine decides WHEN; this module opens ONE turn of a chat per
 * occurrence, through the chat route injected as a door (the same shape as
 * `lib/process-exit-wake.ts`'s `route`, so the engine never imports the HTTP
 * layer):
 *  - the turn is sent exactly like a person's message, under the
 *    anti-duplicate key `job:<jobId>:<occurrenceKey>` as `clientMessageId`:
 *    SQLite's unique index on `(session_key, client_message_id)` is what
 *    makes two ticks, or a boot's resend, land as ONE row (R15);
 *  - the chat does not start with an "initial message": the first turn is a
 *    normal `/api/chat` POST, marked `scheduledJob` so the transcript never
 *    shows it as a person's words (R16, `lib/user-row-marks.ts`);
 *  - a 409 `stream_in_flight` on send is not a fault: the chat has another
 *    turn in flight (a person, or this same job sent by another engine), and
 *    the next sweep sends it once that turn is free (R9, through R18);
 *  - `sweep()` reads the state from the chat itself, never from a column this
 *    module would keep: open or resuming means wait, closed means the
 *    turn's final text (following the boot resume's `resendOf` copies) closes
 *    the run (R18);
 *  - the run closes `error` when the text's first line is `AUTOMATION_FAILED`,
 *    `ok` otherwise (a bare `NO_REPLY` included: whether that suppresses a
 *    delivery is R22's job, a later track, not this run's status) (R17);
 *  - a job's `at` occurrence that closed `ok` with no open question gets its
 *    chat archived, and so does a job's last chat once it is disabled or
 *    deleted (R20).
 */
import { internalRequest } from "../lib/abort-cause";
import { waitPlace } from "../lib/turn-ceiling-door";
import type { Database } from "bun:sqlite";
import type { ActionExecutor } from "./engine";
import { OPEN_RUNS, parseJob, parseRun, type AgentJobAction, type RunRow, type ScheduledJob, type ScheduledJobRow, type ScheduledRun } from "./store";
import { sleep } from "../lib/unref-sleep";
import { dispatchBrakes } from "../lib/provider-hold";
import { providerHoldKey } from "../../shared/provider-hold";
import { OUTPUT_TAIL_BYTES } from "./command-action";
import { stepKey, workflowStateOf } from "./workflow-state";
import { ScheduleError } from "../../shared/schedule";
import { declareSender } from "../lib/message-route";
import { BUSY_RETRY_MS } from "../lib/unref-sleep";

const DRAIN_POLL_MS = 500;
/** How long a stalled stream is read past the chat going free, before giving up on it (mirrors `process-exit-wake.ts`'s `WAKE_END_GRACE_MS`). */
const DRAIN_GRACE_MS = 20_000;
/** Backoff of a transient fault, one entry per retry (R19). */
const RETRY_DELAYS_MS = [5 * 60_000, 15 * 60_000, 45 * 60_000];
/** Longest a turn runs when the job names no cap of its own (R19). */
const DEFAULT_TURN_LIMIT_MS = 60 * 60_000;

/**
 * Injected into every job's turn, ahead of its own prompt. No names, no
 * paths: this text is read by the model, not by a person.
 */
export const AGENT_JOB_RULES_BLOCK = `This is an automated turn of a scheduled job. Nobody is watching this chat live: there is no one to answer a question in turn, and this turn's outcome is judged ONLY from the text you end with, never from a background task somebody would have to come back for.

- Done, with nothing more to say: end your reply with the line \`NO_REPLY\`.
- Not successful: the FIRST line of your reply is \`AUTOMATION_FAILED\`, followed by why.
- A question the job's owner has to answer: write it in plain words in your final text, you will not get an answer in this turn.
- Do not start background work you would expect a wake for (no open \`run_in_background\`, no open \`wait_for_process\`): finish within this turn.`;

type ChatRoute = (req: Request, url: URL, pathname: string, method: string) => Response | null | Promise<Response | null>;

export interface AgentChatDoor {
  route: ChatRoute;
  /** A new chat for this job, never started with an initial message. Returns its session key. */
  createChat(job: ScheduledJob): string;
  /** May this chat do more on its own than the judgement the job starts under (PERMPOL-08)? */
  tooLoose(sessionKey: string, job: ScheduledJob): boolean;
  /** Is there a turn open or in resume on this chat right now (R18)? */
  turnOpen(sessionKey: string): boolean;
  /** Does a row under this `clientMessageId` already exist in this chat, whatever its outcome? */
  sent(sessionKey: string, clientMessageId: string): boolean;
  /**
   * The final text of that row's turn, following the boot resume's
   * `resendOf` chain to its terminal copy. Undefined while the turn has not
   * closed yet; null when it closed without a readable outcome (a cut with
   * nothing after it).
   */
  finalText(sessionKey: string, clientMessageId: string): string | null | undefined;
  /** Open questions of this chat waiting on its owner (R20: an `at` job does not archive over one). */
  hasOpenQuestions(sessionKey: string): boolean;
  /** Archives a chat (R20). */
  archiveChat(sessionKey: string): void;
  /** Did an outage (a restart, a dropped connection) cut that turn, rather than the model ending it (R19)? */
  wasCut(sessionKey: string, clientMessageId: string): boolean;
  /** Stops the turn streaming on this chat, if any (the duration cap, R19). */
  stopTurn(sessionKey: string): void;
}

export interface AgentEngineDoor {
  closeIfOpen(runId: string, status: "ok" | "error" | "timeout", reason: string | null, extra?: { stdoutTail?: string }): boolean;
}

export interface AgentActionOptions {
  chat: AgentChatDoor;
  /** Called when a run closes, so a job waiting on it can restart right away (R9). */
  onClosed?: () => void;
  now?: () => Date;
  /** The runtime provider a job's chat answers with, to pick which brakes apply (R27). Default: Claude's. */
  provider?: () => string;
  /**
   * True when the job's project is paused (card 79ab687d): the occurrence is
   * stopped like a brake. Absent until that card lands; this is where it plugs in.
   */
  projectPaused?: (job: ScheduledJob) => boolean;
}

const PROMPT_MAX = 20_000;

/** What an `agent` job may say, checked at the API door (R15). */
export function normalizeAgentAction(input: unknown, known: KnownAgentChoices = {}): AgentJobAction {
  const value = (input ?? {}) as Record<string, unknown>;
  const prompt = typeof value.prompt === "string" ? value.prompt.trim() : "";
  if (!prompt) throw new ScheduleError("An agent job needs a prompt.");
  if (prompt.length > PROMPT_MAX) throw new ScheduleError(`The prompt is too long (max ${PROMPT_MAX} characters).`);
  const chatMode = value.chatMode === undefined || value.chatMode === null ? "fresh" : value.chatMode;
  if (chatMode !== "fresh" && chatMode !== "keep") throw new ScheduleError("chatMode must be fresh or keep.");
  const timeoutMs = value.timeoutMs;
  if (timeoutMs !== undefined && timeoutMs !== null && (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 60_000)) {
    throw new ScheduleError("timeoutMs must be at least one minute.");
  }
  const agentId = optionalName(value.agentId, "agentId");
  if (agentId && known.agents && !known.agents().includes(agentId)) throw new ScheduleError(`Unknown agent "${agentId}".`);
  const model = optionalName(value.model, "model");
  return {
    kind: "agent", prompt, chatMode, ...(typeof timeoutMs === "number" ? { timeoutMs } : {}),
    ...(agentId ? { agentId } : {}), ...(model ? { model } : {}),
  };
}

/** The agent ids a job may name. A missing list accepts any value (callers with no registry, tests). Models are checked at the route, which can ask the providers. */
export interface KnownAgentChoices {
  agents?: () => string[];
}

function optionalName(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 200) throw new ScheduleError(`${field} must be a non-empty string.`);
  return value.trim();
}

/** `job:<jobId>:<occurrenceKey>`: the anti-duplicate key of one occurrence's turn (R15). */
export function scheduledJobClientMessageId(jobId: string, occurrenceKey: string): string {
  return `job:${jobId}:${occurrenceKey}`;
}

/** `job:<jobId>:<occurrenceKey>`, plus `:retryN` for the N-th retry of a transient fault: every attempt is its own turn. */
function attemptKey(base: string, attempt: number): string {
  return attempt === 0 ? base : `${base}:retry${attempt}`;
}

interface AttemptState { attempt: number; retryAt: number; turnStartedAt: number | null }

export function createAgentAction(db: Database, door: AgentEngineDoor, options: AgentActionOptions) {
  const { chat } = options;
  const clock = options.now ?? (() => new Date());
  // Backoff lives in memory: a restart is itself a transient fault, and the anti-duplicate key keeps a resend from opening a second turn.
  const attempts = new Map<string, AttemptState>();
  const stateOf = (runId: string): AttemptState => {
    let state = attempts.get(runId);
    if (!state) { state = { attempt: 0, retryAt: 0, turnStartedAt: null }; attempts.set(runId, state); }
    return state;
  };
  const limitOf = (job: ScheduledJob): number => (job.action as AgentJobAction).timeoutMs ?? DEFAULT_TURN_LIMIT_MS;

  const jobOf = (id: string): ScheduledJob | null => {
    const row = db.query("SELECT * FROM scheduled_jobs WHERE id = ?").get(id) as ScheduledJobRow | null;
    return row ? parseJob(row) : null;
  };
  const isOpen = (runId: string) => db.query("SELECT 1 FROM scheduled_job_runs WHERE id = ? AND status IN ('starting','running')").get(runId) !== null;
  const openAgentRuns = (): ScheduledRun[] => (db.query(`SELECT r.* FROM scheduled_job_runs r JOIN scheduled_jobs j ON j.id = r.job_id
    WHERE r.status = 'running' AND r.${OPEN_RUNS} AND COALESCE(json_extract(r.action_json, '$.kind'), json_extract(j.action_json, '$.kind')) = 'agent'`).all() as RunRow[])
    .map((row) => {
      const state = workflowStateOf(row.workflow_json);
      return state ? { ...parseRun(row), occurrenceKey: stepKey(row.occurrence_key, state.at) } : parseRun(row);
    });

  /**
   * The chat of a job's last agent run, whatever that run's status: `keep`
   * mode's own chat (R20), and the one a turned-off job's chat is archived
   * from. Read off `scheduled_job_runs` itself, never a column the door would
   * have to remember on its own.
   */
  const lastKnownChatOf = (jobId: string): string | null =>
    (db.query("SELECT process_ref FROM scheduled_job_runs WHERE job_id = ? AND process_ref IS NOT NULL ORDER BY created_at DESC LIMIT 1")
      .get(jobId) as { process_ref: string } | null)?.process_ref ?? null;

  // One chain per chat: a sweep landing while a send is still in flight for
  // the same session must not fire a second request alongside it.
  const chains = new Map<string, Promise<void>>();

  /**
   * The real route writes the turn onto a `TransformStream` (R18's chat
   * finalize step reaches its checkpoint only once that stream is read to the
   * end): without a reader the writer blocks on backpressure forever, and the
   * turn never closes (measured on Bun 1.3.8: 10 writes, 0 complete). Mirrors
   * `process-exit-wake.ts`'s `drainTurn`, reading `chat.turnOpen` in place of
   * its `isBusy`.
   */
  async function drainTurn(sessionKey: string, reader: ReadableStreamDefaultReader<Uint8Array>, deadline: number): Promise<"drained" | "limit"> {
    let read = reader.read();
    let freeSince: number | null = null;
    for (;;) {
      if (clock().getTime() >= deadline) { chat.stopTurn(sessionKey); void reader.cancel().catch(() => {}); return "limit"; }
      const r = await Promise.race([read, sleep(DRAIN_POLL_MS).then(() => null)]);
      if (r?.done) return "drained";
      if (r) read = reader.read();
      if (chat.turnOpen(sessionKey)) { freeSince = null; continue; }
      freeSince ??= Date.now();
      if (Date.now() - freeSince >= DRAIN_GRACE_MS) { void reader.cancel().catch(() => {}); return "drained"; }
    }
  }

  async function sendTurn(sessionKey: string, clientMessageId: string, job: ScheduledJob, run: ScheduledRun, deadline: number): Promise<"sent" | "busy" | "error" | "limit"> {
    const action = job.action as AgentJobAction;
    const url = new URL("http://localhost/api/chat");
    let resp: Response | null;
    try {
      const turnRequest = internalRequest(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionKey,
          messages: [{ role: "user", content: `${AGENT_JOB_RULES_BLOCK}\n\n${action.prompt}` }],
          clientMessageId,
          ...(action.model ? { model: action.model } : {}),
          scheduledJob: { jobId: job.id, runId: run.id },
        }),
      });
      declareSender(turnRequest, { party: { kind: "automation", id: job.id, name: job.name } });
      resp = await chat.route(
        turnRequest,
        url, "/api/chat", "POST",
      );
    } catch (error) {
      console.warn("[schedule:agent] send failed:", error);
      return "error";
    }
    if (resp?.status === 409) {
      const code = ((await resp.json().catch(() => null)) as { code?: unknown } | null)?.code;
      // Already stored under this key (another tick, another engine, or the boot's own resend): the turn exists, read on.
      if (code === "duplicate_message") return "sent";
      // The chat has another turn in flight: not a fault, just not free yet (R9, through R18).
      if (code === "stream_in_flight") return "busy";
      return "error";
    }
    if (!resp?.ok) return "error";
    if (resp.body && (await drainTurn(sessionKey, resp.body.getReader(), deadline)) === "limit") return "limit";
    return "sent";
  }

  /** `AUTOMATION_FAILED` on its first line closes the run in error; everything else is `ok` (R17; what gets delivered is R22's job). */
  function finalize(run: ScheduledRun, job: ScheduledJob | null, sessionKey: string, text: string) {
    const failed = text.trim().startsWith("AUTOMATION_FAILED");
    const firstLine = text.trim().split("\n", 1)[0] ?? null;
    // The final text rides in `stdout_tail`: it is what the delivery sends (R22), NO_REPLY and AUTOMATION_FAILED included.
    if (!door.closeIfOpen(run.id, failed ? "error" : "ok", failed ? firstLine : null, { stdoutTail: text.slice(-OUTPUT_TAIL_BYTES) })) return;
    attempts.delete(run.id);
    options.onClosed?.();
    // R20: an `at` job that succeeded with no open question does not need its chat kept around.
    if (!failed && job?.schedule.kind === "at" && !chat.hasOpenQuestions(sessionKey)) chat.archiveChat(sessionKey);
  }

  function closeRun(run: ScheduledRun, status: "error" | "timeout", reason: string) {
    if (door.closeIfOpen(run.id, status, reason)) options.onClosed?.();
    attempts.delete(run.id);
  }

  /**
   * R19: a transient fault (network, provider down, a restart that cut the
   * turn) waits 5, 15, then 45 minutes and sends the turn again, writing no
   * error. It never waits past the job's next round, and when the delays run
   * out the run closes in error, the only moment an error is written.
   */
  function retryOrClose(run: ScheduledRun, job: ScheduledJob, state: AttemptState, why: string) {
    const delay = RETRY_DELAYS_MS[state.attempt];
    const retryAt = delay === undefined ? Infinity : clock().getTime() + delay;
    const nextRound = job.nextRunAt?.getTime();
    if (retryAt === Infinity || (nextRound !== undefined && retryAt >= nextRound)) {
      closeRun(run, "error", why);
      return;
    }
    state.attempt += 1;
    state.retryAt = retryAt;
    state.turnStartedAt = null;
  }

  function stopOverLimit(run: ScheduledRun, sessionKey: string, limit: number) {
    chat.stopTurn(sessionKey);
    closeRun(run, "timeout", `The turn ran past its limit of ${Math.round(limit / 60_000)} minutes and was stopped.`);
  }

  async function pump(sessionKey: string, run: ScheduledRun, jobId: string): Promise<void> {
    const current = jobOf(jobId);
    const action = run.action ?? current?.action;
    // A round closed meanwhile (its job was rewritten or deleted while this waited its turn) sends nothing.
    if (!current || action?.kind !== "agent" || !isOpen(run.id)) return;
    // A retry sends what the round started with, not what the job says now.
    const job = { ...current, action };
    const state = stateOf(run.id);
    const nowMs = clock().getTime();
    if (state.retryAt > nowMs) return; // waiting out a backoff (R19)
    const key = attemptKey(scheduledJobClientMessageId(jobId, run.occurrenceKey), state.attempt);
    const limit = limitOf(job);
    state.turnStartedAt ??= run.startedAt?.getTime() ?? nowMs;
    const alreadySent = chat.sent(sessionKey, key);
    if (alreadySent && chat.turnOpen(sessionKey) && nowMs - state.turnStartedAt >= limit) { stopOverLimit(run, sessionKey, limit); return; }
    if (!alreadySent) {
      // The machine ceiling first: the job's time limit counts from when its turn may start.
      if (await waitPlace(sessionKey) && !openAgentRuns().some((open) => open.id === run.id)) return;
      const sentAt = clock().getTime();
      state.turnStartedAt = sentAt;
      const outcome = await sendTurn(sessionKey, key, job, run, sentAt + limit);
      // Not a fault: a later sweep tries again (R9, R18), no sooner than the busy wait.
      if (outcome === "busy") { state.retryAt = clock().getTime() + BUSY_RETRY_MS; return; }
      if (outcome === "error") { retryOrClose(run, job, state, "The turn could not be sent."); return; }
      // The drain already stopped the turn at the cap: close from its outcome, whatever row the abort left behind.
      if (outcome === "limit") { closeRun(run, "timeout", `The turn ran past its limit of ${Math.round(limit / 60_000)} minutes and was stopped.`); return; }
    }
    if (chat.turnOpen(sessionKey)) return; // R18: a turn open or in resume is awaited.
    const text = chat.finalText(sessionKey, key);
    if (text === undefined) return; // sent, chat free, but no row read yet (a race with the route's own write): retried next sweep.
    if (text === null) {
      // Only an outage's cut is a transient fault; a refusal or an empty answer is a real outcome and closes in error.
      if (chat.wasCut(sessionKey, key)) retryOrClose(run, job, state, "The turn ended without a recorded outcome.");
      else closeRun(run, "error", "The turn ended without a recorded outcome.");
      return;
    }
    finalize(run, job, sessionKey, text);
  }

  function schedule(sessionKey: string, run: ScheduledRun, jobId: string): void {
    const next = (chains.get(sessionKey) ?? Promise.resolve())
      .then(() => pump(sessionKey, run, jobId))
      .catch((error) => console.warn("[schedule:agent] pump failed:", error));
    chains.set(sessionKey, next);
    void next.finally(() => { if (chains.get(sessionKey) === next) chains.delete(sessionKey); });
  }

  const executor: ActionExecutor = {
    atomic: false,
    held(job) {
      if (options.projectPaused?.(job)) return "The job's project is paused.";
      // R27: the board's wall and the early stop, for the provider this chat answers with.
      const key = providerHoldKey(options.provider?.() ?? "claude-code");
      const brake = dispatchBrakes(clock().getTime()).find((entry) => entry.provider === key);
      return brake ? `The ${brake.provider} budget is held back (${brake.window}).` : null;
    },
    start(job, run) {
      const action = job.action as AgentJobAction;
      const kept = action.chatMode === "keep" ? lastKnownChatOf(job.id) : null;
      // A kept chat may be looser than the judgement a rewrite got: that turn opens a chat of its own, kept from then on.
      const sessionKey = kept && !chat.tooLoose(kept, job) ? kept : chat.createChat(job);
      schedule(sessionKey, run, job.id);
      return { status: "running", processRef: sessionKey };
    },
    sweep() {
      for (const run of openAgentRuns()) {
        if (!run.processRef) continue;
        schedule(run.processRef, run, run.jobId);
      }
    },
  };

  return {
    executor,
    /** @internal test seam: every pump scheduled so far has settled. */
    async idle(): Promise<void> {
      while (chains.size) await Promise.all([...chains.values()]);
    },
    /** R20: a job turned off (disabled) or deleted archives its last known chat. */
    turnedOff(job: ScheduledJob): void {
      if (job.action.kind !== "agent") return;
      const sessionKey = lastKnownChatOf(job.id);
      if (sessionKey) chat.archiveChat(sessionKey);
    },
  };
}
