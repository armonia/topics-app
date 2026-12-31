/**
 * THE WORK A CLOSED TURN LEFT RUNNING, as the client reads and keeps it.
 *
 * `GET /api/topics/streaming` answers three kinds of rows: a reply in progress
 * (`streaming`), one parked on a question (`waiting`), and a chat with no turn
 * open whose last turn left an Agent, a Bash or a Monitor running
 * (`background`). The first two are turns; the third is not, and it must never
 * be read as one: `reconcileServerStreams` and the composer would treat the
 * chat as mid-reply, queue the next message and reopen a turn that is over.
 *
 * So the reading rule lives here, in one pure function, and the background
 * rows go to a set (per session, for the composer's Stop) and a map (per
 * topic, for the glyphs, the chat line and the agent list) of their own.
 *
 * A NEW TURN DOES NOT END THE WORK. A turn row carries, as `background`, the
 * work an earlier turn of the same session still runs: it enters the per-topic
 * map, so the chat line keeps naming it, and not the per-session set, because
 * with a turn open the composer's Stop is the turn's.
 */
import type { BackgroundTaskSummary, BackgroundWorkDetail } from '../../../shared/background-work';

/** A chat waiting on background work: the session that owns it, its tasks and the last news. */
export type TopicBackgroundWork = BackgroundWorkDetail & { sessionKey: string };

/** One row of the poll, as loosely as it arrives. */
export type StreamingRowInput = {
  topicId?: string;
  sessionKey?: string;
  state?: string;
  tasks?: BackgroundTaskSummary[];
  lastSignalAt?: number;
  /** On a turn row: the work an earlier turn left running, still going. */
  background?: { tasks?: BackgroundTaskSummary[]; lastSignalAt?: number };
};

/** The per-topic entry of a row's work, as loosely as the row carries it. */
function workOf(sessionKey: string, w: { tasks?: BackgroundTaskSummary[]; lastSignalAt?: number }): TopicBackgroundWork {
  return {
    sessionKey,
    // A server older than the task list sends none: nothing is named.
    tasks: Array.isArray(w.tasks) ? w.tasks : [],
    lastSignalAt: typeof w.lastSignalAt === 'number' ? w.lastSignalAt : 0,
  };
}

/**
 * Does the composer's Stop apply to this work? It stops the CLI's own (the
 * route's `stopBackgroundOnly` asks the provider), so a chat that runs only
 * `run_command` processes has nothing for it: offered there, the Stop answered
 * "nothing to stop" and the commands ran on. Their Stop is in the Processes
 * pane the line opens (BGVIS-07). No task listed is the CLI about to resume.
 */
export function composerStopsWork(tasks: ReadonlyArray<BackgroundTaskSummary>): boolean {
  return tasks.length === 0 || tasks.some((t) => t.type !== 'command');
}

/** Kinds whose Stop is not the composer's: a `run_command`, a sub-agent, and the waits outside the CLI (BGVIS-11). */
const NOT_STOPPED_BY_COMPOSER = new Set(['command', 'subagent', 'card-wait', 'local', 'mail', 'scheduled']);

/**
 * The same rule on the attention state's tasks: the composer's Stop applies
 * when one of them is the CLI's own (not a `run_command`, whose Stop is in the
 * Processes pane, nor a card, a mail or a scheduled job the chat waits on,
 * which no Stop of the CLI ends). No task, no Stop: unlike the poll's row, an
 * empty task list here means nothing is running.
 */
export function composerStopsTasks(tasks: ReadonlyArray<{ kind: string }>): boolean {
  return tasks.some((t) => !NOT_STOPPED_BY_COMPOSER.has(t.kind));
}

/**
 * What a chat with no turn open is waiting on, for its tab and its sidebar row
 * (BGVIS-10). The glyph of a closed turn must not read as «writing»: it says
 * WHAT is awaited, in this order of what the person would act on first.
 *
 *   subagent   a `spawn_agent` child works for the chat (its answer wakes it)
 *   process    a `run_command` process will wake the chat at its end
 *   card       a board card the chat waits on (task kind `card-wait`)
 *   mail       a reply by mail the chat waits for (task kind `mail`)
 *   local      a file, a process or a launchd job on the server's machine (task kind `local`)
 *   scheduled  a wake the chat scheduled for itself (task kind `scheduled`)
 *   job        the CLI's own task (an Agent, a Bash, a Monitor, a Workflow)
 *   resuming   nothing is named: a report is waking the chat right now
 *
 * Every one of them is the `pending` loader (`loaderState.ts`): the chat waits
 * on something that is not the person. The server names the last three task
 * kinds; an older server never sends them and they fold into `job`.
 */
