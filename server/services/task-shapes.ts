/**
 * server/services/task-shapes.ts - the DATA SHAPES of a board task, split out
 * of `tasks.ts`.
 *
 * WHY, measured. `check:bloat` exists because a file two people cannot edit at
 * the same time is a lock (the reasoning is at the top of
 * `scripts/check-bloat.ts`). `tasks.ts` crossed its ceiling by two lines at
 * 5.763, and 407 of those lines were these four declarations: the row a task
 * IS, plus the three inputs that create it, patch it and list it. They are the
 * contract that the routes, the client and the tests read; the service is what
 * implements that contract. Keeping them at the same address meant a branch
 * adding one column met a branch rewriting dispatch logic, for no reason other
 * than the filename.
 *
 * `tasks.ts` re-exports all four, so every existing import keeps working.
 */
import type { CardWorkFields } from "../../shared/work-measure";
import type { AutoMergeIntent, CardOwnership } from "../../shared/step-owners";
import type { WaitOnPerson } from "../../shared/waits-on-person";
import type { CardReviewPlace } from "../../shared/review-place-field";
import type { CardAsks } from "../../shared/open-questions";
import type { ChannelKind, ChannelPlace } from "../../shared/channel-origin";
import type { CheckRun } from "./review-checks";
import type { CheckStep } from "../../shared/check-steps";
import type { TaskLabelRow } from "../../shared/task-labels";
import type {
  TaskStatus,
  CardComment,
  BlockerRef,
  SubtaskWork,
  QueueReason,
  TaskWeight,
  DispatchMemoryQueueCard,
} from "../../shared/board";

