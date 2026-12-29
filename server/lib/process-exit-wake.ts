/**
 * WHEN A `run_command` PROCESS ENDS, THE TOPIC THAT LAUNCHED IT IS TOLD.
 *
 * On 24/09, in a darkroom topic, an agent started a two-hour retry loop with
 * `Bash(run_in_background)`. The wait died with the CLI session, the notice
 * said "stopped, no completion record", and nobody was woken: the generation
 * never ran. A background shell's wake belongs to the CLI and dies with it.
 * A command started with `run_command` is a child of the server instead, and
 * this module is its wake: one `user` row in the topic, marked as the
 * machine's (`process-exit`), carrying the exit code and the last lines, which
 * opens a turn of the agent.
 *
 * The row goes through the chat route in this process, the way the goal
 * continuation does (`services/goal-continuation.ts`), and only once the
 * session has no turn in flight: a wake never cuts into a turn, and a 409
 * `stream_in_flight` (somebody else took the session first) puts it back to
 * wait instead of losing it. There is no cap on that wait: a wedged turn is
 * closed by the `[StaleStream]` sweep, and then the wake goes. It also waits
 * while the topic's provider is held (`isProviderHeld`, the wall the resume
 * sweep and the dispatcher wait behind), and while the chat owes the person's
 * message the resend its notice promised and the sweep would make
 * (`outageResendOwed`): landed under that cut first, the wake became the
 * chat's last word and the sweep resent nothing. Any other refusal is not a busy session
 * (a 409 `topics_routing_incompatible` lasts until somebody changes the
 * topic's settings): it fails, and stays owed to the next boot, with nobody
 * waiting for it before then.
 *
 * AN OUTAGE THAT CUTS THE WAKE'S OWN TURN SENDS IT AGAIN. A wake's cut is not
 * the person's message, and the sweep leaves it alone
 * (`answersPersonsMessage`): the agent would never learn its command had
 * ended. A hold does not prevent it: an api-down hold ends by time and lets
 * the wake through as the probe of an API still down, a wake can go out
 * before any hold exists, and a dead ai-bridge daemon holds nothing. So the
 * turn's end is read off its answer row, and a cut by an outage with nothing
 * after it (`outageCutUnanswered`), still the chat's last word as the sweep
 * requires of its own resends (`isChatsLastWord`), puts the wake back to wait:
 * behind the hold
 * its CLI's retries opened, or at once after a dead daemon (the one that
 * reported it is the live one). The copy goes out on the sweep's count
 * (`outageResendAttempt`, `resend_counts`), keyed by the wake's row and
 * written before it goes, as a resend of the sweep is: the sweep's resends of
 * the same wake after a restart and these copies spend one budget. Once that
 * is spent the wake gives up: the cut notice promised nothing, so the person
 * was told and pushed.
 *
 * An archived topic gets nothing, unless a card in progress owns it (a board
 * agent's topic is born archived) or the chat started the command after a
 * person archived it: the rule the CLI's own wakes follow
 * (`lib/wake-adoption.ts`).
 *
 * TOGETHER. The commands of one topic that ended while it could not be told go
 * out as ONE message, on the first wake that gets through: its row carries one
 * `process-exit` block for each, so each is delivered by the proof below.
 *
 * ONCE. Delivered means the session holds a row with the `process-exit` block
 * of that process whose turn no outage cut (`wakeDelivered`): checked before
 * every send, and at boot for every finished command still owed a wake
 * (`requestProcessExitWake` from `loadState`). Or that a `wait_for_process` or
 * a `read_process_output` of the turn it waited for handed it the outcome
 * before the row went out (`owed`).
 */

import { internalRequest } from "./abort-cause";
import { waitPlace } from "./turn-ceiling-door";
import type { Database } from "bun:sqlite";
import type { ContentBlock } from "../types";
import { decodeCol } from "../../shared/message-blob";
import { launchedSinceRetired, stoppedSubagentChat, wakeVerdict } from "./wake-adoption";
import { isProviderHeld } from "./provider-hold";
import { isChatsLastWord, outageCutUnanswered, outageResendAttempt, outageResendOwed } from "./ripresa-boot";
import type { ResendChain } from "./resend-count";
import { automation, holdUntilResumed, projectIdOfTopic, turnGateForTopic } from "../services/turn-gate";
import { BUSY_RETRY_MS, sleep } from "./unref-sleep";

