/**
 * The machine's load as a tree (`GET /api/usage/consumption/tree`): machine,
 * Topics and the rest, project, session, sub-agent, command, process. One row
 * shape at every depth, and every level under the root is the sum of its
 * children. The server sends kinds and proper names; the words are the
 * client's.
 *
 * `null` means NOT MEASURED, never zero.
 */

export type ConsumptionNodeKind =
  | 'machine' | 'topics' | 'other' | 'unattributed'
  | 'project' | 'card' | 'chat' | 'channel' | 'terminal' | 'subagent'
  | 'command' | 'process'
  /** This session's slice of a process several sessions use at once. */
  | 'share'
  /** CPU of processes that started and ended since the previous reading. */
  | 'ended'
  /** What the server runs for nobody's chat: hooks, scheduled deliveries. */
  | 'automations'
  /** Processes left detached, placed on their project by the folder they run in. */
  | 'detached'
  /** Topics' own processes no session uses. */
  | 'service'
  /** The desktop app and its web pages. */
  | 'app'
  | 'program'
  /** The rows past the longest list, folded into one so the sum holds. */
  | 'more'
  /** `unattributed`: processes left detached and collected by the system. */
  | 'collected'
  /** `unattributed`: kernel time and whatever no process accounts for. */
  | 'kernel';

export type ConsumptionNodeState = 'working' | 'waiting' | 'queued' | 'idle';

export interface ConsumptionQueueReason {
  /** `check-slot`: a command in line for a heavy slot. `memory`: a card waiting for room. `node`: a card in line for another machine. */
  code: 'check-slot' | 'memory' | 'node';
  position: number | null;
}

export interface ConsumptionNode {
  /** Stable across readings, so a surface can keep rows where they are. */
  id: string;
  kind: ConsumptionNodeKind;
  /** A proper name (project, chat, card, program, command line); null when the kind says it all. */
  title: string | null;
  /** % of the whole machine. */
  cpuPct: number | null;
  memMB: number | null;
  startedAt: number | null;
  state: ConsumptionNodeState | null;
  reason: ConsumptionQueueReason | null;
  /** Points of the weekly quota spent in the last 24 h, in %. */
  quotaPct: number | null;
  /** Set when the work runs on another machine: shown under its session, never added to this one. */
  elsewhere: 'cloud' | 'pc' | null;
  /** How many processes or items a folded row stands for. */
  count: number | null;
  /** What the row opens and stops. */
  open: { cardId?: string; boardId?: string; topicId?: string; sessionKey?: string; terminalId?: string } | null;
  children: ConsumptionNode[];
}

export interface ConsumptionTreeAnswer {
  at: number;
  /** The seconds the CPU was measured over; null on a first reading (no CPU yet). */
  windowS: number | null;
  /** The machine, or the asked session's branch; null where processes cannot be read. */
  root: ConsumptionNode | null;
  /** How far the raw readings added up past the measured total, in points of the machine; the rows were brought back by that much. */
  overPct: number | null;
}