export interface Task extends CardWorkFields, CardAsks {
  id: string;
  projectId: string;
  text: string;
  description: string | null;
  /**
   * The first characters of `description`, and what the CARD actually draws:
   * the box clips it to two lines, and the feed used to ship 470 KB of full
   * text (out of 1.4 MB) just so the client could shorten it.
   *
   * Always present, even when `description` is too: the `list` path computes it
   * with a SQL `substr`, the single-row paths by slicing the string. Whoever
   * draws a card reads THIS; whoever opens the detail reads `description`,
   * which `svc.get` carries whole.
   */
  descriptionPreview: string | null;
  status: TaskStatus;
  priority: number;
  kanbanOrder: number;
  assignedTo: string | null;
  /**
   * The PERSON and DEVICE that actually wrote the most recent collaborator
   * comment on this task (`guest:<deviceId>` rows, resolved through
   * `devices`/`people` the same way `TaskComment.actorPersonName` is — see
   * `resolveGuestActor`). Deliberately separate from `assignedTo` (free text,
   * chosen by a human) and from `machineId` (the fleet node an agent runs on):
   * a collaborator EDITING a shared task is neither of those, and collapsing
   * them is the exact confusion card ef40fa34 asks to undo. `null` when no
   * collaborator has written on this task (the common case today: activity
   * needs a `comment`/`edit` grant, see change `collaborator-activity`).
   */
  lastActorPersonName?: string | null;
  lastActorDeviceName?: string | null;
  /** The guest who requested this run. Distinct from author and assignee. */
  runInitiatorPersonId?: string | null;
  runInitiatorPersonName?: string | null;
  runInitiatorDeviceId?: string | null;
  runInitiatorDeviceName?: string | null;
  /** The immutable authorization copied onto the queued task. */
  delegatedStartCapabilityId?: string | null;
  /** Human-readable execution computer; machineId remains the stable key. */
  runComputerName?: string | null;
  dueDate?: string;
  /**
   * The scheduled run outside Topics that does this card's work: who (a name)
   * and when (ISO, null = recurring or unknown). ON THE WIRE only when set.
   * While present the dispatcher never claims the card.
   */
  scheduled?: { by: string; at: string | null };
  /**
   * «Rimanda a»: a card parked in `backlog` with a future instant (ISO) that
   * releases it back to `todo` on its own, once the instant passes. ON THE
   * WIRE only when set — absent means no pending wake.
   */
  wakeAt?: string;
  /**
   * When a server shutdown cut this card's turn in half.
   *
   * ON THE WIRE, not in the fixed body: it travels only when it has a value,
   * and absent means "no shutdown ever cut this card", which is the normal
   * case. Its reader is the terminal pane of the session that died with it.
   */
  interruptedAt?: string;
  chatId?: string;
  createdAt: string;
  completedAt?: string;
  updatedAt: string;
  /**
   * ON THE WIRE, not in the fixed body: it travels only when it has a value.
   * Here `null` is not a state - absent and never-checked are the same thing.
   */
  claudeTaskId?: string;
  assignedTopicId: string | null;
  /** The card's own chat, kept across requeues and after done (KANBAN-150). Null = it never had one. */
  topicId?: string | null;
  /** null = never dispatched; queued | starting | working | needs_input. */
  dispatchState: string | null;
  dispatchAttempts: number;
  dispatchError: string | null;
  /** Transient queue position carried by task:updated, never persisted. */
  dispatchQueue?: DispatchMemoryQueueCard | null;
  /** Agent-declared external-condition wait: while this timestamp is in the
   *  future the task sits in `todo` (chip `waiting`) and is NOT dispatch-eligible;
   *  the tick re-claims it once the window passes. null = no wait. */
  dispatchDeferredUntil: string | null;
  /**
   * Declared waits counted on a scale of THEIR own, not on attempts.
   *
   * `waitStreak` is the number of consecutive waits for the same reason,
   * `waitReason` is that reason normalised (it changes => the streak restarts
   * at one) and `waitSince` is when the streak began. Past either cap
   * (`WAIT_STREAK_CAP`, `WAIT_SERIES_MAX_MS`) the task parks with a
   * `waited_out` chip: stopped, yes; failed, no.
   */
  waitStreak: number;
  waitReason: string | null;
  waitSince: string | null;
  /**
   * How hard this task bites the MACHINE while it runs (migration 090), as the
   * classifier read it the last time the task was dispatched. `null` = never
   * classified, and every gate treats that as `light` - which is how the
   * dispatcher behaved before the weight existed.
   */
  dispatchWeight: TaskWeight | null;
  /** Parent task (nested subtask, unlimited depth). Set at creation only. */
  parentTaskId: string | null;
  /** Reviewable output (http/https URL) shown in the task's review panel. */
  outputUrl?: string;
  /**
   * Result of the last server-side probe on output_url.
   * - `'live'`    : the probe answered 2xx/3xx
   * - `'dead'`    : the probe does not answer, or answers 4xx/5xx
   * - `'unknown'` : never probed (the default after the migration)
   * `null` = no output_url, the field does not apply.
   */
  urlProbeStatus: 'live' | 'dead' | 'unknown' | null;
  /** Timestamp of the last probe (ISO string). */
  /**
   * ON THE WIRE, not in the fixed body: it travels only when it has a value.
   * Here `null` is not a state - absent and never-checked are the same thing.
   */
  urlProbeCheckedAt?: string;
  /** Screenshot of the delivery (absolute allowlisted path, served by
   *  /api/media) - the thumbnail on the Kanban card. */
  previewImage: string | null;
  /** THE OTHER evidence attached in the thread, for the card's carousel.
   *
   *  ABSENT, not empty, when there is none. The gate on list weight (`lean
   *  projection`, 1750 bytes per task) caught me: two always-present fields
   *  cost 7 bytes per task on EVERY response, for a case that concerns one card
   *  in ten. `[]` and `undefined` read the same downstream - the client does
   *  `?? []` - but only one of them travels. */
  previewImages?: string[];
  /**
   * The preview was RETIRED because it was not evidence (a duplicate, a
   * placeholder, a mistake). It is a state of the card, not a message in the
   * thread: it clears itself as soon as a new preview arrives, which a note
   * written once cannot do. `null` = it never happened.
   */
  previewRetiredAt: string | null;
  previewRetiredReason: string | null;
  /** Paths the retirement rejected: back neither as cover nor as a slide. */
  previewRejected: string[];
  /** Dispatch contract: deliver a PLAN to review before implementing. */
  planFirst: boolean;
  /**
   * What the card needs from the machine that runs it (MACHINE-20): tokens
   * like `os:macos`, `tool:git`, `secret:NAME`. Absent = undeclared, and the
   * dispatcher reads the text for this Mac's paths instead.
   */
  requires?: string[];
  /** THE comment that IS the plan (the "Piano" tab renders this one, not
   *  whichever comment happens to be last). `addComment` writes it when it
   *  recognises the plan-first contract; `null` on tasks born before this
   *  pointer existed. */
  planCommentId?: string;
  /** When the current claim started (dispatcher CAS) - the live "it is taking
   *  this long" ticker anchors here while a turn runs. */
  inProgressAt?: string;
  /** Agent effort over every turn: work ms (`workedMs`) and tokens. agentTokens = input+output+cacheWrite
   *  (dedup); cache READS ride separately, they dominate consumption but aren't "work". */
  agentMs: number;
  agentTokens: number;
  agentCacheReadTokens: number;
  /**
   * What the agent has SPENT on this card, in USD cents.
   *
   * Not derivable from the tokens above: the same million tokens is worth 12 to
   * 49 USD depending on the model and on how much of it was a cache re-read, so
   * a client that multiplied tokens by a rate would print a number nobody can
   * reconcile with a bill. Priced once, server side, with the price list that
   * already exists (server/usage/pricing.ts).
   *
   * Zero can mean two different things and the difference matters: no work yet,
   * or work whose model has no price list. The second one is counted apart (see
   * `agent_spend.unpriced_cost_tokens`) so it can be SHOWN instead of silently
   * billed as free.
   */
  agentCostCents: number;
  /** Nobody chose a priority: the dispatched agent evaluates and sets one. */
  priorityAuto: boolean;
  /** Model override for the agent topic. null = auto (provider default). */
  model: string | null;
  /**
   * AICTRL-01 routing switch (migration 20260922180000). null = never set
   * explicitly (legacy `topics:<model>` still reads as ON). Never rewrites
   * `model`/`provider` — only whether the run routes through the Topics
   * native engine targeting them.
   */
  topicsRouting?: boolean | null;
  /** Automatic effort paired with a concrete model. Cleared on a manual model change. */
  modelEffort?: string;
  /**
   * WHERE the card runs (KANBAN-76). `null` = this machine, which is every
   * card that exists today. A non-null id names a PAIRED node: the dispatcher
   * mirrors the card onto it instead of opening a worktree here. The choice is
   * a person's, with one exception: the overflow moves a card held by this
   * machine's memory floor (`dispatch-overflow.ts`), and stamps `overflowedAt`.
   */
  machineId: string | null;
  /**
   * "This Mac only": the card touches this machine itself (local processes,
   * Jarvis, sessions, macOS), so the overflow dispatch never moves it. An
   * explicit mark set by a person, never guessed from the text.
   */
  stayLocal: boolean;
  /**
   * ON THE WIRE only when set: when the dispatcher moved the card off this
   * machine because its memory floor held it (`dispatch-overflow.ts`). With
   * `runComputerName` it is the chip's «moved to Cloud: Mac full».
   */
  overflowedAt?: string;
  /** ON THE WIRE only while it holds: the node an empty run came back from, which the overflow skips. */
  overflowSkipMachine?: string;
  /** ON THE WIRE only while it holds: every node this card came back from (empty run, no model), all skipped. */
  overflowSkipMachines?: string[];
  /**
   * ON THE WIRE only when set: on a node's MIRROR card, the branch its worktree
   * is born from instead of main (the origin card's own delivery branch, sent
   * along by `CreateRunBody.baseBranch`).
   */
  baseBranch?: string;
  agentId?: string;
  /**
   * ON THE WIRE only when set: the delivery branch the card had when it went
   * back to the queue (review/done -> todo, a reject). Going back clears
   * `deliveryBranch` with the rest of the snapshot; this is what a run on
   * another machine starts FROM (`carriedBranch`).
   */
  priorBranch?: string;
  /** Every delivery branch the card left behind (history behind `priorBranch`). */
  pastDeliveryBranches?: string[];
  /**
   * ON THE WIRE only when set: the files the card's worktree held WITHOUT a
   * commit when it went back to the queue. Going back clears
   * `deliveryUncommittedFiles`, the files stay here: the overflow keeps the card.
   */
  priorUncommittedFiles?: number;
  /** WHO opened the card: `human`, `agent:<name>`, `cron:<name>`; `null` = born before the field. */
  createdBy: string | null;
  /** Channel or session the card was opened from; absent = born before the field or an internal path. */
  createdSource?: string;
  /** The executable acceptance bar, when the card has one. */
  bar?: string;
  /**
   * What an agent's card still lacks to finish on its own (`shared/agent-card-contract.ts`),
   * recomputed on read. Absent = complete, or not subject to the contract.
   */
  createdMissing?: string[];
  /** The chat the card came from, only while that chat still exists. Display only: it grants nothing. */
  openerTopicId?: string;
  /** That chat's name. */
  openerName?: string;
  /** The always-on agent that chat belongs to (`shared/agent-home.ts`), when it is an agent's chat. */
  openerAgent?: string;
  /**
   * The Jarvis channel the work came from, only while that chat exists: the linked
   * channel chat (`channel_topic_id`), else the opener chat when it is a channel chat.
   * `agent` is the agent answering in it. Display only: it grants nothing and wakes nothing.
   */
  channel?: { topicId: string; name: string; kind: ChannelKind; place?: ChannelPlace; agent?: string };
  /**
   * The workflow column the card sits in when it is not the default one of its
   * status (today only `ci`; `shared/workflow.ts`).
   * Absent = the default column: every card on a board with the default
   * workflow, so those rows read exactly as before.
   */
  stage?: string;
  /** The question for the person a delivery carried. Absent = none. */
  humanAsk?: string;
  /** Who decided the work goes to main ('human' | 'auto'); kept across a bounce. Absent = nobody yet. */
  landIntent?: "human" | "auto";
  /** The commit the decision to land was taken on. */
  landIntentCommit?: string;
  /**
   * Per-card override of the board's `dispatchAutoMerge` switch, chosen BEFORE
   * the land (unlike `landIntent`, which records who decided AFTER one
   * happened). `board` follows the board's switch; `yes`, `no` and `ai_ask` are
   * the card's own `approval` (`shared/step-owners.ts`), set by a person only.
   */
  autoMergeIntent: AutoMergeIntent;
  /** Who does each step (KANBAN-RECON-03); absent on a reduced schema. */
  ownership?: CardOwnership;
  /** The effort the task actually ran with (from the agent's topic). Read
   *  only: with the board on `auto` this is the only place the choice shows. */
  effort: string | null;
  /** Dependency: not dispatch-eligible until this task is done/archived. */
  blockedByTaskId: string | null;
  /**
   * The same blocker, RESOLVED from the DB. The client's "waiting on" chip is
   * drawn from here: the board list (one project, `rootsOnly`, not archived) is
   * not a reliable source for the blocker's title, so whoever has the DB at
   * hand resolves it. `null` = no link, or the row pointed at no longer exists
   * (an orphan edge).
   */
  blockedBy: BlockerRef | null;
  /**
   * Who works this subtask when it has no agent of its own - DERIVED from the
   * chain of parents, not from a column. `null` = the question does not arise
   * (not a subtask, not in progress, or it already has a topic/chip).
   *
   * It separates the two faces of an `in_progress` card with neither topic nor
   * chip: an ancestor works it inside its own turn (`parent-turn`, the intended
   * flow and the norm), or nobody works it (`unattended`, rare but real - and
   * invisible until now, because orphan recovery filters on the dispatch chip
   * which in this shape is absent).
   */
  subtaskWork: SubtaskWork | null;
  /**
   * The other half of the link: how many tasks are waiting on THIS one, counted
   * on the DB. The "N waiting" chip on the card is drawn from here, for the
   * same reason as `blockedBy`: the board list is a single project, `rootsOnly`,
   * not archived - a dependent that is a subtask or lives in another project
   * does not appear in it, and counting that list made the link vanish from
   * exactly the card where you decide whether to close the work.
   *
   * It counts LIVE dependents: not archived and not `done` - the ones the
   * dispatch gate still holds back, and that start again when this one closes.
   */
  waitingOnCount: number;
  /**
   * The last word in the thread is an unanswered question.
   *
   * Derived on every read, never a column: the wait ends when somebody answers,
   * and a value written to the DB would stay lit over a turn that had already
   * resumed. It feeds the "waiting on you" chip when the live event is gone -
   * after a server restart, or for a client that connected later. KANBAN-71.
   */
  awaitingAnswer: boolean;
  /** Why this card waits for a person, over the whole text; absent when it waits for no one. In review it follows `reviewPlace`. */
  waitOnPerson?: WaitOnPerson;
  /** IN REVIEW only: it asks a person, or it goes on by itself (`shared/review-place.ts`). Every count reads it, through `cardWaitsOnPerson`. */
  reviewPlace?: CardReviewPlace;
  /** The class the question for the person was asked under (`shared/ask-class.ts`); absent = none declared. */
  humanAskClass?: string;
  /**
   * WHY this card is stuck in `todo`, in a sentence already written. `null`
   * outside `todo`, or with an agent already in flight (there the dispatch chip
   * speaks).
   *
   * It arrives RESOLVED from the server for the same reason as `blockedBy` and
   * `waitingOnCount`, plus one that is its own: the decision not to dispatch is
   * the dispatcher's, and a client deducing it from the fields would state
   * yesterday's rule with a confident face the day that rule changes. Two of
   * the three ingredients are not even on the row - the dispatch switch and the
   * position in the queue, which is machine-wide while the client's list is a
   * single project.
   *
   * It has NOTHING to do with the `visibile`/`invisibile`/`decisione` labels:
   * those say WHO closes the card and are derived at delivery. This one says
   * why it has not started yet.
   */
  queueReason: QueueReason | null;
  /** Branch the task delivered on, snapshotted at the transition into `review`. */
  deliveryBranch: string | null;
  /** Branch tip at delivery time — the handle that outlives the reaped branch. */
  deliveryCommit: string | null;
  /**
   * The tip a review SENT BACK, kept so the same tip handed in again is read as
   * "no work done" instead of a new delivery. Absent in the list projection,
   * which does not select the column: read it from `svc.get`, never from a feed row.
   */
  priorCommit?: string | null;
  reviewAt: string | null;
  deliveryFilesChanged: number | null;
  deliveryInsertions: number | null;
  deliveryDeletions: number | null;
  /**
   * Files changed in the worktree and NEVER committed, counted at delivery.
   * `null` = nobody could measure it, which is not zero: the three numbers
   * above count commits only, so a turn that ended before committing scored
   * zero everywhere and the card read as "nothing was produced".
   */
  deliveryUncommittedFiles: number | null;
  /** Landing audit verdict: is the delivered content actually on main?
   *  null = never audited (pre-audit task, or no delivery recorded). */
  landingState: "landed" | "unlanded" | "unverifiable" | "unpushed" | null;
  /**
   * ON THE WIRE, not in the fixed body: it travels only when it has a value.
   * Here `null` is not a state - absent and never-checked are the same thing.
   */
  landingCheckedAt?: string;
  /** Deploy proposed at approve (see `BoardSettings.deployCommand`). `null` =
   *  never proposed; the "Deploya ora" button only renders on `'proposed'`. */
  deployState: "proposed" | "running" | "deployed" | "failed" | null;
  /** Command frozen at propose time, so a later settings edit cannot change
   *  what a pending "Deploya ora" is about to run. */
  deployCommandAtPropose?: string;
  /**
   * Result of the pre-review checks. null = never run (board without checks,
   * task without a worktree, tasks older than the gate) - which is NOT a green
   * and must not be drawn as one. 'running' while the server executes them.
   */
  checksState: "running" | "pass" | "fail" | "unknown" | null;
  /** How far the run of checks has got, while `checksState` is `running`.
   *  ABSENT when no run is in flight or when progress is unknown: a zero here
   *  would say "no command done", which is a different claim, and an explicit
   *  `null` would cost bytes on every task for a rare case. */
  checksProgress?: { done: number; total: number; steps?: CheckStep[] } | null;
  /** The pull request and the CI run a `github-ci:` row is waiting on, while it
   *  waits. They exist within seconds of the push and used to reach the card
   *  only inside the verdict's tail, a quarter of an hour later. ABSENT for the
   *  same reason as `checksProgress`: no wait, nothing to say. */
  checksCi?: { prUrl: string; runUrl?: string } | null;
  checksAt: string | null;
  /** The commit they ran on: if the branch moved on, a 'pass' has expired. */
  checksCommit: string | null;
  /** Evidence for the reviewer: command by command, result, duration and the tail of the output. */
  checks: CheckRun[] | null;
  /**
   * Who last moved the task into review. `'system'` is the case that changes
   * the reviewer's question: it is not a delivery, it is a turn that ended
   * badly (attempts exhausted, a model that refuses) and that somebody has to
   * look at - and there may be no deliverable underneath at all. null = it
   * never went through there.
   */
  deliveredBy: "agent" | "human" | "system" | null;
  /** Why, in a form code can read. Only for `deliveredBy === 'system'`; the
   *  full prose stays in the thread's system comment. */
  deliveredReason: "retries_exhausted" | "model_refused" | "fanout" | "parked_children" | "pr_closed" | null;
  /**
   * Who last brought the card to `done`. `'human'` = a decision of the person
   * who owns the board
   * (an approval in review, or a drag on the board), and it counts as one: an
   * agent does not override it. `'agent'` = a checklist step the agent closed
   * by itself, never through a review - that one stays its own and it may
   * reopen it. null = never closed, or history without an approval (migration
   * 097 fills in only what it can prove).
   */
  doneActor: "human" | "agent" | "system" | null;
  /**
   * The card LEFT `done`: when, by whose hand and in what role. It lives until
   * the card is `done` again (then the cycle closes and the mark is cleared).
   * It is the trace that was missing - the reason for a reopening lived in the
   * thread, and whoever looked at the column saw only a hole where a finished
   * thing had been.
   */
  reopenedAt: string | null;
  reopenedBy: string | null;
  reopenedActor: "human" | "agent" | "system" | null;
  /** Dispatch in the BLOCKER agent's conversation instead of a fresh topic. */
  reuseBlockerContext: boolean;
  /** The pull request (by number, in the project's repository) this card waits to see merged. */
  /** Present only while the card waits for a pull request: a list pays no bytes for it otherwise. */
  blockedByPr?: number | null;
  /** Direct-children counters (filled by list/get for board badges). */
  subtaskCount: number;
  subtaskDoneCount: number;
  /** Steps under this card, at any depth, in review waiting on a person
   *  (`awaitsHuman`). Absent when none: the columns hold roots only, so this
   *  is how a parent in backlog says a step of its asks for approval. */
  subtaskReviewCount?: number;
  /** Human interactions in the thread: comments authored by 'user' (kind
   *  'comment') — excludes the AI/agent, system notes and status events. Filled
   *  by list/get; the card shows it as a "how many messages did I send" count. */
  userCommentCount: number;
  /**
   * The labels (migration 100), with WHO wrote them. `visibile`, `decisione`
   * and `invisibile` decide who closes the card and are DERIVED from the diff
   * at delivery; the rest (`bugfix` `feature` `chore` `misura`) are there to
   * filter. The vocabulary and the rule live in `shared/task-labels.ts` - here
   * there is only the reading.
   */
  labels: TaskLabelRow[];
  /**
   * The last SPOKEN comments of the thread (up to three), oldest to newest.
   * `kind: 'status'` and `kind: 'service'` stay out: they are the history of
   * the transitions and the dispatcher's bookkeeping, not anybody's words - the
   * same cut (`isThreadSpeech`) the client uses to choose which pair to show on
   * the card.
   *
   * It exists because the board opened a full `GET /api/tasks/:id` for EVERY
   * card in review just to read the bottom of the thread, and that detail loads
   * the WHOLE thread. It rides on every payload - including the writes the
   * server echoes over the WS - for the same reason as `waitingOnCount`: a
   * field filled only by `list`/`get` would go dark on every WS round until the
   * next fetch.
   *
   * EMPTY outside review: that is the only column that draws them
   * (`drawsCardComments`). Empty because there are none and empty because
   * nobody is looking read the same - and rightly so: whoever opens the thread
   * asks `svc.get`, which carries it whole.
   */
  recentComments: CardComment[];
  /** Soft-deleted: off the board, kept for history. A GET still answers for
   *  it (someone's drawer may be open on it), so the client has to be told —
   *  a status untouched by `archive()` (still e.g. `review`) read as a live
   *  card with its buttons active. */
  archived: boolean;
}