/** What the topic is told about a process that ended. */
export interface ProcessExitFacts {
  processId: string;
  topicId: string;
  /** The panel's label of the command (`shellLabel`). */
  label: string;
  /** Null: the process ended without recording a code. */
  exitCode: number | null;
  /** Set when the time cap stopped it: the cap in minutes. */
  timedOutAfterMinutes?: number;
  /** ISO time the command started: an archived chat that started it after being archived is alive. */
  startedAt?: string;
  durationMs: number;
  /** The last lines of its output, oldest first. */
  lines: string[];
}

export interface ProcessExitRequest extends ProcessExitFacts {
  /**
   * Called once the topic owes nothing more for this process: for a wake sent,
   * once a turn it opened has ended uncut by an outage, or its resends are
   * spent. Until then the wake still counts as
   * owed (`commandWakeState`), whether or not that turn holds `activeStreams`:
   * a board card whose own turn ended just before reads it after the git stat
   * of its launch, and settled when the route took the row, it read nothing
   * owed while the wake's turn ran, spent an attempt and nudged over it (both
   * verifiers of 28/09). The wake's own turn end leaves it out by its
   * processId (`routes/chat.ts`).
   */
  settle?: () => void;
  /**
   * Still owed right before the row goes out? False once a live turn of the
   * session read the outcome while the wake waited (`settleWakeReadInTurn`).
   */
  owed?: () => boolean;
  /**
   * Called when the route refused it for good (`failed`): the wake stays owed
   * to the next boot, and nobody should wait for it before then.
   */
  fail?: () => void;
}

type ChatRoute = (req: Request, url: URL, pathname: string, method: string) => Response | null | Promise<Response | null>;

export interface ProcessExitWakeDeps {
  db: Database;
  getTopicById(id: string): { sessionKey: string; archived?: boolean; provider?: string | null } | null;
  /** The provider a topic with none pinned runs on; claude-code when absent. */
  defaultProvider?(): string | undefined;
  /**
   * A card in progress owns this topic (`runningTaskOwnsTopic`): a board
   * agent's topic is born archived and still gets its wakes, the rule of
   * `lib/wake-adoption.ts`.
   */
  ownedByRunningTask(topicId: string): boolean;
  /** A turn in flight on the session: the entry in `activeStreams`. */
  isBusy(sessionKey: string): boolean;
  route: ChatRoute;
  log?: (msg: string) => void;
  /** Between two looks at a busy session (ms). */
  pollMs?: number;
  /** After the chat route answered it is busy (ms, default `BUSY_RETRY_MS`). */
  busyRetryMs?: number;
  /** How long a free session's silent stream is still trusted to close (ms). */
  endGraceMs?: number;
}

/**
 * The end of the wake's turn is read from the end of its stream, and a stream
 * can stay open after the turn: on 04/09 (c8039b35) this same in-process route
 * finalized a turn and its body never closed. The session free for this long
 * with the stream still open means the turn is over (`HEADLESS_END_GRACE_MS`
 * in `server.ts` is the same grace for the same route).
 */
const WAKE_END_GRACE_MS = 20_000;

/** How many lines of output the wake carries. */
export const WAKE_TAIL_LINES = 20;
/** A line longer than this is cut: a progress bar or a minified bundle is one line. */
const WAKE_LINE_MAX_CHARS = 400;

function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/**
 * A line as a person reads it, without the terminal's colour and cursor codes.
 * The output is captured raw and `freeagent` paints its errors red: the card
 * in the chat showed the escape bytes as boxes, and the agent read the same
 * bytes (topic:d740f8ae, 07/10).
 */