export type WaitingOn = 'subagent' | 'process' | 'card' | 'mail' | 'local' | 'scheduled' | 'job' | 'resuming';

/** The task kind the server writes for each named wait (`shared/attention` `AttentionTask.kind`). */
const KIND_OF_WAIT: ReadonlyArray<readonly [string, WaitingOn]> = [
  ['subagent', 'subagent'],
  ['command', 'process'],
  ['card-wait', 'card'],
  ['mail', 'mail'],
  ['local', 'local'],
  ['scheduled', 'scheduled'],
];

/** A command it left running, as the engine or the CLI names it. */
const COMMANDS = new Set(['command', 'bash']);
/** A command of its own still runs: work, where every other kind is a wait. */
export const runsCommand = (tasks: ReadonlyArray<{ kind: string; recurring?: boolean }>): boolean => tasks.some((t) => COMMANDS.has(t.kind) && !t.recurring);

export function waitingOnOf(tasks: ReadonlyArray<{ kind: string; recurring?: boolean }>): WaitingOn {
  const counting = tasks.filter((t) => !t.recurring);
  for (const [kind, on] of KIND_OF_WAIT) {
    if (counting.some((t) => t.kind === kind)) return on;
  }
  if (counting.some((t) => t.kind !== 'wake')) return 'job';
  return 'resuming';
}

export interface StreamingSnapshot {
  /** Topics with a turn open, answering or parked on a question. */
  streamingTopics: Set<string>;
  /** The same turns by session: what the self-heal compares against. */
  streamingSessions: Set<string>;
  /** Topics whose open turn waits for an answer. */
  waitingTopics: Set<string>;
  /** Sessions with background work only: the composer offers their Stop. */
  backgroundSessions: Set<string>;
  /** The same work by topic, with what it is. */
  backgroundTopics: Map<string, TopicBackgroundWork>;
}

/**
 * The reading rule of the poll. `waiting` is an OPEN turn and stays among the
 * streaming ones, or the self-heal would close a chat parked on a question; a
 * background row never enters them.
 */
export function readStreamingSnapshot(rows: ReadonlyArray<StreamingRowInput>): StreamingSnapshot {
  const snap: StreamingSnapshot = {
    streamingTopics: new Set(),
    streamingSessions: new Set(),
    waitingTopics: new Set(),
    backgroundSessions: new Set(),
    backgroundTopics: new Map(),
  };
  for (const s of rows) {
    if (s.state === 'background') {
      if (!s.sessionKey) continue;
      const work = workOf(s.sessionKey, s);
      if (composerStopsWork(work.tasks)) snap.backgroundSessions.add(s.sessionKey);
      if (s.topicId) snap.backgroundTopics.set(s.topicId, work);
      continue;
    }
    if (s.state !== 'streaming' && s.state !== 'waiting') continue;
    const work = s.background && s.sessionKey ? workOf(s.sessionKey, s.background) : null;
    if (work && work.tasks.length > 0 && s.topicId) snap.backgroundTopics.set(s.topicId, work);
    if (s.topicId) snap.streamingTopics.add(s.topicId);
    if (s.sessionKey) snap.streamingSessions.add(s.sessionKey);
    if (s.state === 'waiting' && s.topicId) snap.waitingTopics.add(s.topicId);
  }
  return snap;
}

function sameWork(a: TopicBackgroundWork, b: TopicBackgroundWork): boolean {
  return a.sessionKey === b.sessionKey
    && a.lastSignalAt === b.lastSignalAt
    && a.tasks.length === b.tasks.length
    && a.tasks.every((t, i) => t.type === b.tasks[i].type && t.description === b.tasks[i].description && t.startedAt === b.tasks[i].startedAt
      && t.processId === b.tasks[i].processId && t.wakes === b.tasks[i].wakes);
}

/**
 * The next per-topic map, keeping every entry that did not change, and the
 * previous map itself when nothing did: every sidebar row and tab selects its
 * own entry, and a poll that brings no news must not re-render them.
 */
export function mergeBackgroundWork(
  prev: ReadonlyMap<string, TopicBackgroundWork>,
  next: ReadonlyMap<string, TopicBackgroundWork>,
): ReadonlyMap<string, TopicBackgroundWork> {
  let changed = prev.size !== next.size;
  const out = new Map<string, TopicBackgroundWork>();
  for (const [id, work] of next) {
    const old = prev.get(id);
    if (old && sameWork(old, work)) out.set(id, old);
    else { out.set(id, work); changed = true; }
  }
  return changed ? out : prev;
}