export interface CreateTaskInput {
  projectId: string;
  text: string;
  description?: string | null;
  agentId?: string | null;
  priority?: number;
  assignedTo?: string | null;
  status?: TaskStatus;
  chatId?: string | null;
  /** Optional dedupe key → tasks.claude_task_id (UNIQUE). */
  idempotencyKey?: string | null;
  /**
   * The cause an automated caller declares (`tasks.fingerprint`): one open card
   * per cause per board, a recurrence becomes a comment on it.
   */
  fingerprint?: string | null;
  /**
   * Nest under this task (must exist, same project, not archived). Depth is
   * unbounded; cycles are impossible because the parent is set only here, at
   * creation — a fresh id can never be an ancestor of an existing row.
   */
  parentTaskId?: string | null;
  /** Dispatch contract: the agent delivers a PLAN to review before implementing. */
  planFirst?: boolean;
  /** What the card needs from the machine that runs it (MACHINE-20); omit/null = undeclared. */
  requires?: string[] | null;
  /** Model override for the agent topic. Omit/null = auto. */
  model?: string | null;
  /** AICTRL-01 routing switch; omit/null = never set explicitly. */
  topicsRouting?: boolean | null;
  /** Run this card on a paired node (KANBAN-76). Omit/null = this machine. */
  machineId?: string | null;
  /** The "this Mac only" mark, set at birth: the overflow dispatch never moves the card. */
  stayLocal?: boolean;
  /** Why `stayLocal` holds with no expiry, for the audit trail — see `stayLocalReason` on the update patch below. */
  stayLocalReason?: string | null;
  /** A node's mirror card: the branch its worktree starts from (default main). */
  baseBranch?: string | null;
  /** Wait for this task before dispatching (exists, not self, no cycle). */
  blockedByTaskId?: string | null;
  /** Reuse the blocker agent's conversation at dispatch. */
  reuseBlockerContext?: boolean;
  /** Wait for this pull request to be merged before dispatching. */
  blockedByPr?: number | null;
  /**
   * PROVENANCE: the topic that created the task (migration 093). Only the
   * session surface writes it, from the topic resolved server-side - an agent
   * cannot declare it. Written once and never rewritten: it is what keeps your
   * own steps closable even after the dispatcher has reshuffled the
   * assignments (see `isOwnStep`).
   */
  createdByTopicId?: string | null;
  /**
   * WHO opened the card, as the label the board shows: `human`,
   * `agent:<name>` or `cron:<name>` (`shared/created-by.ts`). The route decides
   * it from the request; omitted = NULL, a card from an internal path.
   */
  createdBy?: string | null;
  /** Channel or session the card is opened from (stored as `created_source`). */
  createdSource?: string | null;
  /**
   * The chat the card came from, for DISPLAY only (`origin_topic_id`). Unlike
   * `createdByTopicId` it carries no power, so a caller may name it.
   */
  originTopicId?: string | null;
  /** The Jarvis channel chat the work is followed in (`channel_topic_id`): DISPLAY only, wakes and moves nothing. */
  channelTopicId?: string | null;
  /** The executable acceptance bar. */
  bar?: string | null;
  /**
   * The workflow column to be born in. Omitted = the default column of the status.
   */
  stage?: string | null;
  /**
   * The question for the person a card born in review carries.
   */
  humanAsk?: string | null;
  /** The class the birth question is asked under (`shared/ask-class.ts`). */
  humanAskClass?: string | null;
  /** Per-card auto-merge override at birth; omitted = `"board"` (follow the board's switch). */
  autoMergeIntent?: AutoMergeIntent;
}