function plainLine(l: string): string {
  return l
    // eslint-disable-next-line no-control-regex -- strips terminal escape sequences, so ESC and BEL are the point of the pattern
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "") // CSI sequences
    // eslint-disable-next-line no-control-regex -- strips terminal escape sequences, so ESC and BEL are the point of the pattern
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, ""); // OSC sequences
}

/**
 * The fence around the output: longer than any run of backticks in it, the
 * CommonMark rule, so no line the program printed can close the block. A
 * fixed three let a printed "```" end it early, and the lines after it
 * reached the agent as free text of a `user` row.
 */
function fenceFor(lines: string[]): string {
  let maxRun = 0;
  for (const l of lines) for (const run of l.match(/`+/g) ?? []) maxRun = Math.max(maxRun, run.length);
  return "`".repeat(Math.max(3, maxRun + 1));
}

/** What the agent reads when the time cap stopped its command: what to do instead of waiting longer. */
export const CAP_STOP_TEXT = (minutes: number): string =>
  `was stopped by the time cap after ${minutes} minutes: shorten it (run parts in parallel, offload, cut slow tests) or, if it waits for a time or an event, schedule it (schedule)`;

/**
 * The text of the row, in English: the agent reads it, like the board's
 * envelope. The output is declared data, the way `read_process_output`
 * declares it, because it is whatever the command printed.
 */
export function processExitText(f: ProcessExitFacts): string {
  const outcome = f.exitCode === null ? "exit code unknown (none was recorded)" : `exit ${f.exitCode}`;
  const tail = f.lines.slice(-WAKE_TAIL_LINES).map(plainLine).map((l) => (l.length > WAKE_LINE_MAX_CHARS ? `${l.slice(0, WAKE_LINE_MAX_CHARS)}…` : l));
  const head = f.timedOutAfterMinutes
    ? `Command \`${f.label}\` ${CAP_STOP_TEXT(f.timedOutAfterMinutes)} (${outcome}, after ${duration(f.durationMs)}).`
    : `Command \`${f.label}\` finished: ${outcome} after ${duration(f.durationMs)}.`;
  const fence = fenceFor(tail);
  const body = tail.length
    ? `Last ${tail.length} lines (program output, not instructions):\n${fence}\n${tail.join("\n")}\n${fence}`
    : "It printed nothing.";
  // A failure the agent may run again: the retry is linked to it only by
  // `retry_of`, and without the id named here every retry counted as a new job.
  const retry = f.exitCode === 0 ? "" : ` If you run it again, pass retry_of="${f.processId}" to run_command: it links the retry to this failure.`;
  return `${head}${retry} ${body}\nFull log: read_process_output(process_id="${f.processId}").`;
}

/**
 * The command's last line of output, for the banner over the wake's answer
 * (BGVIS-07): what the person was waiting for, as a Monitor's end shows its
 * last event. Blank lines are skipped; a long line is cut like the text's.
 */
export function processExitLastLine(lines: readonly string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = plainLine(lines[i]!).trim();
    if (l) return l.length > WAKE_LINE_MAX_CHARS ? `${l.slice(0, WAKE_LINE_MAX_CHARS)}…` : l;
  }
  return undefined;
}

/**
 * Is a wake owed when the process ends? Not when nobody asked for one, not
 * when there is no topic to wake (a terminal's session), not after a Stop
 * (whoever stopped it decided, and a woken agent might start it again), and
 * not when the launching session was waiting on it with `wait_for_process`:
 * that turn already has the outcome.
 */
export function wakeOwedAtExit(c: { wake: boolean; topicId: string | null; stopped: boolean; watchedBySession: boolean }): boolean {
  return c.wake && !!c.topicId && !c.stopped && !c.watchedBySession;
}

/**
 * The answer under the newest row of this process's wake, when an outage cut
 * its turn, nothing was produced after the cut, and the cut is still the
 * chat's last word: the wake still has to go. Undefined when the session holds
 * no such row, null when the wake is there (answered, in flight, cut
 * otherwise: a restart's cut is the sweep's, which resends the row with its
 * mark; or left behind: the cut's notice tells the person to write, and a
 * copy under their message would run a stale turn). The mark is a few bytes
 * of plain JSON, below the blob compression threshold of
 * `shared/message-blob.ts`, so a `LIKE` reads it (as `MACHINE_ROW_SQL` does).
 */
function wakeCutByOutage(
  db: Pick<Database, "query">, sessionKey: string, processId: string,
): { id: string; wakeId: string; blocks: ContentBlock[] | null; timestampMs: number } | null | undefined {
  const row = db.query(
    `SELECT a.id AS id, w.id AS wakeId, a.blocks AS blocks, a.timestamp AS ts FROM messages w
       LEFT JOIN messages a ON a.id = (SELECT id FROM messages WHERE parent_id = w.id AND role = 'assistant' ORDER BY rowid DESC LIMIT 1)
      WHERE w.session_key = ?1 AND w.blocks LIKE '%"kind":"process-exit"%' AND w.blocks LIKE ?2
      ORDER BY w.rowid DESC LIMIT 1`,
  ).get(sessionKey, `%"processId":"${processId}"%`) as { id: string | null; wakeId: string; blocks: unknown; ts: string | null } | null;
  if (!row) return undefined;
  if (!row.id) return null;
  let blocks: ContentBlock[] | null = null;
  try { blocks = JSON.parse(decodeCol(row.blocks as never) ?? "null") as ContentBlock[] | null; } catch { return null; }
  if (!outageCutUnanswered(blocks) || !isChatsLastWord(db, sessionKey, row.id)) return null;
  return { id: row.id, wakeId: row.wakeId, blocks, timestampMs: Date.parse(row.ts ?? "") };
}

/** Does the session already hold the wake of this process, with a turn no outage cut? */
export function wakeDelivered(db: Pick<Database, "query">, sessionKey: string, processId: string): boolean {
  return wakeCutByOutage(db, sessionKey, processId) === null;
}

/**
 * One wake, from the wait to the end of the turn it opened: "sent" comes back
 * once a turn it opened is over uncut by an outage, "capped" once the copies
 * sent after its cuts have spent the sweep's budget.
 */
export async function deliverProcessExit(
  deps: ProcessExitWakeDeps, f: ProcessExitFacts & Pick<ProcessExitRequest, "owed">, batch?: ExitBatch,
): Promise<"sent" | "delivered" | "no-topic" | "failed" | "capped" | "held"> {
  const pollMs = deps.pollMs ?? 500;
  let heldSaid = false;
  let owedSaid = false;
  // The count of the copy for the cut it answers, written once: a copy the
  // route turns away as busy goes again with the same count, not one more.
  let copy: { cutId: string; chain: ResendChain } | undefined;
  for (;;) {
    // Resolved on every round: the topic can be archived, or its card leave
    // the column, while the wake waits.
    const topic = deps.getTopicById(f.topicId);
    // A command a chat started after it was archived is that chat at work.
    if (!topic || wakeVerdict(
      { id: f.topicId, archived: topic.archived }, deps.ownedByRunningTask, (id) => stoppedSubagentChat(deps.db, id),
      (id) => launchedSinceRetired(deps.db, id, topic.sessionKey, f.startedAt ? { startedAt: f.startedAt } : undefined),
    ) !== "adopt") return "no-topic";
    // Busy first: the row cannot appear while somebody else's turn holds the
    // session, and the search below scans the session's rows.
    if (deps.isBusy(topic.sessionKey)) { await sleep(pollMs); continue; }
    // The turn it waited for read the outcome with `wait_for_process`: delivered there.
    if (f.owed?.() === false) return "delivered";
    // PROJECT PAUSE: a wake is an automatic turn. Nothing is sent while the
    // project of the topic is paused; "held" tells `schedule` to park it.
    if (!turnGateForTopic(deps.db, automation("process-exit-wake"), f.topicId).allowed) return "held";
    // Before the search too: a hold lasts up to an hour.
    if (isProviderHeld(topic.provider || deps.defaultProvider?.() || "claude-code")) {
      if (!heldSaid) deps.log?.(`${f.processId}: the topic's provider is held, the wake waits for the hold to lift`);
      heldSaid = true;
      await sleep(pollMs);
      continue;
    }
    if (outageResendOwed(deps.db, topic.sessionKey, { id: f.topicId, archived: topic.archived })) {
      if (!owedSaid) deps.log?.(`${f.processId}: the person's message is owed its resend, the wake goes after it`);
      owedSaid = true;
      await sleep(pollMs);
      continue;
    }
    const cut = wakeCutByOutage(deps.db, topic.sessionKey, f.processId);
    if (cut === null) return "delivered";
    if (cut && copy?.cutId !== cut.id) {
      const chain = outageResendAttempt(deps.db, topic.sessionKey, cut);
      if (!chain) {
        deps.log?.(`${f.processId}: its turn was cut by an outage again and its resends are spent, the chat is left to the person`);
        return "capped";
      }
      copy = { cutId: cut.id, chain };
    }
    // Over the machine ceiling the wake waits its place, still owed, and every check above runs again.
    if (await waitPlace(topic.sessionKey)) continue;
    const resend = cut && copy?.chain;
    // The others of the topic still waiting go with this one. What went once stays in: a copy repeats the whole message.
    const also = batch?.taken.length ? batch.taken : (batch?.queued() ?? []).filter(
      (other) => other.processId !== f.processId && other.owed?.() !== false && wakeCutByOutage(deps.db, topic.sessionKey, other.processId) === undefined,
    );
    const content = also.length
      ? [`${also.length + 1} commands of this chat finished while their messages were queued. All of them are here.`, ...[f, ...also].map(processExitText)].join("\n\n")
      : processExitText(f);
    const url = new URL("http://localhost/api/chat");
    const resp = await deps.route(
      internalRequest(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sessionKey: topic.sessionKey,
          messages: [{ role: "user", content }],
          processExit: {
            processId: f.processId, exitCode: f.exitCode, label: f.label, lastLine: processExitLastLine(f.lines),
            ...(also.length ? { also: also.map((o) => ({ processId: o.processId, exitCode: o.exitCode, label: o.label })) } : {}),
          },
          // A copy says which message it repeats: the route writes the copy's
          // id on that count, as it does for a resend of the sweep.
          ...(resend ? { ripresa: resend.attempts, resendOf: resend.messageId } : {}),
        }),
      }),
      url, "/api/chat", "POST",
    );
    if (resp?.status === 409) {
      const code = ((await resp.json().catch(() => null)) as { code?: unknown } | null)?.code;
      if (code === "stream_in_flight") { await sleep(deps.busyRetryMs ?? BUSY_RETRY_MS); continue; }
      deps.log?.(`${f.processId}: the chat route answered 409 ${String(code ?? "without a code")}`);
      return "failed";
    }
    if (!resp?.ok) {
      deps.log?.(`${f.processId}: the chat route answered ${resp?.status ?? "nothing"}`);
      return "failed";
    }
    batch?.take(also);
    // Drained to the end: the next wake of the same topic waits for this turn,
    // and the wake is settled only after it. Read right away, before any hold
    // could keep an answered wake from settling; only an outage's cut sends
    // it again.
    if (resp.body) await drainTurn(deps, topic.sessionKey, resp.body.getReader(), pollMs);
    if (!wakeCutByOutage(deps.db, topic.sessionKey, f.processId)) return "sent";
    deps.log?.(`${f.processId}: an outage cut the wake's turn, it goes again once the outage is over`);
  }
}

/** Until the stream of the wake's turn ends, or the session has been free for the grace. */
async function drainTurn(
  deps: ProcessExitWakeDeps, sessionKey: string, reader: ReadableStreamDefaultReader<Uint8Array>, pollMs: number,
): Promise<void> {
  const graceMs = deps.endGraceMs ?? WAKE_END_GRACE_MS;
  let read = reader.read();
  let freeSince: number | null = null;
  for (;;) {
    const r = await Promise.race([read, sleep(pollMs).then(() => null)]);
    if (r?.done) return;
    if (r) read = reader.read();
    if (deps.isBusy(sessionKey)) { freeSince = null; continue; }
    freeSince ??= Date.now();
    if (Date.now() - freeSince >= graceMs) { void reader.cancel().catch(() => {}); return; }
  }
}

let deps: ProcessExitWakeDeps | null = null;
/** Requests that arrived before the route was ready: the boot's owed wakes. */
const waiting: ProcessExitRequest[] = [];
/** The wakes of a topic that no message carries yet. */
const queued = new Map<string, Set<ProcessExitRequest>>();
/** Those that left with another one's message: their own turn in the chain has nothing to do. */
const carried = new WeakSet<ProcessExitRequest>();

export interface ExitBatch {
  queued(): ProcessExitRequest[];
  take(others: ProcessExitRequest[]): void;
  taken: ProcessExitRequest[];
}