export interface UpdateTaskPatch {
  text?: string;
  description?: string | null;
  status?: TaskStatus;
  priority?: number;
  assignedTo?: string | null;
  dueDate?: string | null;
  /** Who runs this card's work outside Topics and when; null clears. */
  scheduled?: { by: string; at: string | null } | null;
  /**
   * «Rimanda a»: sets the card's wake instant (ISO, future). Writing any
   * `status` without `wakeAt` clears it — leaving `backlog` any other way
   * cancels the wake. `null`/empty clears it explicitly.
   */
  wakeAt?: string | null;
  kanbanOrder?: number;
  /** http(s) URL of the reviewable output; empty string / null clears it. */
  outputUrl?: string | null;
  /** Screenshot for the card (absolute path); empty string / null clears it.
   *  The gate on the media allowlist lives in the route layer (like comment media). */
  previewImage?: string | null;
  /**
   * When an ARCHIVED done card was closed (ISO, UTC). Refused on a live card,
   * where moving to done stamps it. It repairs a date a restore overwrote
   * (card 600feca6).
   */
  completedAt?: string;
  /**
   * THE DELIVERY, in words. Required when an AGENT moves the card to `review`,
   * ignored on every other transition.
   *
   * Not a task field and not a column: the service writes it into the thread as
   * a `kind: 'delivery'` comment, the row the card prefers over recency. It
   * rides in the patch because it is what the caller sends WITH the status —
   * splitting it in two calls would open a window in which the card sits in
   * review with no delivery on it.
   */
  summary?: string;
  /** Model override for the agent topic; null clears (= auto). */
  model?: string | null;
  /** AICTRL-01 routing switch; null clears back to "never set explicitly". */
  topicsRouting?: boolean | null;
  /** Move the card to a paired node; null clears (= this machine). */
  machineId?: string | null;
  /** The "this Mac only" mark: the overflow dispatch never moves the card. */
  stayLocal?: boolean;
  /** When `stayLocal` stops holding (ISO); null = for good. Set only by the dispatcher. */
  stayLocalUntil?: string | null;
  /**
   * Why a permanent `stayLocal` (no `stayLocalUntil`) holds, written to the
   * thread as a system comment so a pin can be told apart from one nobody
   * ever explained. Omit it and a permanent pin still gets a generic comment
   * (see `tasks.ts`'s update path) rather than none at all.
   */
  stayLocalReason?: string | null;
  /** The node the overflow skips for this card, and until when (ISO). Set only by the dispatcher. */
  overflowSkip?: { machineId: string; until: string } | null;
  /** Per-card auto-merge override; human-only field, see `Task.autoMergeIntent`. */
  autoMergeIntent?: AutoMergeIntent;
  /** The executable acceptance bar; null clears. */
  bar?: string | null;
  /** Where the card comes from (session or channel), added after birth to clear the incomplete flag. */
  createdSource?: string | null;
  /** The Jarvis channel chat the work is followed in, linked after birth; null clears. Display only. */
  channelTopicId?: string | null;
  /** Dependency; null clears. Validated: exists, not self, no cycle. */
  blockedByTaskId?: string | null;
  /** Pull request to wait for; null clears. */
  blockedByPr?: number | null;
  reuseBlockerContext?: boolean;
  /** Toggle "plan first" after creation (agent delivers a plan to approve before implementing). */
  planFirst?: boolean;
  /** Declare what the card needs from the machine (MACHINE-20); null = back to undeclared. */
  requires?: string[] | null;
  /**
   * Re-nest under another task; null detaches back to a root card. Unlike at
   * creation, the id already exists and CAN be an ancestor of the new parent,
   * so the chain is walked (see `assertParentValid`). Refused while the task
   * has live work: a subtask is a step of the parent's checklist that the
   * dispatcher never claims on its own, so demoting a running card would leave
   * its agent turning with nobody watching it.
   */
  parentTaskId?: string | null;
  /**
   * Move the card to a column of the board's workflow (`shared/workflow.ts`).
   * The status follows the column's base; sent with a `status` it must agree
   * with it. `null` = the default column of the status. Unknown on the
   * board's workflow = refused.
   */
  stage?: string | null;
  /**
   * THE QUESTION FOR THE PERSON, sent with a delivery: what they have to look
   * at or decide. Empty/null clears.
   */
  humanAsk?: string | null;
  /**
   * The class the question is asked under (`shared/ask-class.ts`). Without one
   * the class is `system` when the server wrote the question, none otherwise.
   */
  humanAskClass?: string | null;
}