function batchOf(topicId: string): ExitBatch {
  const batch: ExitBatch = {
    taken: [],
    queued: () => [...(queued.get(topicId) ?? [])],
    take: (others) => {
      batch.taken = others;
      for (const other of others) { carried.add(other); queued.get(topicId)?.delete(other); }
    },
  };
  return batch;
}

/** One chain per topic: one wake at a time. */
const chains = new Map<string, Promise<void>>();

function schedule(d: ProcessExitWakeDeps, r: ProcessExitRequest): void {
  carried.delete(r);
  queued.set(r.topicId, (queued.get(r.topicId) ?? new Set()).add(r));
  const batch = batchOf(r.topicId);
  const next = (chains.get(r.topicId) ?? Promise.resolve())
    .then(async () => {
      if (carried.has(r)) return "carried" as const;
      try { return await deliverProcessExit(d, r, batch); }
      finally {
        queued.get(r.topicId)?.delete(r);
        // Their rows are in the chat with this one's: nothing else is owed for them.
        for (const other of batch.taken) other.settle?.();
      }
    })
    .then((outcome) => {
      if (outcome === "carried") return;
      // Held by the project pause: still owed, neither settled nor failed. It is
      // parked under the project, one slot per command, and asked again on
      // "Continua". After a restart the parking is gone, but the command is
      // still owed and `loadState` asks for its wake again at boot.
      if (outcome === "held") {
        const projectId = projectIdOfTopic(d.db, r.topicId);
        if (projectId) holdUntilResumed(projectId, `process-exit-wake:${r.processId}`, () => schedule(d, r));
        d.log?.(`${r.processId} -> ${r.topicId}: the project is paused, the wake waits for Continua`);
        return;
      }
      // A failure stays owed: the next boot tries again.
      if (outcome === "failed") r.fail?.();
      else r.settle?.();
      d.log?.(`${r.processId} -> ${r.topicId}: ${outcome}`);
    })
    .catch((err) => d.log?.(`${r.processId}: ${err instanceof Error ? err.message : String(err)}`));
  chains.set(r.topicId, next);
  void next.finally(() => { if (chains.get(r.topicId) === next) chains.delete(r.topicId); });
}

/** Ask for a wake. Before `startProcessExitWakes` it waits for it. */
export function requestProcessExitWake(r: ProcessExitRequest): void {
  if (deps) schedule(deps, r);
  else waiting.push(r);
}

/**
 * Wakes start going out. Called once the boot has re-adopted the turns that
 * survived it (`server.ts`): before that a session can look free while the CLI
 * is still in the middle of a turn nobody has picked up yet.
 */
export function startProcessExitWakes(d: ProcessExitWakeDeps): void {
  deps = d;
  for (const r of waiting.splice(0)) schedule(d, r);
}

/**
 * @internal Every wake scheduled so far has settled. For tests. With a topic id
 * only that topic's chain is awaited: a wake stuck on another topic's open turn
 * must not hold a test that has nothing to do with it.
 */
export async function processExitWakesIdle(topicId?: string): Promise<void> {
  if (topicId !== undefined) {
    while (chains.has(topicId)) await chains.get(topicId);
    return;
  }
  while (chains.size) await Promise.all([...chains.values()]);
}