export interface ListTasksInput {
  scope: "project" | "all";
  projectId?: string;
  /**
   * With `scope: "project"`: also read the cards of the projects merged into
   * this one (`projects.parent_id` + `merge_mode = 'accorpa'`). ONLY the human
   * board turns it on. The dispatcher and the agent doors keep the literal
   * `project_id = ?`: a card of a child must dispatch from its own project,
   * with its own settings, whatever board it is drawn on.
   */
  includeChildBoards?: boolean;
  status?: TaskStatus;
  /**
   * Only ROOT tasks (parent_task_id IS NULL). The board columns and the
   * dispatcher use this: subtasks are a parent's checklist — they live in the
   * detail tree and the "↳ n/m" counter, never as their own cards, and the
   * dispatcher must never claim a step as an independent task.
   */
  rootsOnly?: boolean;
  /**
   * With `rootsOnly`: put the ORPHANED steps back into the cut - the ones whose
   * parent is closed, archived or gone.
   *
   * `rootsOnly` has two consumers with two different needs, and under a single
   * name it served only one. For the DISPATCHER it is a safety rule ("Steps are
   * never dispatch-eligible"): widening it means an agent launched on a step.
   * For the board FEED it is a reading rule: a step is not backlog, it is
   * somebody's checklist - and that "somebody's" stops being true the moment
   * the parent closes.
   *
   * No dispatcher picks up an orphaned step, its parent is in Done so nobody
   * opens that tree any more, and `parkedChildRaisedStall` returns immediately
   * on a closed parent. Keeping it out of the columns does not defer it: it
   * loses it.
   *
   * Defaults to `false` - that is, pure `rootsOnly`, the previous behaviour -
   * and that is not cosmetic caution: erring in this direction leaves an orphan
   * hidden (today's state), erring in the other starts an agent on a step. It
   * is switched on by whoever draws columns, never by whoever dispatches.
   */
  includeOrphanSubtasks?: boolean;
  /**
   * Filter by label, in AND: a task passes only if it has them ALL. The use
   * case that asked for it is "show me only the visible ones in review" - the
   * list the reviewer actually has to look at - and it combines with `status`, which
   * is the column. Empty/absent = no filter.
   */
  labels?: readonly string[];
  /**
   * `true` = ONLY the archived ones, `false`/absent = only the live ones. Same
   * model as projects (`project-store.list({ archived })`), not a third verb:
   * the default list stays what it was, and whoever wants to see what they
   * archived asks for it. Before, there was no way to ask at all, so archiving
   * a task was a one-way door.
   */
  archived?: boolean;
  /**
   * ONLY these ids. It exists for the GUEST feed, which may see the cards
   * shared with them and nothing else: it used to hydrate every task in the
   * database and then keep two of them in JS, that is, pay for the whole board
   * to answer "two cards". An EMPTY set means "no rows", not "no filter".
   */
  ids?: readonly string[];
  /**
   * Cap on the `done` rows: keep the N most recently closed, drop the rest.
   * The other statuses are never touched.
   *
   * The global feed is re-read on every `task:*` event and on every reconnect,
   * by every open window, and it grows forever because nothing ever leaves
   * `done`: 777 rows for 1.6 MB in September, of which 754 were done, against
   * 467 rows and 1.44 MB in August. A closed card past the last few dozen is
   * read by nobody - the columns show recent work, the archive is a different
   * view with its own query - so what the cap removes is bytes, not answers.
   */
  doneLimit?: number;
  /**
   * With `doneLimit`: also keep the closed cards a project board reads with
   * Done hidden (undelivered, parent of an open step, estimate history), see
   * `list-filter.ts`, and pick the N most recent among the rows this list
   * returns. Only the project board list asks; the global feed, the guest feed
   * and the coordinator list keep the plain cap they had on main.
   */
  keepReadDone?: boolean;
  /**
   * WITH the whole `description`. Off by default: the list carries
   * `descriptionPreview` and nothing else, because that is what the card draws
   * (the box clips it to two lines) — it was 470 KB out of the feed's 1.4 MB.
   *
   * The switch stayed because two readers really do read the whole text and not
   * a preview: the incoming link proposal (`proposeLink`, which compares
   * descriptions) and the list an agent sees, where a description cut at 240
   * characters without saying so is worse than an absent one. Whoever draws
   * cards never turns it on.
   */
  withDescription?: boolean;
}
