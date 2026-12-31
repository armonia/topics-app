/**
 * task-dispatcher-remote-node.ts — THE REMOTE LANE, whole, in one file.
 *
 * A card whose `machine_id` names a paired node does not run here: it runs
 * THERE, and what stays on this machine is a handle on that run (KANBAN-76,
 * KANBAN-77). That lane has its own launch, its own liveness rule, its own
 * burial and its own delivery, and none of them share a line with the local
 * ones — which is exactly why they were extracted: inside `task-dispatcher.ts`
 * they read as five unrelated branches scattered across five thousand lines.
 *
 * NOTHING HERE CHANGES BEHAVIOUR. The dispatcher keeps the decisions that are
 * its own (when to launch, when to sweep, when to reconcile) and calls this
 * lane at the five points where the remote answer differs from the local one:
 * `remoteLaunch`, `sweepVerdict`, `buryRun`, `poll`, `queueAfterRestart`.
 *
 * Everything it touches is injected through `RemoteNodeHost` — the same
 * discipline as `DispatcherDeps`, and for the same reason: the lane is tested
 * with a fake node, a fake clock and no repository at all
 * (`task-dispatcher-remote-node.test.ts`).
 */
import { WORK_BOOK_EVERY_MS } from "./tasks/work-clock";
import { earlierBranchesOf } from "./approve-delivery-guard";
import { runsOnNodeNote, nodeKeepsOldCopyNote, branchFromNodeNote, noBranchRequeueNote, NO_BRANCH_REQUEUE_NOTE } from "../../shared/person-copy";
import { basename } from "node:path";
import { isModelUnavailable, MODEL_SKIP_MS } from "./dispatch-overflow";
import { STEAL_AFTER_MS } from "./dispatch-fleet-plan";
import { wakeBreaker, hangBreaker } from "./wake-breaker";
import { awaitsHuman } from "../../shared/workflow";
import { NODE_UNREACHABLE_ERROR, isPersonSpeech, isThreadSpeech } from "../../shared/board";
import { noPicturesMessage, noPicturesMoveNote, noPicturesParkReason, NO_PICTURES_SKIP_MS, picturelessRounds, returnedPictures } from "./cloud-visual-proof";
import { asksVisualProof } from "./visual-proof-ask";
import type { Task, TaskService } from "./tasks";
import { MAX_AUTO_BOUNCES, isPersonWord, nodePreReviewBounces, nodePreReviewExhaustedReason, nodePreReviewRedMessage } from "./red-bounce";
import type { MachineCapabilities } from "./machine-capabilities";
import { emptyRunBlocks, leaveUnfitNode, mergeRequires, returnEmptyNodeRunToTodo, type NodeNeeds } from "./task-dispatcher-remote-node-empty";
import { assertRunBodyFits, isNodeError, type BundleResult, type CreateRunBody, type NodeRunBinding, type NodeRunComment, type NodeRunReport } from "./node-client";
import type { DelegatedRunPolicy } from "../lib/delegated-agent-start";
import type { PlantBranchInput, PlantBranchResult } from "./node-branch-plant";
import type { MeasureBeforeReviewOpts } from "./node-delivery-meter";
import type { OutboundMessage } from "../../shared/ws-outbound";
import { CLOUD_HOLD_KEY, parseCloudWeeklyLimit, type CloudWeeklyLimit } from "../lib/cloud-weekly-limit";
import { setProviderHold } from "../lib/provider-hold";
import { BRANCH_NOWHERE_REASON, carriedBranch, UNPLANTED_DELIVERY_COMMIT } from "./branch-on-origin";
import type { BundleReach } from "./branch-on-origin";
import { defaultLifecycleHooks, type HookOutcome, type LifecycleHookRunner } from "./lifecycle-hooks";
import { createLateCommentGate } from "./node-late-comment";
import { createNodeQuestions, type NodeAnswerOutcome } from "./node-questions";
import { lastRoundAt, nodeRunDescription, withNodeRunLanguage } from "./node-run-brief";
import type { OutputLanguage } from "../../shared/types";
import { createRunWithBundle } from "./node-bundle-ladder";
import { NODE_STALL_MS, observeRun, type StallWatch } from "./node-run-stall";
import { type LaunchEntry, launchesInFlight, type ParkDeps, parkRun, runsOn } from "./task-dispatcher-remote-node-park";
import { deviceTimeZone } from "../lib/device-time-zone";
import { SPAWN_TIMEOUT } from "../../scripts/lib/git/bounded-spawn";
import { SERVER_RESTART_NOTE } from "./rework-notes";

/**
 * THE REMOTE LANE'S HOST CAPABILITY: how this board talks to a paired node, and
 * how a branch born there is planted here (KANBAN-76, KANBAN-77).
 *
 * Optional on `DispatcherDeps` like every other host capability: absent means no
 * card can run anywhere but here, which is the historical behaviour and what
 * every test harness that does not care about nodes keeps getting.
 *
 * The four calls are `node-client.ts` verbatim, the three lookups come from
 * the machine store plus the token file, and `plantBranch` is the ONLY seam
 * that touches git: keeping the subprocess out of this file is what lets the
 * lane be tested without a repository.
 */
export interface NodeDeps {
  /**
   * The Claude cloud hit the weekly limit on ONE login: the lane asks the cloud to skip that login.
   * True = another login can still launch, so the machine-wide hold is not set. Absent = no rotation.
   */
  blockCloudAccount?: (account: string, why: string, untilMs: number) => boolean;
  createRun: (input: {
    baseUrl: string;
    token: string;
    body: CreateRunBody;
    delegation?: NodeRunBinding;
  }) => Promise<{ runId: string }>;
  readRun: (input: { baseUrl: string; token: string; runId: string; delegation?: NodeRunBinding }) => Promise<NodeRunReport>;
  fetchBundle: (input: { baseUrl: string; token: string; runId: string; delegation?: NodeRunBinding }) => Promise<BundleResult>;
  /** One attachment's bytes, by the exact path the node's own comment declared. Absent on an older node: media never mirrors. */
  fetchMedia?: (input: { baseUrl: string; token: string; runId: string; path: string; delegation?: NodeRunBinding }) => Promise<Uint8Array | null>;
  cancelRun: (input: { baseUrl: string; token: string; runId: string; delegation?: NodeRunBinding }) => Promise<void>;
  /** Absent: this road takes no answer into a live run. */
  answerRun?: (input: { baseUrl: string; token: string; runId: string; answers: { id: string; answer: string }[] }) => Promise<NodeAnswerOutcome>;
  /** Where that machine answers, `null` when it is not a paired node. */
  baseUrlOf: (machineId: string) => string | null;
  /** The device token this machine holds for it, `null` when never paired. */
  tokenOf: (machineId: string) => string | null;
  /** A confined device token, distinct from the legacy owner pairing token. */
  delegatedTokenOf?: (machineId: string, capabilityId: string) => string | null;
  /** Its name, for the notes a person reads. `null` falls back to the id. */
  nameOf: (machineId: string) => string | null;
  /**
   * The id of THIS machine's own row, when it has one.
   *
   * A card may legitimately name the local machine: `machines` lists it like
   * any other and the board lets a person pick it. That card is a LOCAL card
   * (the default said out loud), and without this lookup the remote lane
   * would wait forever for a node that is us, on a row whose `baseUrl` is
   * null by construction.
   */
  localMachineId?: () => string | null;
  /** The git remote the node resolves its own project by (never a path: the ids differ). */
  originUrlOf: (projectId: string) => Promise<string | null>;
  /**
   * The identity this checkout signs commits with (`git-identity.ts`'s
   * `repoIdentity`), `null` when none is configured. The node must sign the
   * run's commits with THIS identity, never one of its own: the land (LAND-13)
   * refuses a foreign author. Absent = no gate, the historical behaviour.
   */
  gitIdentityOf?: (projectId: string) => Promise<{ name: string; email: string } | null>;
  /**
   * A lane whose commits are not signed by this identity (the Claude cloud
   * signs its own branch): the gate above does not apply to it. Absent = every
   * lane needs the identity.
   */
  skipsGitIdentity?: (baseUrl: string) => boolean;
  /**
   * Cloud spending pace: a reason (words a person reads) while the cloud account burns faster than its
   * pace and this card is not urgent, else null. Asked only for a launch on the cloud's address.
   */
  cloudPaceHold?: (task: Task, baseUrl: string) => string | null;
  plantBranch: (input: PlantBranchInput) => Promise<PlantBranchResult>;
  /**
   * Makes sure a card's own branch is on origin, pushing it when this checkout
   * is ahead (or origin lacks it). `ok: false` = the branch carries work origin
   * cannot get, and a run started elsewhere would start without it. Absent = no
   * card carries its branch to a node, the historical behaviour.
   */
  ensureBranchOnOrigin?: (input: { projectId: string; branch: string }) => Promise<{ ok: true } | { ok: false; reason: string; guard?: string }>;
  /**
   * The card's branch as a git bundle, for a node that cannot reach origin
   * (it answered `branch_unreachable`). `null` = no local branch to send.
   */
  bundleBranch?: (input: { projectId: string; branch: string; reach?: BundleReach }) => Promise<Uint8Array | null>;
  /** The checkout of a project on THIS machine: the `cwd` the `node-run` hook starts in. */
  projectPathOf?: (projectId: string) => string | null;
  /**
   * Runs the `node-run` hook before a card is sent to the node (wake the PC,
   * bring its repo up to date). Absent = the shared runner reading `hooks.json`.
   */
  hooks?: LifecycleHookRunner;
}

/**
 * The remote half of a slot. It lives INSIDE `inFlight` so that a burial
 * (which deletes the slot) also forgets the failed-poll counter: a counter
 * that outlived its run would bury the next one early.
 */
export interface NodeSlot {
  machineId: string;
  baseUrl: string;
  token: string;
  runId: string;
  /** Consecutive failed polls. Reset to 0 by any answer (KANBAN-77). */
  fails: number;
  /** Node comment ids already mirrored (or seeded by the first poll). */
  seen: Set<string>;
  /**
   * The first poll SEEDS the anchors instead of writing them: the only
   * comment the node has at that point is its own "mirrored from <origin>"
   * note, and mirroring that back onto the card it came from is noise.
   */
  primed: boolean;
  delegation?: NodeRunBinding;
  /** A created run whose cancellation was not confirmed must keep its exact id until retry succeeds. */
  cancelPending?: boolean;
  cancelReason?: "audit_binding_failed" | "taken";
  /** Polls that saw the run in review with no branch and no reason (see `NODE_BRANCH_GRACE_POLLS`). */
  reviewWithoutBranch?: number;
  briefedAt?: string; // see node-late-comment.ts
  /** Rounds in a row in which the old mirror of the previous delivery could not be cancelled. */
  retireFails?: number;
  /** Consecutive polls answered with a cloud account error (see `NODE_SETUP_POLLS`). Reset by any answer. */
  setupFails?: number;
  /** Consecutive EXCEPTION failures of a comment's attachment fetch, by comment id (see `NODE_MEDIA_RETRY_POLLS`). */
  mediaRetries?: Map<string, number>;
  /** The run's heartbeat as seen by the polls (see `node-run-stall.ts`). */
  stall?: StallWatch;
}

/**
 * A remote slot's session key: `node:<machineId>:<runId>`.
 *
 * One predicate, exported, because three places ask the same question (the
 * cap, the liveness sweep, the test) and three copies of a `startsWith` are
 * three chances for one of them to drift.
 */
export function nodeSessionKey(machineId: string, runId: string): string {
  return `node:${machineId}:${runId}`;
}

export function isNodeSessionKey(sessionKey: string): boolean {
  return sessionKey.startsWith("node:");
}

/**
 * How many CONSECUTIVE failed polls bury a remote run (KANBAN-77).
 *
 * Counted in polls and never in elapsed time, which is the whole requirement: a
 * closed laptop produces no polls at all, so twenty minutes of silence must
 * bury nothing. A clock-based rule would bury every remote card the moment the
 * lid opens, which is the self-inflicted death `sweepDeadTurns` already keeps
 * its hysteresis against.
 */
/** Opens the thread note of a branch the push-guard refused; the next refusal looks for it. */
const GUARD_REFUSAL_HEAD = "Push rifiutato dal push-guard, ramo";
/** Head of the thread line of a stall on the only machine that fits the card (`requeueOnSoleMachine`). */
const SOLE_MACHINE_HEAD = "Unica macchina idonea";

export const NODE_DEAD_POLLS = 30;

/**
 * A node that is reachable enough to ACCEPT a run (the hook and `createRun`
 * both answer) but then never answers a single poll of it: a hung process,
 * port open, nothing behind it. Its own breaker, never the shared
 * `wakeBreaker` — that one closes the moment `createRun` succeeds, which a
 * hung node does just as readily as a healthy one, so sharing the map would
 * let every relaunch wipe the very failure it just recorded and the loop
 * would never trip (measured 21/11: burial, instant relaunch, burial again,
 * for hours, on the Windows node, starving every other board behind it).
 * Cleared only by a poll that actually comes back.
 */
export { hangBreaker };
/**
 * How many CONSECUTIVE polls of a LIVE run must answer with a cloud account
 * error (`cloud_setup`) before the card is parked with that cause. Not one: a
 * credential read is a `security` call with a 10 s timeout, and on a loaded Mac
 * (load up to 131 on 12 cores) one of them can fail while the account is fine;
 * parking on it stopped a live cloud run that the next round read again. Not
 * thirty either (`NODE_DEAD_POLLS`): a login really switched to another account
 * answers the same every round, and five minutes of "did not answer" hid it.
 */
export const NODE_SETUP_POLLS = 3;
/**
 * A node that answers but will not drop the old mirror of the previous delivery: after this many
 * rounds the card is parked with the fix in words, because re-queueing it would only be handed the
 * same mirror back for ever.
 */
export const NODE_RETIRE_TRIES = 5;

/**
 * Consecutive polls a comment's attachment may fail with an EXCEPTION (a
 * timeout, a 5xx) before it is mirrored anyway, missing that attachment.
 * `fetchMedia` answering `null` is not counted here at all: that is the
 * node telling us the file is gone for good, not a hiccup to retry.
 */
export const NODE_MEDIA_RETRY_POLLS = 3;

/**
 * Polls a run may sit in review with no branch, and no reason for it, before the
 * card lands empty. On the node the system delivery writes the status and then
 * the branch, about half a second apart: on 26/10 a poll that fell in between
 * read "review, no branch" and the card landed here empty while the commit sat
 * on the node. A run that really has no branch pays this many ticks.
 */
export const NODE_BRANCH_GRACE_POLLS = 3;

/** How long a card waits before trying a silent node again. */
const NODE_RETRY_MINUTES = 5;
/** The opening of the one note a card leaves when it leaves a blocked node (`deferForSilentNode`). */
const NODE_LEFT_NOTE = "Tolta dal nodo bloccato";
const CLOUD_PACE_LEFT_NOTE = "Tolta dal cloud sopra il ritmo";
/** Minutes a card may wait on the cloud's pace brake before it leaves the cloud (`TOPICS_CLOUD_PACE_RELEASE_MINUTES`, 0 = at once). */
export function cloudPaceReleaseMs(): number {
  const raw = process.env.TOPICS_CLOUD_PACE_RELEASE_MINUTES;
  const n = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return (Number.isFinite(n) && n >= 0 ? n : 10) * 60_000;
}
/** How long a card waits on the cloud's brake before it is looked at again, and stays off the cloud when room ran out at the launch. */
const PACE_HOLD_MS = 30 * 60_000;
/** When each card was first seen held by the pace on its machine; gone as soon as the hold is. */
const paceSince = new Map<string, number>();
/** "22:25": when a breaker closes, as the card's notes say it. */
const hourLabel = (ms: number): string => new Date(ms).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit", timeZone: deviceTimeZone() });
/** Longest wait for a node to archive one retired mirror: past it, the next round tries again. */
export const MIRROR_CANCEL_TIMEOUT_MS = 10_000;

/** How long a node that does not answer keeps its card's run after a restart before the card goes back to the queue. */
export const NODE_REATTACH_PATIENCE_MS = 30 * 60_000;

/** Only «not found» says the run is gone. No route, a 429, a 500 or an unreadable login say nothing about it. */
function runIsGone(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  return status === 404 || status === 410;
}

/** How long a mirror the node refused (an HTTP verdict, e.g. 409) waits before the sweep asks again. */
export const MIRROR_REFUSED_RETRY_MS = 10 * 60_000;

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

// The three chips this lane writes. Plain literals in the dispatcher too: they
// are the same three strings the board renders, not a shared enum.
const CHIP_STARTING = "starting";
const CHIP_WORKING = "working";
const CHIP_BLOCKED = "blocked";
const CHIP_WAITING = "waiting";

/**
 * The part of the dispatcher's `RunSlot` this lane may look at: the run's
 * identity, and its remote half when it has one. The dispatcher's own fields
 * (session key, liveness hysteresis) mean nothing on another machine.
 */
export interface RemoteRunSlot {
  runId: number;
  sessionKey: string;
  node?: NodeSlot;
}

/**
 * What the lane borrows from the dispatcher. Every name here is the dispatcher's
 * own function, passed in unchanged: this file decides WHAT the remote lane
 * does, never how a slot is claimed or a task released.
 */
export interface RemoteNodeHost {
  /** A node returned a card without its branch: keep that machine out of the choice for the project for a while. */
  blockPublish?: (machineId: string, projectId: string) => void;
  /** The host capability itself. Absent = this server cannot talk to nodes. */
  client?: NodeDeps;
  svc: TaskService;
  /** Clock; absent = the wall clock. */
  now?: () => number;
  broadcast: (message: OutboundMessage) => void;
  captureDelivery?: (taskId: string) => Promise<boolean>;
  /** Measure the planted branch's bar and offer the card to the automatic land (fire and forget). */
  measureDelivery?: (taskId: string) => Promise<void>;
  /** D24 on a planted branch: the refusal the agent must read, `{ tip }` when the board declared the trailer itself, or null. */
  workRefBeforeReview?: (taskId: string, branch: string) => Promise<string | { tip: string } | null>;
  /** Writes the D20 visual proof on the planted branch before the card reaches review; the new tip, or `null`. */
  proveDelivery?: (taskId: string, branch: string) => Promise<string | null>;
  /**
   * The bar measured before the card enters review (see `node-delivery-meter.ts`): null = green, a string = the red
   * the agent must read, undefined = not measured (another measure of the card is running). `onSlot` is called once
   * the measure holds its slot in the meter: the wall-clock ceiling (`measureCeilingMs`) starts there, not before.
   */
  measureDeliveryRed?: (taskId: string, opts?: MeasureBeforeReviewOpts) => Promise<string | null | undefined>;
  /** The publish check of a planted node delivery; a string = the refusal, and the card does not enter review. */
  publishDelivery?: (taskId: string) => Promise<string | null>;
  /** Wall-clock ceiling of that measure, counted from the slot it gets in the meter; a default of 90 minutes when unset. */
  measureCeilingMs?: number;
  /**
   * Land one of the node's own attachments under THIS machine's media, and hand
   * back the local path. `null` = could not be saved (fetch failed, nowhere to
   * write it): the comment then mirrors without that attachment, never blocking
   * on it. Absent host = media never mirrors, same as an older node without
   * `client.fetchMedia`.
   */
  saveNodeMedia?: (input: { taskId: string; commentId: string; nodePath: string; bytes: Uint8Array }) => string | null;
  log: (msg: string, err?: unknown) => void;
  /** Broadcast the updated task so live boards move the chip. */
  emit: (task: Task) => void;
  /** The dispatcher's in-flight slots, keyed by taskId. */
  inFlight: Map<string, RemoteRunSlot>;
  beginRun: (taskId: string, sessionKey: string) => number;
  endRun: (taskId: string, runId: number) => void;
  ownsRun: (taskId: string, runId: number) => boolean;
  bindRunSession: (taskId: string, runId: number, sessionKey: string) => void;
  releaseAndEmit: (
    args: Parameters<TaskService["release"]>[0],
    opts?: { announce?: boolean },
  ) => Task;
  deferWait: (taskId: string, reason: string, minutes?: number, source?: "agent" | "machine", mail?: { until: string; waitId: string }, untilTaskId?: string, keepBranch?: string | null) => Task;
  delegatedPolicyForTask?: (taskId: string) => DelegatedRunPolicy | null;
  /** A machine's last reported capabilities. Absent or null = unknown. */
  capabilitiesOf?: (machineId: string) => MachineCapabilities | null;
  /** MACHINE-72: whether another machine has a seat this card could use (the placement's filters). */
  seatElsewhere?: (task: Task, skip: readonly string[]) => boolean;
  /** Whether an online machine outside `skip` satisfies the card's `requires` (load ignored). Absent = always skip. */
  machineFitsElsewhere?: (task: Task, skip: readonly string[]) => boolean;
  /** A machine outside `skip` that can run the card and photograph it (a card back twice without pictures). */
  pictureMachineExists?: (task: Task, skip: readonly string[]) => boolean;
  /** The board's effective answer language (`langFor`). Absent = no language block. */
  languageOf?: (projectId: string) => OutputLanguage;
  recordDelegatedPhase?: (input: {
    taskId: string;
    phase: "dispatch" | "cancelled" | "completed" | "failed";
    executionSessionId?: string | null;
    outcome?: string | null;
  }) => boolean | number;
  /** Is a commit already inside THIS machine's `main`? See `task-dispatcher-remote-node-empty.ts`. */
  deliveryLanded?: (repoPath: string, commit: string) => Promise<boolean | null>;
  /** This machine's own checkout for the card's project, never the node's. */
  repoPathOfTask?: (taskId: string) => string | null;
  mainIsRed?: (repoPath: string) => Promise<boolean>;
}

export interface RemoteNodeLane {
  /** Answers given on a card at work on a node leave now, instead of at the next round. */
  sendAnswers(taskId: string): Promise<void>;
  /**
   * The card names another machine: this lane takes it over and `launch` must
   * await what comes back and return. `null` = a local card, nothing happened.
   *
   * The decision is SYNCHRONOUS on purpose. `tick` fires `launch` without
   * awaiting it, so an `await` placed before `beginRun` would postpone the slot
   * of every LOCAL card by a microtask - long enough for a caller that has just
   * awaited `tick` to see no turn at all.
   */
  remoteLaunch(taskId: string, settings: { effort: string; model?: string; timeoutMin: number }): Promise<void> | null;
  /** How the liveness sweep must judge this slot. `local` = not a remote slot. */
  sweepVerdict(slot: RemoteRunSlot): "local" | "wait" | "bury";
  /** The burial of a remote run, in place of the local turn accounting. */
  buryRun(taskId: string, node: NodeSlot): void;
  /** One poll per remote slot: the whole life signal of a remote run. */
  poll(): Promise<void>;
  /**
   * The restart orphan pass, for a card that names a node: `true` requeued,
   * `false` left alone (reattached to its still-open run, failed to requeue, or a
   * launch of this process is still on its way to the node), `null` not this
   * lane's card.
   */
  /**
   * null = not a node card · true = requeued · "reattached" = its run is still open on the node
   * and the slot is back · "waiting" = the node is silent, the run stays the card's · false = left alone.
   */
  queueAfterRestart(task: Task): Promise<boolean | "reattached" | "waiting" | null>;
  /** Cancel one confined remote run without touching another slot. */
  /** null = not remote, false = remote cancellation still unconfirmed, true = stopped. */
  cancelTask(taskId: string): Promise<boolean | null>;
  /** Retires the run a card left on its node; false = not cancelled, the card must stay there. */
  retirePreviousRun(task: Task): Promise<boolean>;
  /** The runs in flight on one node: what a primary switch to that node has to wait for. */
  runsOn(machineId: string): Array<{ taskId: string; sessionKey: string }>;
  /** The launches on their way to ANY machine whose node has not named the run yet: a switch parks them all. */
  launchesInFlight(): Array<{ taskId: string; sessionKey: string }>;
  /** Cards whose delivery is being measured before review: not in `inFlight`, but a shutdown cuts them too. */
  measuringIds(): string[];
  /**
   * Stop one remote run for good and put its card back in the queue with the note:
   * the run is cancelled on the node (best effort, the node is about to restart
   * anyway) and `node_run_id` is cleared, so no card stays tied to a run that is gone.
   * null = not a remote slot.
   */
  parkRun(taskId: string, note: string): Promise<boolean | null>;
}

/** Longest a pre-review measure may hold a card out of the sweeps. */
const MEASURE_BEFORE_REVIEW_CEILING_MS = 90 * 60_000;
/**
 * Longest a node delivery waits for its branch to be published before it is parked. The push behind it runs the
 * pre-push hooks (push-guard, the repo checks) and has its own deadline, SPAWN_TIMEOUT.commit: a shorter ceiling
 * parks a card whose push is still running and lands a moment later. On 13/12/2026 a 30 s ceiling parked 14 node
 * deliveries in one night while the hooks took 25-50 s on a loaded Mac. The margin past the push deadline lets a push
 * that times out usually report its own error first; the later git steps have their own deadlines and may still run
 * past this ceiling, and then the card is parked, never lost.
 */
export const NODE_PUBLISH_CEILING_MS = SPAWN_TIMEOUT.commit + 30_000;

const MAX_NO_BRANCH_REQUEUES = 3;

export function createRemoteNodeLane(host: RemoteNodeHost): RemoteNodeLane {
  const { svc, log, emit, inFlight, releaseAndEmit } = host;

  /**
   * The LAST run id created on a node for a task, kept per task and PERSISTED on the card
   * (`tasks.node_run_id`): a restart of this server must not forget the run, or the next dispatch
   * skips the cancel and the node hands the old finished copy back (13/11).
   *
   * Deliberately NOT in `inFlight`: a buried run leaves `inFlight`, and it is
   * exactly then that this id is needed. A run this board gave up on may still
   * be working on the node, so the next dispatch of the same card cancels it
   * first (KANBAN-77) - without that the card collects two deliveries and two
   * branches.
   */
  const lastNodeRun = {
    get: (taskId: string): string | null => svc.nodeRunOf(taskId),
    set: (taskId: string, runId: string, briefedAt?: string): void => svc.setNodeRun(taskId, runId, briefedAt),
    delete: (taskId: string): void => svc.setNodeRun(taskId, null),
  };
  const lateComment = createLateCommentGate(host, lastNodeRun);
  const questions = createNodeQuestions(host, mirroredMedia);
  /**
   * One `node-run` hook at a time per machine. The hook wakes the machine and
   * syncs the repo over one tunnel: on 10/11 five cards for the PC ran it
   * together, all five timed out on the tunnel and were vetoed, round after
   * round, while one alone was ready in 26 s. Queued, they start one by one.
   */
  const nodeHookChains = new Map<string, Promise<unknown>>();
  function serialPerMachine<T>(machineId: string, job: () => Promise<T>): Promise<T> {
    const prev = nodeHookChains.get(machineId) ?? Promise.resolve();
    const next = prev.then(job, job);
    const tail = next.catch(() => undefined);
    nodeHookChains.set(machineId, tail);
    void tail.then(() => { if (nodeHookChains.get(machineId) === tail) nodeHookChains.delete(machineId); });
    return next;
  }

  /**
   * Cards whose launch this process started and has not finished yet (see `remoteLaunch`), with the
   * machine each one is launching on (see `LaunchEntry`): a switch to that machine has to see the
   * launch from the moment it starts, not from the moment the node answers. One object per launch,
   * so a launch that outlives its park never clears the entry of the next one.
   */
  const launching = new Map<string, LaunchEntry>();
  /**
   * Cards whose delivery is being landed here (bundle, plant, visual proof, review). The run's slot
   * is gone from the first step, so without this the restart passes would take the card for an
   * orphan and launch it again on the node while the proof is still being written.
   */
  const proving = new Set<string>();
  /** Cards whose delivery is being measured before review: no run is open, but nobody else may take them. */
  const measuringBeforeReview = new Set<string>();

  /**
   * Consecutive STARTS of a task answered with a cloud account error
   * (`cloud_setup`), kept per task because the slot dies with each failed start.
   * Same hysteresis as the poll (`NODE_SETUP_POLLS`): one credential read that
   * times out on a loaded Mac defers the card, only a run of them parks it.
   * Cleared by any start that gets past the account (a run, or another error).
   */
  const startSetupFails = new Map<string, number>();

  /** The node's name as a person reads it, with the id as the honest fallback. */
  function nodeName(machineId: string): string {
    try { return host.client?.nameOf(machineId) || machineId; } catch { return machineId; }
  }

  /** The DECLARED reason of a failed node call (`NodeError.reason`), when it carries one. */
  /** The park line for an account the node refuses (`cloud_setup`): the cause, not "not answering". */
  function cloudSetupParkReason(name: string, err: unknown): string {
    const why = err instanceof Error ? err.message : String(err);
    return `«${name}» non può lavorare questa card: ${why}. Non è un nodo muto, è l'account: controlla il login ` +
      "di Claude Code su questa macchina (o TOPICS_CLAUDE_CLOUD_ACCOUNT) e i suoi ambienti cloud, oppure togli la macchina dalla card.";
  }

  function nodeFailureReason(err: unknown): string | null {
    const r = (err as { reason?: unknown } | null)?.reason;
    return typeof r === "string" ? r : null;
  }

  /** The block of the last empty run per card (`returnEmptyNodeRunToTodo`). */

  /**
   * The node did not answer: the card waits HERE, in the queue, and says why.
   * It NEVER falls back to a local turn - that is the whole point of choosing a
   * machine by hand (KANBAN-76).
   *
   * Except a card the SYSTEM moved there (`task.overflowedAt`) while a breaker
   * is open (`untilMs`): deferred with its pin, it sat out the whole window and
   * then went back to the same node (21/11: deferred 22:10 -> 22:25, breaker
   * open until 22:25). It leaves the node at once, with no deferral, and
   * `nodeBlocked` keeps that machine, the cloud included, out of the next
   * tick's choice (`pickOverflowMachine`). A card a person pinned there waits
   * for it, the asymmetry of `parkNodeCard`.
   *
   * Two writes because no single service call does both. `deferForWait` is the
   * only writer of `dispatch_deferred_until`, and it also refunds the attempt
   * the claim had already spent; `setDispatchState` is what puts the SENTINEL
   * in `dispatch_error`, because `deriveQueueReason` matches a word and not the
   * prose the deferral leaves there.
   */
  async function deferForSilentNode(task: Task, why: string, untilMs?: number | null, chipError: string = NODE_UNREACHABLE_ERROR): Promise<void> {
    if (untilMs && task.overflowedAt && chipError === NODE_UNREACHABLE_ERROR && requeueOffMachine(task.id,
      `${NODE_LEFT_NOTE}: ${why}; fino alle ${hourLabel(untilMs)} non riceve card. Torna in coda e parte dove c'è posto.`,
      NODE_LEFT_NOTE)) return;
    try {
      // With the wake breaker open the card waits until it closes, not the fixed 5 minutes:
      // the doubling window (15 min … 4 h) was announced on the card and never applied to it.
      const minutes = untilMs ? Math.max(NODE_RETRY_MINUTES, Math.ceil((untilMs - Date.now()) / 60_000)) : NODE_RETRY_MINUTES;
      const after = host.deferWait(task.id, why, minutes, "machine", undefined, undefined, await svc.branchToKeep?.(task.id));
      // The sentinel goes ONLY on a card that is still waiting in the queue.
      // Past its own cap the wait parks the card and announces the park with
      // its own chip (`waited_out`) and note: overwriting that would hide "the
      // node has been silent for half an hour, decide" behind "in coda".
      if (after.status === "todo") {
        emit(svc.setDispatchState({
          taskId: task.id,
          state: after.dispatchState ?? CHIP_WAITING,
          error: chipError,
        }));
      }
    } catch (err) { log(`nodo: rinvio della card ${task.id} non riuscito`, err); }
  }

  /**
   * Back to the queue with NO fixed machine, at once: the next tick places the
   * card wherever it can run, and the attempt the claim spent is refunded.
   * `false` = the requeue itself failed, and the caller decides what that means.
   */
  function requeueOffMachine(taskId: string, note: string, replaces?: string, skipMachineId?: string, skipMs: number = MODEL_SKIP_MS): boolean {
    // The ONLY machine that can run the card must not be skipped: the card would sit in the queue with
    // nowhere to go and no line in the log (os:linux with the cloud the one Linux machine). It stays
    // eligible there; the SECOND stall on it goes to review with the reason, a person decides.
    if (skipMachineId && host.machineFitsElsewhere) {
      const card = svc.get(taskId)?.task;
      let elsewhere = true;
      if (card) { try { elsewhere = host.machineFitsElsewhere(card, [...(card.overflowSkipMachines ?? []), skipMachineId]); } catch { /* unsure: skip as before */ } }
      if (card && !elsewhere) return requeueOnSoleMachine(card, skipMachineId, note);
    }
    try { releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true }); }
    catch (err) { log(`nodo: la card ${taskId} non è tornata in coda`, err); return false; }
    // The skip names THAT machine for a while: the overflow does not send the card back there, any other seat is fair game.
    // Skips accumulate (one id per node, comma-joined in the one column): two nodes that both refuse must not trade the card forever.
    const skipped = skipMachineId ? [...new Set([...(svc.get(taskId)?.task?.overflowSkipMachines ?? []), skipMachineId])] : [];
    // One `until` covers every skipped machine: a short exclusion leaves an earlier one alone, so a machine that
    // really stalled keeps its hours (the brake keeps the cloud out meanwhile).
    const keepEarlier = skipMs < MODEL_SKIP_MS && skipped.length > 1;
    const skip = skipMachineId && !keepEarlier ? { machineId: skipped.join(","), until: new Date(Date.now() + skipMs).toISOString() } : null;
    try { emit(svc.update({ taskId, actor: "agent", by: "dispatcher", patch: { machineId: null, ...(skip ? { overflowSkip: skip } : {}) } })); }
    catch (err) { log(`nodo: la card ${taskId} non ha lasciato la macchina fissa`, err); }
    try { svc.addComment({ taskId, author: "system", kind: "service", content: note, ...(replaces ? { replaces } : {}) }); }
    catch { /* the requeue stands without its line */ }
    return true;
  }

  /**
   * `skipMachineId` is the only online machine that satisfies the card's `requires`. First stall: back
   * to the queue with no skip, still eligible there. Second stall on it with nobody having spoken in
   * between: review, with the reason as a question. Same shape as `returnGuardRefusalToAgent`.
   */
  function requeueOnSoleMachine(task: Task, machineId: string, note: string): boolean {
    const name = nodeName(machineId);
    const comments = svc.get(task.id)?.comments ?? [];
    // Only a PERSON resets the count: an agent comment in the second run must not send the card round again, forever.
    const last = comments.filter((c) => isPersonSpeech(c) || c.content.startsWith(SOLE_MACHINE_HEAD));
    const stalledBefore = last.at(-1)?.content.startsWith(SOLE_MACHINE_HEAD) ?? false;
    try { releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true }); }
    catch (err) { log(`nodo: la card ${task.id} non è tornata in coda`, err); return false; }
    try {
      if (stalledBefore) {
        // `actor: "human"` is the permission axis, as in `returnEmptyNodeRunToTodo`: a system bounce to review is no delivery.
        emit(svc.update({ taskId: task.id, actor: "human", by: "dispatcher", patch: { status: "review", machineId: null } }));
      } else {
        emit(svc.update({ taskId: task.id, actor: "agent", by: "dispatcher", patch: { machineId: null } }));
      }
    } catch (err) { log(`nodo: la card ${task.id} non ha lasciato la macchina fissa`, err); }
    const content = stalledBefore
      ? `${SOLE_MACHINE_HEAD}: la corsa su «${name}» si è fermata di nuovo, e «${name}» è l'unica macchina online che soddisfa i requisiti della card (${(task.requires ?? []).join(", ") || "nessuno dichiarato"}). Non la rilancio da sola: vuoi che riprovi su «${name}», che cambi i requisiti della card o che la chiuda?`
      : `${SOLE_MACHINE_HEAD}: ${note} Nessun'altra macchina online soddisfa i requisiti della card: resta idonea su «${name}» e riparte lì. Se si ferma ancora, va in review con una domanda.`;
    try { svc.addComment({ taskId: task.id, author: "system", kind: "service", content }); }
    catch { /* the requeue stands without its line */ }
    return true;
  }

  /**
   * The push-guard refused the branch (real names or ids in its commits): the card goes back to
   * `todo` to the agent that wrote it, on this machine, with the guard's list and the way out.
   * The SECOND refusal with nobody having spoken in between parks it with the reason
   * (`false` = not handled here, the caller parks as before).
   */
  function returnGuardRefusalToAgent(task: Task, branch: string, findings: string): boolean {
    const comments = svc.get(task.id)?.comments ?? [];
    const last = comments.filter((c) => isThreadSpeech(c) || c.content.startsWith(GUARD_REFUSAL_HEAD));
    const refusedBefore = last.at(-1)?.content.startsWith(GUARD_REFUSAL_HEAD) ?? false;
    if (refusedBefore) {
      parkNodeCard(
        task,
        `Il push-guard ha rifiutato di nuovo il ramo «${branch}»: i commit hanno ancora dati veri. Riscrivi i commit con dati finti, poi rimetti la card in coda.\n${findings}`,
      );
      return true;
    }
    try { releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true }); }
    catch (err) { log(`nodo: la card ${task.id} non è tornata in coda`, err); return false; }
    try { emit(svc.update({ taskId: task.id, actor: "agent", by: "dispatcher", patch: { machineId: null, stayLocal: true } })); }
    catch (err) { log(`nodo: la card ${task.id} non è rimasta su questa macchina`, err); }
    try {
      svc.addComment({
        taskId: task.id, author: "system", kind: "service",
        content: `${GUARD_REFUSAL_HEAD} «${branch}»: il repo è pubblico e i commit contengono dati veri. ` +
          `Riscrivi i commit del ramo con dati finti (ID, nomi di clienti), poi consegna di nuovo.\n${findings}`,
      });
    } catch { /* the requeue stands without its line */ }
    return true;
  }

  /**
   * A card that can never start where it is pointed: parked, with the fix in
   * words. The pin to that node survives the park (`release` never touches
   * `machineId`): a card the SYSTEM overflowed there (`task.overflowedAt`)
   * came back here blocked on the same broken node every time a human dragged
   * it back to `todo`, because nothing ever cleared the pin. A card a person
   * pinned there by hand keeps it, with the reason on it — same asymmetry as
   * `returnEmptyNodeRunToTodo`.
   */
  function parkNodeCard(task: Task, reason: string): void {
    // A primary switch already put the card back in the queue: parking it here would overwrite that requeue.
    if (launching.get(task.id)?.parked) return;
    try { releaseAndEmit({ taskId: task.id, requeue: false, parkState: CHIP_BLOCKED, reason }); }
    catch (err) { log(`nodo: parcheggio della card ${task.id} non riuscito`, err); return; }
    if (task.overflowedAt) {
      try { emit(svc.update({ taskId: task.id, actor: "agent", by: "dispatcher", patch: { machineId: null } })); }
      catch (err) { log(`nodo: la card ${task.id} bloccata non è tornata sulla macchina locale`, err); }
    }
  }

  /**
   * THE REMOTE LANE: this card runs on a NODE, and the slot it holds here is
   * only a handle on that run (KANBAN-76).
   *
   * There is no promise to await at the end: the run's life belongs to the
   * reconcile poll, which mirrors its state and its comments and, when it
   * reaches review, brings the branch back as a bundle.
   */
  async function launchOnNode(
    task: Task,
    settings: { effort: string; model?: string; timeoutMin: number },
    launch: LaunchEntry,
  ): Promise<void> {
    const node = host.client!;
    const machineId = task.machineId!;
    const name = nodeName(machineId);
    const baseUrl = node.baseUrlOf(machineId);
    const capabilityId = task.delegatedStartCapabilityId ?? null;
    const policy = capabilityId ? host.delegatedPolicyForTask?.(task.id) ?? null : null;
    if (capabilityId && (!policy || policy.id !== capabilityId || policy.machineId !== machineId)) {
      parkNodeCard(task, "Delegated start authorization is no longer valid.");
      return;
    }
    const token = policy
      ? node.delegatedTokenOf?.(machineId, policy.id) ?? null
      : node.tokenOf(machineId);
    if (!baseUrl || !token) {
      await deferForSilentNode(
        task,
        `il nodo «${name}» non risponde` + (baseUrl ? " (nessun accoppiamento valido)" : " (nessun indirizzo noto)"),
      );
      return;
    }
    // Over the cloud's pace: the card waits in the queue, the reason on its chip. Urgent cards never get here.
    const paceReason = node.cloudPaceHold?.(task, baseUrl) ?? null;
    if (!paceReason) paceSince.delete(task.id);
    if (paceReason) {
      // Held on the pace for too long: the card loses the cloud and goes where there is room. No timed skip:
      // the pick already leaves a paced cloud out, and takes it back as soon as there is margin again.
      const since = paceSince.get(task.id) ?? Date.now();
      paceSince.set(task.id, since);
      if (Date.now() - since >= cloudPaceReleaseMs() &&
        requeueOffMachine(task.id, `${CLOUD_PACE_LEFT_NOTE}: ${paceReason}. Torna in coda e parte dove c'è posto.`)) {
        paceSince.delete(task.id);
        return;
      }
      // The reason itself is the chip's text (the strip reads it as the deferral's `because`).
      await deferForSilentNode(task, paceReason, Date.now() + PACE_HOLD_MS, paceReason);
      return;
    }
    // THE BREAKER IS READ BEFORE THE HOOK. An open breaker means recent runs could not start
    // there, online heartbeat or not: running the hook again only adds one more failure and one
    // more note. The card waits until the breaker closes (the claim already tried to move it to
    // another machine through `machineForbidden`). Fixed reason, no clock in it: the wait series
    // counts it as the same wait.
    const blockedUntil = wakeBreaker.openUntil(machineId);
    if (blockedUntil) {
      await deferForSilentNode(task, `il nodo «${name}» non si sveglia da più tentativi`, blockedUntil);
      return;
    }
    // Same read, same reason, for the OTHER breaker: a node that accepted the
    // last two runs and then answered neither.
    const hungUntil = hangBreaker.openUntil(machineId);
    if (hungUntil) {
      await deferForSilentNode(task, `il nodo «${name}» non risponde più da due corse di fila`, hungUntil);
      return;
    }
    // The node resolves the project by its git ORIGIN, never by id or path:
    // our project id is a hash of a folder that does not exist over there.
    const originUrl = await Promise.resolve(node.originUrlOf(task.projectId)).catch(() => null);
    if (!originUrl) {
      parkNodeCard(
        task,
        `Questa card è assegnata al nodo «${name}», ma il progetto non ha un remoto git «origin»: è da lì che il nodo ` +
          "riconosce il repository. Aggiungi l'origin, oppure togli la macchina dalla card.",
      );
      return;
    }
    // The commits the node is about to make must carry THIS checkout's
    // identity, not one the node invents: LAND-13 refuses any other author.
    // Missing identity is not a silent node (retrying changes nothing), so it
    // parks the card with the fix in words instead of deferring.
    const gitIdentity = await Promise.resolve(node.gitIdentityOf?.(task.projectId) ?? null).catch(() => null);
    if (node.gitIdentityOf && !gitIdentity && !node.skipsGitIdentity?.(baseUrl)) {
      parkNodeCard(
        task,
        `Questa card è assegnata al nodo «${name}», ma questo checkout non ha un'identità git (\`git config user.name\`/` +
          "`user.email`): senza di essa il land rifiuterebbe i commit della corsa come di un autore estraneo. " +
          "Configura l'identità git di questo progetto, oppure togli la macchina dalla card.",
      );
      return;
    }
    // A CARD THAT ALREADY HAS A BRANCH STARTS FROM IT over there (a rerun after
    // a review). Started from main, the delivery lacked that branch's commits and
    // conflicted with them at the land (df5fd8c5, 30/10/2026: 5 files). The node
    // can only start from what origin has, so the branch is pushed first; a
    // branch that cannot reach origin keeps the card from starting at all.
    let baseBranch: string | null = null;
    // A recorded branch that exists nowhere is skipped for the next one the card carries.
    const phantoms = new Set<string>();
    const carried = carriedBranch(task);
    if (carried && node.ensureBranchOnOrigin) {
      let branch = carried;
      let ready = await Promise.resolve(node.ensureBranchOnOrigin({ projectId: task.projectId, branch }))
        .catch((err): { ok: false; reason: string; guard?: string } => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }));
      while (!ready.ok && ready.reason === BRANCH_NOWHERE_REASON) {
        phantoms.add(branch);
        const next = carriedBranch(task, phantoms);
        if (!next) break;
        branch = next;
        ready = await Promise.resolve(node.ensureBranchOnOrigin({ projectId: task.projectId, branch }))
          .catch((err): { ok: false; reason: string; guard?: string } => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }));
      }
      // Nothing left that exists: the card starts from main, as a card with no branch does.
      if (!ready.ok && ready.guard && returnGuardRefusalToAgent(task, branch, ready.guard)) return;
      if (!ready.ok && ready.reason !== BRANCH_NOWHERE_REASON) {
        // A push failure is an external condition. Use the uncapped wait with
        // backoff so the silent-node cap cannot park the card (84514a12, 18/12).
        host.deferWait(
          task.id,
          `il ramo «${branch}» non è su origin e non si è potuto pusharlo (${ready.reason}): il nodo «${name}» partirebbe da main senza i suoi commit`,
          NODE_RETRY_MINUTES,
          "agent",
          undefined,
          undefined,
          await svc.branchToKeep?.(task.id),
        );
        return;
      }
      if (ready.ok) baseBranch = branch;
    }
    if (policy) {
      let begun: boolean | number = false;
      try {
        begun = host.recordDelegatedPhase?.({ taskId: task.id, phase: "dispatch" }) ?? false;
      } catch (err) {
        log(`nodo: begin delegato per ${task.id} non persistito`, err);
      }
      if (typeof begun !== "number" || !Number.isFinite(begun)) {
        parkNodeCard(task, "Delegated dispatch authorization could not be persisted.");
        return;
      }
    }
    // Parked by a primary switch while it was still looking up origin or pushing the branch.
    if (launch.parked) return;
    // A node key from the first instant, before the node has named its run:
    // every local census reads the key, and an empty one counted this run as a
    // turn of THIS machine while the hook and `createRun` were still answering.
    const runNo = host.beginRun(task.id, nodeSessionKey(machineId, "pending"));
    try {
      // THE `node-run` HOOK COMES BEFORE ANY CALL TO THE NODE, the cancel of
      // the previous run included: it is what wakes a sleeping machine. A veto
      // is deferred like a silent node (no attempt burned) with the hook's own
      // words as the reason. Awaiting here is safe: `launch` is fired without
      // await by the tick, and the slot is already ours.
      const hooks = node.hooks ?? defaultLifecycleHooks();
      const verdict: HookOutcome = await serialPerMachine(machineId, () => hooks.run("node-run", {
        hook_event_name: "node-run",
        session_id: task.id,
        cwd: node.projectPathOf?.(task.projectId) ?? "",
        task_id: task.id,
        project_id: task.projectId,
        machine_id: machineId,
        machine_name: name,
        node_base_url: baseUrl,
        origin_url: originUrl,
        git_author_name: gitIdentity?.name ?? "",
        git_author_email: gitIdentity?.email ?? "",
      })).catch((err): HookOutcome => {
        // A runner that throws said nothing: same rule as a hook that never answered.
        log(`nodo: l'hook node-run per ${task.id} non si è avviato`, err);
        return { ok: true };
      });
      // Parked by a primary switch while the hook was answering: the card is already back in the
      // queue, so neither a veto nor a run born now has an owner to act for.
      if (!host.ownsRun(task.id, runNo)) return;
      if (!verdict.ok) {
        host.endRun(task.id, runNo);
        // A veto while the node itself is beating is not a failed wake: the machine is up and the
        // hook could not prove it (28/11: winwake failed with the tunnel alive, four seats shut for
        // hours), so the WAKE breaker stays untouched. It is still a refusal by a live node, counted
        // on the hang breaker (timer only, no liveness): a node that is up and refuses every card
        // (scp, disk, bundle) must still close, or an overflowed card never leaves it.
        if (wakeBreaker.alive(machineId)) {
          hangBreaker.failure(machineId);
          const refusedUntil = hangBreaker.openUntil(machineId);
          if (refusedUntil && !task.overflowedAt) {
            try {
              svc.addComment({ taskId: task.id, author: "system", kind: "service",
                content: `«${name}» è attivo ma rifiuta le card da più tentativi: fino alle ${hourLabel(refusedUntil)} non gli mando altre card.` });
            } catch { /* the note never blocks the deferral */ }
          }
          await deferForSilentNode(task, `il nodo «${name}» non è pronto: ${verdict.reason}`, refusedUntil);
          return;
        }
        wakeBreaker.failure(machineId);
        const until = wakeBreaker.openUntil(machineId);
        // A card that leaves the node says this in its own note (`deferForSilentNode`): one note, not two.
        if (until && !task.overflowedAt) {
          try {
            svc.addComment({ taskId: task.id, author: "system", kind: "service",
              content: `«${name}» non si sveglia da più tentativi: fino alle ${hourLabel(until)} non gli mando altre card.` });
          } catch { /* the note never blocks the deferral */ }
        }
        await deferForSilentNode(task, `il nodo «${name}» non è pronto: ${verdict.reason}`, until);
        return;
      }
      // THE OLD RUN DIES BEFORE A NEW ONE IS BORN. A run this board buried may
      // still be working over there, and two live runs on one card means two
      // deliveries and two branches (KANBAN-77).
      const previous = lastNodeRun.get(task.id);
      if (previous) {
        try { await node.cancelRun({
          baseUrl, token, runId: previous,
          delegation: policy ? {
            capabilityId: policy.id,
            subjectPersonId: policy.initiatorPersonId,
            subjectDeviceId: policy.initiatorDeviceId,
          } : undefined,
        }); }
        catch (err) {
          // 404 = the node no longer has that run: it is already dead, which is the point.
          if (!(isNodeError(err) && err.status === 404)) log(`nodo: la corsa ${previous} non si è cancellata`, err);
        }
        lastNodeRun.delete(task.id);
      }
      const briefedAt = new Date();
      const owed = policy ? null : svc.owedAnswers(task.id);
      const roundAt = lastRoundAt(svc.get(task.id)?.comments ?? []);
      const runInput: Parameters<typeof node.createRun>[0] = {
        baseUrl,
        token,
        ...(policy ? { delegation: {
          capabilityId: policy.id,
          subjectPersonId: policy.initiatorPersonId,
          subjectDeviceId: policy.initiatorDeviceId,
        } } : {}),
        body: {
          originTaskId: task.id,
          originUrl,
          text: task.text,
          // The node cannot `get_task` a card that lives here: the thread (review feedback,
          // previous delivery) travels with it, or a rerun repeats the first round. Not to a
          // confined guest device: the owner's discussion is not part of what it was granted.
          // The board's language rides last: the node has no role prompt and no envelope of ours.
          description: withNodeRunLanguage(
            [nodeRunDescription(task.description, policy ? [] : svc.get(task.id)?.comments ?? [], task.bar), owed?.text].filter(Boolean).join("\n\n"),
            host.languageOf?.(task.projectId),
          ),
          model: policy?.model ?? task.model ?? settings.model ?? null,
          effort: policy ? settings.effort : (settings.effort && settings.effort !== "auto" ? settings.effort : null),
          ...(baseBranch ? { baseBranch } : {}),
          ...(roundAt ? { roundAt } : {}),
          // Only a lane with no node-run hook to carry it (the cloud) gets the identity in the body.
          ...(gitIdentity && node.skipsGitIdentity?.(baseUrl) ? { gitIdentity } : {}),
          // The origin's pause travels with the launch: the claim gate already
          // holds a paused card, this covers a pause that closed in between.
          ...(svc.projectPaused(task.projectId) ? { originPaused: true } : {}),
        },
      };
      let created: { runId: string };
      try {
        // Weigh the payload before sending: a body the node cannot take is refused with a 413
        // every time, so it goes straight to the requeue below without a request.
        assertRunBodyFits(runInput.body);
        created = await node.createRun(runInput);
        wakeBreaker.success(machineId);
      } catch (err) {
        // The node cannot reach origin (it does not talk to GitHub by choice): the
        // carried branch rides with the run as a bundle, as the delivery rides back.
        if (!baseBranch || !(isNodeError(err) && err.reason === "branch_unreachable") || !node.bundleBranch) throw err;
        const bundled = await createRunWithBundle((reach) => node.bundleBranch!({ projectId: task.projectId, branch: baseBranch, reach }), (b64) => {
          const body = { ...runInput.body, branchBundle: b64 };
          assertRunBodyFits(body);
          return node.createRun({ ...runInput, body });
        });
        if (!bundled) throw err;
        created = bundled;
      }
      const { runId } = created;
      if (owed) svc.answersHandedOver(task.id, owed.answers);
      startSetupFails.delete(task.id);
      const cancelCreated = async (): Promise<boolean> => {
        try {
          await node.cancelRun({ baseUrl, token, runId, delegation: policy ? {
            capabilityId: policy.id,
            subjectPersonId: policy.initiatorPersonId,
            subjectDeviceId: policy.initiatorDeviceId,
          } : undefined });
          return true;
        } catch { return false; /* best-effort */ }
      };
      try {
        lastNodeRun.set(task.id, runId, briefedAt.toISOString());
      } catch (err) {
        // The write is refused (the primary fence turns the DB read-only): the run is born over
        // there and nothing here points at it, so it is cancelled now or it works orphaned.
        await cancelCreated();
        throw err;
      }
      if (!host.ownsRun(task.id, runNo)) {
        // Superseded while the node was answering: the run we just created has
        // no owner here, and leaving it alive is the two-deliveries defect.
        if (await cancelCreated()) {
          // Gone for good: the card must not point at it (a park cleared the link before this one was written).
          try { if (lastNodeRun.get(task.id) === runId) lastNodeRun.delete(task.id); } catch { /* the next dispatch cancels it: 404 is fine */ }
        }
        return;
      }
      host.bindRunSession(task.id, runNo, nodeSessionKey(machineId, runId));
      if (policy) {
        let bound: boolean | number = false;
        try {
          bound = host.recordDelegatedPhase?.({
            taskId: task.id,
            phase: "dispatch",
            executionSessionId: nodeSessionKey(machineId, runId),
          }) ?? false;
        } catch (err) {
          log(`nodo: binding audit della corsa ${runId} fallito`, err);
        }
        if (typeof bound !== "number" || !Number.isFinite(bound)) {
          let cancellationConfirmed = false;
          try {
            await node.cancelRun({ baseUrl, token, runId, delegation: {
              capabilityId: policy.id,
              subjectPersonId: policy.initiatorPersonId,
              subjectDeviceId: policy.initiatorDeviceId,
            } });
            cancellationConfirmed = true;
          } catch (err) {
            log(`nodo: cancellazione della corsa non legata ${runId} fallita`, err);
          }
          if (!cancellationConfirmed) {
            const slot = inFlight.get(task.id);
            if (slot) slot.node = {
              machineId, baseUrl, token, runId, fails: 0, seen: new Set(), primed: false,
              delegation: {
                capabilityId: policy.id,
                subjectPersonId: policy.initiatorPersonId,
                subjectDeviceId: policy.initiatorDeviceId,
              },
              cancelPending: true,
              cancelReason: "audit_binding_failed",
            };
            try {
              emit(svc.setDispatchState({
                taskId: task.id,
                state: CHIP_BLOCKED,
                error: "delegated_cancel_unconfirmed",
              }));
            } catch { /* the exact run remains bound for the next retry */ }
            return;
          }
          lastNodeRun.delete(task.id);
          host.endRun(task.id, runNo);
          parkNodeCard(task, "Remote run started but its delegated audit binding failed; it was cancelled.");
          return;
        }
      }
      const slot = inFlight.get(task.id);
      if (slot) slot.node = {
        machineId, baseUrl, token, runId, fails: 0, seen: new Set(), primed: false, briefedAt: briefedAt.toISOString(),
        ...(policy ? { delegation: {
          capabilityId: policy.id,
          subjectPersonId: policy.initiatorPersonId,
          subjectDeviceId: policy.initiatorDeviceId,
        } } : {}),
      };
      // Taken while the node was creating the run: it is cancelled at once.
      if (svc.isHeld(task.id)) { await cancelTask(task.id); return; }
      emit(svc.setDispatchState({ taskId: task.id, state: CHIP_WORKING }));
      lateComment.writeNote(task.id);
      try {
        svc.addComment({
          taskId: task.id, author: "system", kind: "service",
          content:
            runsOnNodeNote(name),
        });
      } catch { /* best-effort: the note never blocks the dispatch */ }
    } catch (err) {
      // Parked by a primary switch while the node was answering: the card is already back in the
      // queue, and a deferral here would overwrite the park's note and wait.
      if (!host.ownsRun(task.id, runNo)) { log(`nodo: lancio di ${task.id} interrotto da un passaggio del principale`, err); return; }
      host.endRun(task.id, runNo);
      if (nodeFailureReason(err) === "no_such_repo") {
        parkNodeCard(
          task,
          `Il nodo «${name}» non ha nessun progetto con il remoto \`${originUrl}\`: clonalo là, oppure togli la macchina ` +
            "dalla card. Nessun progetto è stato creato sul nodo.",
        );
        return;
      }
      // A 413 is a verdict on the request, not a silence: the same body is refused every time. The
      // card goes back to the queue with no fixed machine and this node skipped, so it runs on the
      // local machine instead of sitting in backlog (a customer card stopped that way on 08/12).
      if (nodeFailureReason(err) === "payload_too_large") {
        const why = err instanceof Error ? err.message : String(err);
        if (!requeueOffMachine(task.id, `Il nodo «${name}» ha rifiutato la card perché troppo grande: ${why}. La rimetto in coda senza macchina fissa: riparte dove il carico entra.`, undefined, machineId)) {
          parkNodeCard(task, `Il nodo «${name}» ha rifiutato la card perché troppo grande: ${why}.`);
        }
        return;
      }
      // The project is paused (here, or on the node): nothing started there. Back to the
      // queue with the attempt refunded and the machine kept; the claim gate then says
      // «in pausa» and the card goes out again after "Continua".
      if (nodeFailureReason(err) === "paused") {
        try { releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true }); }
        catch (e) { log(`nodo: la card ${task.id} non è tornata in coda dopo la pausa`, e); }
        return;
      }
      // The node is alive but refuses to replace its old copy of this card: another card there
      // waits on it. Retrying the same node every round changes nothing, so the card leaves it
      // (skipped for a while) and the thread names the blocker the node reported.
      if (nodeFailureReason(err) === "blocked_copy") {
        const why = err instanceof Error ? err.message : String(err);
        const note = `Il nodo «${name}» è vivo ma non sostituisce la vecchia copia di questa card, perché una sua card la aspetta come blocco: ${why}.`;
        if (!requeueOffMachine(task.id, `${note} Tolgo la macchina fissa e la rimetto in coda: riparte su un'altra macchina.`, undefined, machineId)) {
          parkNodeCard(task, note);
        }
        return;
      }
      // The node does not run this card's model: another machine may. The card
      // goes back to the queue with no fixed machine and says so in its thread.
      if (nodeFailureReason(err) === "model_rejected") {
        if (!requeueOffMachine(task.id, `Il nodo «${name}» non esegue il modello di questa card. Tolgo la macchina fissa e la rimetto in coda: parte dove il modello c'è.`, undefined, machineId)) {
          parkNodeCard(task, `Il nodo «${name}» non esegue il modello della card.`);
        }
        return;
      }
      // The cloud cannot run THIS card for a reason that waiting does not fix: its repository is out
      // of the GitHub app's reach, or the account is refused (no environment, token refused). The
      // card goes back to the queue with no fixed machine, at once, and says the real cause: it
      // runs where it can, and the cloud is not chosen again for it until the answer changes.
      const reason = nodeFailureReason(err);
      // Room gone between the brake and the launch. A card the system moved here goes back at once (the Mac
      // may be free, and the brake now keeps the cloud out of the next pick); one pinned by hand waits for the
      // cloud as under the brake, its wait counting from now.
      if (reason === "cloud_wait") {
        const why = err instanceof Error ? err.message : String(err);
        // With no other machine that fits, moving it would count this wait as a stall (review on the second):
        // it waits where it is.
        const skipped = [...(task.overflowSkipMachines ?? []), machineId];
        const elsewhere = host.machineFitsElsewhere?.(task, skipped) ?? true;
        if (task.overflowedAt && elsewhere && requeueOffMachine(task.id, `Tolta dal cloud: ${why}. Torna in coda e parte dove c'è posto.`, undefined, machineId, PACE_HOLD_MS)) return;
        paceSince.set(task.id, paceSince.get(task.id) ?? Date.now());
        await deferForSilentNode(task, why, Date.now() + PACE_HOLD_MS, why);
        return;
      }
      if (reason === "cloud_quota") {
        // The account is out of allowance for now: the seats are already lowered, the card goes back to the queue.
        const why = err instanceof Error ? err.message : String(err);
        if (!requeueOffMachine(task.id, `«${name}» ha raggiunto il limite di uso: ${why}. Tolgo la macchina fissa e la rimetto in coda: riparte dove c'è posto.`)) {
          parkNodeCard(task, `«${name}» ha raggiunto il limite di uso: ${why}`);
        }
        return;
      }
      if (reason === "cloud_repo" || reason === "cloud_account") {
        const why = err instanceof Error ? err.message : String(err);
        if (!requeueOffMachine(task.id, `«${name}» non può lavorare questa card: ${why}. Tolgo la macchina fissa e la rimetto in coda: parte dove può girare.`)) {
          parkNodeCard(task, `«${name}» non può lavorare questa card: ${why}`);
        }
        return;
      }
      // A 400/422 is the node refusing THIS card (12/11: a model outside its
      // catalog, retried every 5 minutes for half an hour as a silent node).
      if (nodeFailureReason(err) === "rejected") {
        const why = err instanceof Error ? err.message : String(err);
        parkNodeCard(
          task,
          `Il nodo «${name}» ha rifiutato la card: ${why}. ` +
            "Correggi la card (per esempio il modello) oppure togli la macchina dalla card.",
        );
        return;
      }
      // The node answered, and what it said is that THIS ACCOUNT cannot run there
      // (no active cloud environment, credentials refused): waiting does not fix
      // it, so the card stops with the cause instead of "not answering" for half an
      // hour (30/10/2026: 7 cards, 31 minutes, a Keychain login switched account).
      // Parked only after `NODE_SETUP_POLLS` such answers in a row, like the
      // poll: a single credential read that times out is not the account.
      if (nodeFailureReason(err) === "cloud_setup") {
        const fails = (startSetupFails.get(task.id) ?? 0) + 1;
        if (fails >= NODE_SETUP_POLLS) {
          startSetupFails.delete(task.id);
          parkNodeCard(task, cloudSetupParkReason(name, err));
          return;
        }
        startSetupFails.set(task.id, fails);
        log(`nodo: avvio su «${name}» rifiutato dall'account per ${task.id} (${fails}/${NODE_SETUP_POLLS})`, err);
        const why = err instanceof Error ? err.message : String(err);
        await deferForSilentNode(task, `«${name}» non ha accettato l'avvio (${why}), riprovo`);
        return;
      }
      startSetupFails.delete(task.id);
      log(`nodo: creazione della corsa per ${task.id} fallita`, err);
      await deferForSilentNode(task, `il nodo «${name}» non risponde`);
    }
  }

  /** This server's own machine, `null` when unknown: a card pinned to it is not a node card. */
  function localMachineId(): string | null {
    try { return host.client?.localMachineId?.() ?? null; } catch { return null; }
  }

  /**
   * THE REMOTE LANE COMES FIRST, and nothing under it may run for a card that
   * names a node: no worktree, no topic, no turn (KANBAN-76). It is asked
   * before `beginRun` because the remote slot keeps its handle after `launch`
   * returns, and the `finally` there would free it under the poll.
   *
   * Not `async`: see `RemoteNodeLane.remoteLaunch`. A local card must come out
   * of here without ever yielding.
   */
  function remoteLaunch(
    taskId: string,
    settings: { effort: string; model?: string; timeoutMin: number },
  ): Promise<void> | null {
    const claimedTask = svc.get(taskId)?.task;
    // A card naming a registry agent runs in that agent's workspace on THIS machine (SCHED-14), whatever machine the board defaults to.
    if (!claimedTask?.machineId || claimedTask.agentId || claimedTask.machineId === localMachineId()) return null;
    // Its run is over and its visual proof is being written: launching it now would start the work over.
    if (proving.has(taskId)) return Promise.resolve();
    if (!host.client) {
      parkNodeCard(
        claimedTask,
        "Questa card è assegnata a un'altra macchina, ma questo server non sa parlare con i nodi: " +
          "togli la macchina dalla card per farla girare qui.",
      );
      return Promise.resolve();
    }
    // THE LAUNCH IS IN FLIGHT BEFORE IT HOLDS A SLOT. `launchOnNode` awaits the
    // origin lookup and the push of the card's branch before `beginRun`, and a
    // push takes seconds. In that window the card is `in_progress` with nothing
    // in `inFlight`, which is exactly what the restart orphan pass looks for:
    // it requeued the card with the server-restart note (no restart), the tick
    // launched it a second time, the two pushes of the same ref collided, and
    // the loser parked the card in backlog while the winner's run went on
    // working on the node (91a42e8f, a5906c31, 841c6eac on 2026-11-03).
    const entry: LaunchEntry = { machineId: claimedTask.machineId, parked: false };
    launching.set(taskId, entry);
    return launchOnNode(claimedTask, settings, entry).finally(() => { if (launching.get(taskId) === entry) launching.delete(taskId); });
  }

  /**
   * The opening of the note a buried REMOTE run leaves, and the slot it lives
   * in. Same discipline as `DEAD_SESSION_NOTE`: the sentence describes a
   * condition, not an event worth counting, so a second burial replaces it
   * instead of adding a paragraph.
   */
  const NODE_BURIED_NOTE = "La corsa sul nodo non risponde più";
  const NODE_LOST_NOTE = "Corsa sul nodo persa";

  /**
   * A remote run nobody can reach any more (KANBAN-77).
   *
   * It does NOT take the `onTurnEnd` road. That road, for a card with no topic
   * bound (and a remote card never has one), ends in a system delivery or a
   * park in backlog. What KANBAN-77 asks for is the orphan treatment of
   * KANBAN-10: back to `todo`, attempt REFUNDED, one note.
   *
   * The run id stays in `lastNodeRun` on purpose: a run we gave up on is not a
   * run that STOPPED, so the next dispatch of this card cancels it first.
   */
  function buryRun(taskId: string, node: NodeSlot): void {
    const name = nodeName(node.machineId);
    log(`nodo: corsa ${node.runId} su «${name}» sepolta dopo ${NODE_DEAD_POLLS} giri falliti di fila (task ${taskId})`);
    // The node did not answer for a whole burial, same signal as a wake that
    // never brought it up: the shared breaker opens after the SECOND one, so
    // the next dispatch does not hand the very next card to a machine that
    // just proved it is not there (measured 21/11: 30 rounds, bury, reassign,
    // repeat, for hours, while other boards starved behind the same node).
    hangBreaker.failure(node.machineId);
    // A card that meanwhile went to review, done or the archive is NEVER
    // requeued: the requeue put it back in todo and the node-run hook woke a
    // paid server for a card already closed (10/11, topics-node-p1). The run
    // closes as lost and the card stays where it is.
    const current = svc.get(taskId)?.task;
    if (current && (svc.isArchived?.(taskId) || current.status === "review" || current.status === "done")) {
      try {
        svc.addComment({
          taskId, author: "system", kind: "service",
          replaces: NODE_LOST_NOTE,
          content: `${NODE_LOST_NOTE}: «${name}» non ha risposto a ${NODE_DEAD_POLLS} giri consecutivi e la card era già chiusa. Nessuna ripartenza.`,
        });
      } catch { /* dedupe/best-effort */ }
      try { releaseAndEmit({ taskId, requeue: false, keepStatus: true }); }
      catch (err) { log(`nodo: la corsa persa di ${taskId} non si è chiusa`, err); }
      return;
    }
    try {
      svc.addComment({
        taskId, author: "system", kind: "service",
        replaces: NODE_BURIED_NOTE,
        content:
          `${NODE_BURIED_NOTE}: «${name}» non ha risposto a ${NODE_DEAD_POLLS} giri consecutivi. ` +
          "Rimetto la card in coda col tentativo rimborsato. La corsa di là potrebbe essere ancora viva: " +
          "viene cancellata prima che ne parta una nuova.",
      });
    } catch { /* dedupe/best-effort */ }
    // No `reason` here: the note above is already in the thread, and `release`
    // would write it a second time as a comment AND into `dispatch_error`.
    try { releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true }); }
    catch (err) { log(`nodo: la card ${taskId} non è tornata in coda dopo la sepoltura`, err); }
  }

  /**
   * A REMOTE slot is judged by its FAILED POLLS, never by the local probe:
   * `isTurnAlive` knows nothing about a session on another machine and would
   * answer "dead" for every one of them, burying a healthy run in two sweeps.
   * And never by elapsed time: a closed laptop produces no polls at all, so
   * silence alone buries nothing (KANBAN-77).
   */
  function sweepVerdict(slot: RemoteRunSlot): "local" | "wait" | "bury" {
    // Still waiting for the node to name its run: nothing local to probe.
    if (!slot.node) return isNodeSessionKey(slot.sessionKey) ? "wait" : "local";
    return slot.node.fails >= NODE_DEAD_POLLS ? "bury" : "wait";
  }

  /** The node's diffstat, when it measured one. `null` is "not measured", never zero. */
  function nodeStat(raw: unknown): { filesChanged: number; insertions: number; deletions: number } | null {
    if (!raw || typeof raw !== "object") return null;
    const o = raw as { filesChanged?: unknown; insertions?: unknown; deletions?: unknown };
    if (typeof o.filesChanged !== "number" || typeof o.insertions !== "number" || typeof o.deletions !== "number") return null;
    return { filesChanged: o.filesChanged, insertions: o.insertions, deletions: o.deletions };
  }

  /** An agent's signature on the node: bare `agent` or `agent:<id>`. */
  function isAgentAuthor(author: string | null | undefined): author is string {
    return typeof author === "string" && (author === "agent" || author.startsWith("agent:"));
  }

  /**
   * The signature an agent row gets on THIS card. The id after `agent:` is the
   * node's own word: only a plain id survives, anything else collapses to the
   * bare `agent`, so a hostile or garbled signature never reaches the thread.
   */
  function boundAgentAuthor(author: string): string {
    return /^agent:[\w-]{1,64}$/.test(author) ? author : "agent";
  }

  /**
   * The node's state and its service comments, copied onto the local card
   * (KANBAN-76).
   *
   * DEDUPE IS BY ANCHOR, not by text: every mirrored row carries the id of the
   * comment on the node in `task_comments.message_id` (KANBAN-72), so a comment
   * that comes back in the next report is recognised as one already written.
   * The anchor is read from the CARD and not only from memory, which is what
   * makes the rule survive a restart of this process.
   */
  /**
   * One attachment of `c`, fetched from the node and landed under this
   * machine's own media (KANBAN-76 follow-up). `fetchMedia` answering `null`
   * is a DEFINITIVE absence (the node's own doc: gone, or never there) —
   * that path is dropped from `media` and listed in `missingPaths`, and the
   * comment still lands. Only an EXCEPTION (a timeout, a 5xx) sets `retry`:
   * the caller must not mark the comment seen in that case, or a single
   * network hiccup loses the image for good — the comment never comes up for
   * a retry again, because `anchored` (built from what is already mirrored)
   * would then skip it even though it was never actually written (card
   * 9a850b73, 2026-11-26, and the follow-up on the same card: treating
   * `null` like an exception meant a mirror that never had the file in the
   * first place retried it forever and its delivery never reached review).
   */
  async function mirroredMedia(
    taskId: string, node: NodeSlot, c: Pick<NodeRunComment, "id" | "media">,
  ): Promise<{ media: string[] | undefined; missingPaths: string[]; retryPaths: string[] }> {
    const client = host.client;
    if (!c.media?.length || !client?.fetchMedia || !host.saveNodeMedia) {
      return { media: undefined, missingPaths: [], retryPaths: [] };
    }
    const landed: string[] = [];
    const missingPaths: string[] = [];
    const retryPaths: string[] = [];
    for (const nodePath of c.media) {
      try {
        const bytes = await client.fetchMedia({
          baseUrl: node.baseUrl, token: node.token, runId: node.runId, path: nodePath, delegation: node.delegation,
        });
        if (bytes === null) { missingPaths.push(nodePath); continue; }
        const local = host.saveNodeMedia({ taskId, commentId: c.id, nodePath, bytes });
        if (local) landed.push(local); else retryPaths.push(nodePath);
      } catch (err) { retryPaths.push(nodePath); log(`nodo: allegato ${nodePath} del commento ${c.id} non scaricato su ${taskId}`, err); }
    }
    return { media: landed.length ? landed : undefined, missingPaths, retryPaths };
  }

  /** A delegated run has none: its machine is fixed by the capability, the node cannot move the card. */
  function nodeNeeds(node: NodeSlot, report: NodeRunReport): NodeNeeds | undefined {
    if (node.delegation) return undefined;
    return { reported: report.requires, capabilities: host.capabilitiesOf?.(node.machineId) ?? null };
  }

  async function mirrorNodeReport(taskId: string, node: NodeSlot, report: NodeRunReport): Promise<void> {
    const got = svc.get(taskId);
    if (!got) return;
    // What the node's agent declared the card needs is true of the card, not of that node's copy.
    const reported = nodeNeeds(node, report)?.reported;
    if (reported?.length) {
      const requires = mergeRequires(got.task.requires, reported);
      if (requires.join() !== (got.task.requires ?? []).join()) {
        try { emit(svc.update({ taskId, actor: "agent", by: "dispatcher", patch: { requires } })); }
        catch (err) { log(`node: requires not mirrored on ${taskId}`, err); }
      }
    }
    if (report.dispatchState && report.dispatchState !== got.task.dispatchState) {
      try { emit(svc.setDispatchState({ taskId, state: report.dispatchState })); }
      catch (err) { log(`nodo: chip non specchiato su ${taskId}`, err); }
    }
    // The node's spend lands on THIS card, so the origin's project meter sees it.
    // Absolute floors: the same report twice moves nothing.
    if (report.usage && (report.usage.tokens > 0 || report.usage.costCents > 0)) {
      try {
        emit(svc.raiseAgentUsage({
          taskId, tokens: report.usage.tokens, cacheReadTokens: report.usage.cacheReadTokens, costCents: report.usage.costCents,
        }));
      } catch (err) { log(`nodo: consumo non specchiato su ${taskId}`, err); }
    }
    if (!node.primed) {
      // The FIRST report carries what the node wrote before anybody polled:
      // its own "mirrored from <origin>" note, which is this board's own
      // dispatch coming back. Writing it here would put "mirrored from us" on
      // the card it came from.
      node.primed = true;
      for (const c of report.comments) if (c.id) node.seen.add(c.id);
      return;
    }
    const anchored = new Set<string>();
    for (const c of got.comments ?? []) if (c.messageId) anchored.add(c.messageId);
    for (const c of report.comments) {
      if (!c.id || node.seen.has(c.id) || anchored.has(c.id)) continue;
      const fromAgent = isAgentAuthor(c.author);
      try {
        const { media, missingPaths, retryPaths } = await mirroredMedia(taskId, node, c);
        let gaveUpPaths: string[] = [];
        if (retryPaths.length) {
          // An exception (not a definitive `null`): retried whole on the next
          // poll, up to NODE_MEDIA_RETRY_POLLS, instead of landing forever
          // without its image on the first hiccup.
          const tries = (node.mediaRetries?.get(c.id) ?? 0) + 1;
          if (tries < NODE_MEDIA_RETRY_POLLS) {
            node.mediaRetries ??= new Map();
            node.mediaRetries.set(c.id, tries);
            continue;
          }
          gaveUpPaths = retryPaths;
        }
        node.mediaRetries?.delete(c.id);
        const absentPaths = [...missingPaths, ...gaveUpPaths];
        const content = absentPaths.length
          ? `${c.content}\n\n_Il nodo non ha più ${absentPaths.length === 1 ? "questo allegato" : "questi allegati"}: ${absentPaths.map((p) => basename(p)).join(", ")}._`
          : c.content;
        svc.addComment({
          taskId,
          // THE AGENT KEEPS ITS VOICE. On the node an agent signs `agent:<id>`,
          // and the old exact match on `"agent"` turned every one of its rows
          // into a system note: the review door then found no agent comment and
          // wrote its no-summary note under a summary that was there,
          // and the agent's question lost its buttons (91a42e8f, a5906c31,
          // 841c6eac on 2026-11-03, every PC delivery of that day).
          author: fromAgent ? boundAgentAuthor(c.author) : "system",
          // Only the thread: the node's CHAT never travels here, and the report
          // carries none by construction (`/api/nodes/runs/:id` returns task
          // comments and nothing else). An agent's comment stays a comment;
          // what the node's own machinery wrote stays bookkeeping.
          kind: c.kind === "delivery" ? "delivery" : fromAgent && c.kind === "comment" ? "comment" : "service",
          content,
          media,
          messageId: c.id,
        });
        node.seen.add(c.id);
      } catch (err) { log(`nodo: commento ${c.id} non specchiato su ${taskId}`, err); }
    }
  }

  /**
   * A node delivery reaches review here, never through the route that emits `task-deliver`, so the
   * user's hook (a retrospective, an audit) would never see a card that ran on a node. Emit the same
   * event with the node's own account of the run, because its chat lives in the node's database.
   * Detached and swallowed: a delivery that already landed must not wait on, or fail for, a hook.
   */
  function fireNodeDeliverHook(delivered: { id: string; projectId: string }, machineId: string, commit: string | null | undefined, nodeComments: NodeRunReport["comments"]): void {
    try {
      const hooks = host.client?.hooks ?? defaultLifecycleHooks();
      if (hooks.declares && !hooks.declares("task-deliver")) return;
      const comments = nodeComments.slice(-12).map((c) => ({ author: c.author, content: c.content.slice(0, 2000) }));
      void hooks.run("task-deliver", {
        hook_event_name: "task-deliver",
        session_id: delivered.id,
        cwd: host.client?.projectPathOf?.(delivered.projectId) ?? "",
        task_id: delivered.id,
        project_id: delivered.projectId,
        commit,
        node_run: true,
        machine_id: machineId,
        node_comments: comments,
      }).catch((err) => log(`nodo: hook task-deliver di ${delivered.id} non riuscito`, err));
    } catch (err) { log(`nodo: hook task-deliver di ${delivered.id} non avviato`, err); }
  }

  /**
   * The node's card reached review: the BRANCH comes back with it (KANBAN-76).
   *
   * A git bundle over the channel that is already authenticated, verified and
   * planted here as `refs/heads/<branch>`; from that point on the landing is
   * the local one, unchanged. No push, no shared remote. When the branch cannot
   * be planted the card still reaches review, with the reason on it: the work
   * exists on the node and a person has to be able to read what stopped it.
   */
  async function landNodeDelivery(taskId: string, node: NodeSlot, report: NodeRunReport): Promise<void> {
    // The slot goes inside, the review comes at the end, and the proof in between can take minutes:
    // nobody may launch the card again in that window.
    proving.add(taskId);
    try { await landNodeDeliveryUnguarded(taskId, node, report); } finally { proving.delete(taskId); }
  }

  async function landNodeDeliveryUnguarded(taskId: string, node: NodeSlot, report: NodeRunReport): Promise<void> {
    const client = host.client;
    if (!client) return;
    const name = nodeName(node.machineId);
    // The slot goes first: the run is over on the node, and what follows is
    // bookkeeping this board owes the card, not a run to keep polling.
    // The run stays OPEN until this round's delivery is on the card: a restart in
    // the download or in the plant then reattaches and lands it again. Closed
    // here, the restart concluded whatever delivery the row still held, the
    // round before (2604bf7b) or none at all (8a6718f0).
    inFlight.delete(taskId);
    const task = svc.get(taskId)?.task;
    if (!task) return;
    const branch = report.deliveryBranch;
    // The round's branch is the card's own from the first moment its name is known, even when
    // this delivery never reaches review (empty, plant failed, red checks): the land would
    // otherwise count the branch left behind as another session's work.
    if (branch) {
      try { svc.rememberAttemptBranch(taskId, branch); }
      catch (err) { log(`node: round branch ${branch} not registered on ${taskId}`, err); }
    }
    let planted: PlantBranchResult = {
      planted: false, commit: null, commitCount: 0, reason: report.reason || "il nodo non ha consegnato nessun ramo",
    };
    if (branch) {
      let bundle: Uint8Array | null = null;
      let fetchFailed: string | null = null;
      try {
        const got: BundleResult = await client.fetchBundle({
          baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation,
        });
        bundle = got.empty ? null : got.bytes;
      } catch (err) {
        fetchFailed = `il bundle non è arrivato dal nodo «${name}»`;
        log(`nodo: bundle della corsa ${node.runId} non scaricato`, err);
      }
      planted = fetchFailed
        ? { planted: false, commit: null, commitCount: 0, reason: fetchFailed }
        : await client
          .plantBranch({ projectId: task.projectId, branch, baseSha: report.baseSha, bundle })
          .catch((err): PlantBranchResult => {
            log(`nodo: impianto del ramo ${branch} fallito`, err);
            return { planted: false, commit: null, commitCount: 0, reason: "l'impianto del ramo è fallito su questa macchina" };
          });
      // The bundle download and the plant are awaits: a card closed meanwhile
      // keeps the delivery it was closed with, and the run is cancelled.
      if (svc.get(taskId)?.task?.status === "done") {
        svc.closeNodeRun(taskId);
        await retireDoneRun(taskId, node);
        return;
      }
      // Taken while the branch was coming over: no delivery is applied.
      if (svc.isHeld(taskId)) {
        svc.closeNodeRun(taskId);
        if (await cancelOnNode(node)) lastNodeRun.delete(taskId);
        return;
      }
      if (planted.planted) {
        const record = () => {
          try {
            // `recordDelivery` and not `setDeliveryBranch` alone: the commit and
            // the diffstat come from the node, and a card in review with a branch
            // but no commit has nothing for the landing to check.
            svc.recordDelivery({
              taskId,
              branch,
              commit: planted.commit ?? report.deliveryCommit,
              stat: nodeStat(report.stat),
            });
          } catch (err) { log(`nodo: consegna non registrata su ${taskId}`, err); }
        };
        // Recorded as soon as it is planted, and only then is the run closed. The proof commits on
        // top of the branch: with the run still open, a restart in it would plant the node's bundle
        // over that commit and git would refuse it (not fast-forward).
        record();
        svc.closeNodeRun(taskId);
        // The visual proof goes on the branch before review, so the card's tip carries it.
        // Never blocks the delivery: a failure leaves a note on the card.
        if (host.proveDelivery) {
          try {
            const proven = await host.proveDelivery(taskId, branch);
            if (proven) { planted = { ...planted, commit: proven }; record(); }
          } catch (err) { log(`nodo: prova visiva di ${taskId} non scritta`, err); }
        }
        // The same seam the local delivery uses. It writes nothing when the
        // card has no worktree here, which is a remote card by definition:
        // harmless, and it keeps the two lanes on one road.
        if (host.captureDelivery) {
          try { await host.captureDelivery(taskId); } catch { /* never block the delivery on git */ }
        }
      } else {
        // The node's commit, with the branch columns left alone: the land then
        // finds a delivered commit this checkout lacks and refuses, instead of
        // landing `priorBranch`, the round a person sent back. Recording the
        // node's branch would also break the next run, which starts from a
        // branch it must find here or on origin.
        try {
          svc.recordDelivery({
            taskId, branch: svc.get(taskId)?.task?.deliveryBranch ?? null,
            commit: report.deliveryCommit || UNPLANTED_DELIVERY_COMMIT,
          });
        } catch (err) { log(`node: unplanted delivery not recorded on ${taskId}`, err); }
      }
    }
    const fresh = svc.get(taskId)?.task;
    // The planted branch's own commit COUNT above its base, not the run's: a
    // run that adds nothing to a branch already ahead of main is a delivery
    // the review door must see, and `commitCount` answers that regardless of
    // what THIS run's own-commit capture could attribute to it.
    const producedNothing = planted.planted
      ? !!fresh && planted.commitCount === 0
      : !branch && !report.reason && !report.dispatchError;
    // A run that produced commits ends the streak: the next empty one is a first, not a repeat.
    if (!producedNothing) emptyRunBlocks.delete(taskId);
    const returned = !!fresh && producedNothing && await returnEmptyNodeRunToTodo(
      { svc, releaseAndEmit, emit, log, lastBlock: emptyRunBlocks, nameOf: nodeName, deliveryLanded: host.deliveryLanded, repoPathOfTask: host.repoPathOfTask, mainIsRed: host.mainIsRed, node: nodeNeeds(node, report) },
      fresh, name,
    );
    // The paths that recorded nothing above (no branch, plant failed) close the run here.
    svc.closeNodeRun(taskId);
    if (returned) return;
    // Everything from here on is the verdict on the delivery, run once the pre-review bar has answered.
    await finishLanding({
      taskId, name, branch: branch ?? null, planted, fresh: !!fresh, cloud: isCloudRun(node.baseUrl),
      dispatchError: report.dispatchError ?? null, reportCommit: report.deliveryCommit ?? null, delegated: !!node.delegation,
      fireHook: (delivered) => fireNodeDeliverHook(delivered, node.machineId, report.deliveryCommit, report.comments),
    });
  }

  /**
   * A delivery of THIS round, recorded before a restart and never concluded: the run is closed
   * (`landNodeDeliveryUnguarded` closes it only once the delivery is on the card), the card is still in progress, and the
   * recorded tip is not the one a review sent back (`priorCommit`). A chip at `starting` is a
   * launch cut before its run (see `queueAfterRestart`), never a landing.
   */
  function landedNotConcluded(task: Task): boolean {
    return task.status === "in_progress" && !!svc.nodeRunOf(task.id) && !!task.deliveryCommit
      && task.deliveryCommit !== (task.priorCommit ?? null) && task.dispatchState !== CHIP_STARTING;
  }

  const landingsInResume = new Set<string>();

  /**
   * The transport of a resumed landing: the planted branch on origin and its pull request, BEFORE the measure.
   * The measure is what a restart cuts, and it can wait on what only origin gives (a CI row reads the pushed
   * commit): with the push queued behind it, every restart in the measure left the branch here only, no PR and
   * no checks, and the card sat in progress with a silent log (18/12, 12 cards at the 06:53Z restart). A refusal
   * is only logged here: the conclusion asks again and parks the card with the reason, as for any landing.
   */
  async function resumeTransport(taskId: string, branch: string | null): Promise<void> {
    const publish = host.publishDelivery;
    if (!publish) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refusal = await Promise.race([
      publish(taskId),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve(`publishing the branch \`${branch}\` took more than ${NODE_PUBLISH_CEILING_MS / 1000} s`), NODE_PUBLISH_CEILING_MS); }),
    ]).catch((err: unknown) => `publishing the branch \`${branch}\` failed: ${err instanceof Error ? err.message : String(err)}`)
      .finally(() => clearTimeout(timer));
    log(refusal
      ? `nodo: ripresa di ${taskId}, il ramo ${branch} non è su origin (${refusal}): la misura va avanti, la conclusione lo richiede`
      : `nodo: ripresa di ${taskId}, il ramo ${branch} è su origin con la sua PR: riprendo la misura`);
  }

  /**
   * Concludes, after a restart, a landing the old process had not finished: no new run, no new fetch.
   * Transport first (branch on origin, PR), then the measure, then review. Everything is read from the card's
   * row, so a second restart anywhere in here simply resumes it again at the next boot.
   */
  function resumeLanding(task: Task): void {
    const machineId = task.machineId;
    if (landingsInResume.has(task.id) || measuringBeforeReview.has(task.id) || !machineId) return;
    landingsInResume.add(task.id);
    const planted = task.deliveryCommit !== UNPLANTED_DELIVERY_COMMIT;
    log(`nodo: la consegna della card ${task.id} era già qui prima del riavvio: riprendo trasporto e misura, nessuna corsa nuova`);
    // Held out of every sweep while the push runs, as during the measure (`stillOursToHandle`, `measuringIds`).
    if (planted) measuringBeforeReview.add(task.id);
    const transport = planted
      ? resumeTransport(task.id, task.deliveryBranch ?? null).finally(() => measuringBeforeReview.delete(task.id))
      : Promise.resolve();
    void transport.then(() => finishLanding({
      taskId: task.id, name: nodeName(machineId), branch: task.deliveryBranch ?? null, fresh: true, cloud: isCloudRun(host.client?.baseUrlOf(machineId)),
      planted: planted
        ? { planted: true, commit: task.deliveryCommit ?? null, commitCount: 1, reason: null }
        : { planted: false, commit: null, commitCount: 0, reason: "il ramo non era arrivato prima del riavvio" },
      dispatchError: null, reportCommit: task.deliveryCommit ?? null, delegated: !!task.delegatedStartCapabilityId,
      fireHook: (delivered) => fireNodeDeliverHook(delivered, machineId, task.deliveryCommit, []),
    }))
      .catch((err) => log(`nodo: ripresa della consegna di ${task.id} non riuscita`, err))
      .finally(() => landingsInResume.delete(task.id));
  }

  function isCloudRun(baseUrl: string | null | undefined): boolean {
    return !!baseUrl?.startsWith("claude-cloud:");
  }

  /**
   * A cloud delivery that owes pictures and brought none does not enter review.
   * First round: back to the session with the reason. Second: off the cloud, to a
   * machine with a browser, or parked when there is none. `true` = handled.
   */
  function sendBackForPictures(taskId: string, name: string): boolean {
    const got = svc.get(taskId);
    if (!got || !asksVisualProof(got.task) || returnedPictures(got.comments ?? [])) return false;
    const { task } = got;
    const again = picturelessRounds(got.comments ?? [], isPersonWord) > 0;
    try {
      if (!again) {
        releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true });
        svc.addComment({ taskId, author: "system", content: noPicturesMessage() });
        return true;
      }
      const skipped = [...(task.overflowSkipMachines ?? []), ...(task.machineId ? [task.machineId] : [])];
      if (host.pictureMachineExists?.(task, skipped) === false) {
        svc.addComment({ taskId, author: "system", content: noPicturesMoveNote(name) });
        parkNodeCard(task, noPicturesParkReason());
        return true;
      }
      releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true });
      // Written here and not through `requeueOffMachine`: its sole-machine branch would keep the card on the cloud.
      emit(svc.update({ taskId, actor: "agent", by: "dispatcher", patch: { machineId: null, ...(skipped.length ? { overflowSkip: { machineId: [...new Set(skipped)].join(","), until: new Date(Date.now() + NO_PICTURES_SKIP_MS).toISOString() } } : {}) } }));
      svc.addComment({ taskId, author: "system", kind: "service", content: noPicturesMoveNote(name) });
      return true;
    } catch (err) {
      log(`node: card ${taskId} without pictures not sent back`, err);
      return false;
    }
  }

  /** What concluding a landing needs: from the node's report, or after a restart from the card's own row (`resumeLanding`). */
  type Landing = {
    taskId: string; name: string; branch: string | null; planted: PlantBranchResult; fresh: boolean;
    dispatchError: string | null; reportCommit: string | null; delegated: boolean; cloud: boolean;
    fireHook: (delivered: { id: string; projectId: string }) => void;
  };

  /** The measure before review and the move to review (or back to the agent on a red): the end of every landing. */
  async function finishLanding(l: Landing): Promise<void> {
    const { taskId, name, branch } = l;
    let { planted } = l;
    // `parkWhenSpent`: a red that CI will certainly repeat (D24) never enters review once the refusals ran out.
    const conclude = async (red: string | null, parkWhenSpent = false): Promise<void> => {
      if (svc.get(taskId)?.task?.status === "done" || svc.isHeld(taskId)) return;
      // A delivery whose commits are not on origin never reaches review: a push that fails, throws or takes too
      // long parks the card with the reason, the same refusal a local delivery gets (`review_branch_unpublished`).
      if (planted.planted && !l.dispatchError) {
        const publish = host.publishDelivery;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const refusal = await Promise.race([
          publish ? publish(taskId) : Promise.resolve(`the publish check is not wired, the branch \`${branch}\` cannot be verified on origin`),
          new Promise<string>((resolve) => { timer = setTimeout(() => resolve(`publishing the branch \`${branch}\` took more than ${NODE_PUBLISH_CEILING_MS / 1000} s`), NODE_PUBLISH_CEILING_MS); }),
        ]).catch((err: unknown) => `publishing the branch \`${branch}\` failed: ${err instanceof Error ? err.message : String(err)}`)
          .finally(() => clearTimeout(timer));
        // Publishing takes minutes: a person may have taken the card meanwhile.
        if (svc.isHeld(taskId)) return;
        const card = svc.get(taskId)?.task;
        // The publish check closed the card: a merged pull request already carries the branch.
        if (card?.status === "done") return;
        if (refusal && card) { parkNodeCard(card, `La consegna del nodo «${name}» non è in review: ${refusal}`); return; }
      }
      const bounced = nodePreReviewBounces(svc.get(taskId)?.comments ?? []);
      if (red && bounced < MAX_AUTO_BOUNCES) {
        try {
          releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true });
          svc.addComment({ taskId, author: "system", content: nodePreReviewRedMessage(bounced + 1, red) });
          return;
        } catch (err) { log(`nodo: card ${taskId} rossa non tornata all'agente`, err); }
      }
      const spent = red && parkWhenSpent ? svc.get(taskId)?.task : undefined;
      if (red && spent) { parkNodeCard(spent, nodePreReviewExhaustedReason(name, red)); return; }
      if (l.cloud && planted.planted && !l.dispatchError && sendBackForPictures(taskId, name)) return;
      // A run that returned no branch wasted its round: block the machine for this repository and put the
      // card back in the queue, where the dispatcher moves it to another machine. Bounded, so a card no
      // machine can publish still ends in review after a few rounds.
      if (!planted.planted && !red && !planted.commit && !l.reportCommit && !(l.dispatchError && parseCloudWeeklyLimit(l.dispatchError))) {
        const card = svc.get(taskId);
        const earlier = (card?.comments ?? []).filter((c) => c.author === "system" && c.content.startsWith(NO_BRANCH_REQUEUE_NOTE)).length;
        if (card?.task && earlier < MAX_NO_BRANCH_REQUEUES) {
          try {
            if (card.task.machineId) host.blockPublish?.(card.task.machineId, card.task.projectId);
            releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true });
            svc.addComment({ taskId, author: "system", content: noBranchRequeueNote(name, planted.reason) });
            return;
          } catch (err) { log(`nodo: card ${taskId} senza ramo non rimessa in coda`, err); }
        }
      }
      const reason = branchFromNodeNote(name, planted.planted, planted.reason);
      const nextMove = planted.planted
        ? "Da qui l'atterraggio è quello di sempre: guarda il diff e approva, oppure rimandala indietro."
        : "Il lavoro è sul nodo, non qui: sistema quello che manca e rimanda indietro la card per farla riconsegnare.";
      try {
        // A planted branch asks nobody anything: the next move is a line of the note, not the card's question.
        // Passed as `nextMove` it became the card's `human_ask`, and a card that asks something is never
        // landed alone nor sent back on a red: every green node delivery waited for a person (14/11, 19d684fb).
        const delivered = planted.planted
          ? svc.deliverToReviewBySystem({ taskId, reason: `${reason} ${nextMove}`, quietReason: true, deliveredTip: planted.commit ?? l.reportCommit ?? null })
          : svc.deliverToReviewBySystem({ taskId, reason, nextMove, quietReason: true, deliveredTip: planted.commit ?? l.reportCommit ?? null });
        if (l.delegated) {
          try { host.recordDelegatedPhase?.({ taskId, phase: "completed", outcome: "review" }); }
          catch { /* audit never blocks delivery */ }
        }
        // The refusals ran out: the card goes on, and still says what is red.
        if (red) svc.addComment({ taskId, author: "system", content: nodePreReviewRedMessage(MAX_AUTO_BOUNCES, red) });
        emit(delivered);
        l.fireHook(delivered);
        // The review rewrites the chip and clears dispatch_error: a node that closed on an error
        // (the Claude cloud does) gets its code back, so the card does not read like a success.
        if (l.dispatchError) {
          try { emit(svc.setDispatchState({ taskId, state: delivered.dispatchState ?? "needs_input", error: l.dispatchError })); }
          catch (err) { log(`nodo: errore non specchiato su ${taskId}`, err); }
        }
        // Same edge the local system delivery emits: without it the review-ready
        // notification never fires for a card that never passed through the route.
        // Only a card that waits on a PERSON rings (`awaitsHuman`, shared/workflow.ts).
        if (awaitsHuman(delivered)) {
          try {
            host.broadcast({
              type: "task:review-ready",
              projectId: delivered.projectId,
              taskId: delivered.id,
              taskTitle: delivered.text || "Task",
              reason: "system-delivered",
            });
          } catch { /* best-effort */ }
        }
        // A run that closed on an error (a quota stop with half a commit) is planted so a person can
        // see what it left, but it is never measured for a land of its own.
        if (planted.planted && !l.dispatchError) void host.measureDelivery?.(taskId)?.catch((err) => log(`nodo: misura della consegna ${taskId} fallita`, err));
      } catch (err) { log(`nodo: consegna in review non riuscita per ${taskId}`, err); }
    };
    // D24 like a local delivery: a planted branch with no `Req:`/`Change:` goes back to the agent, bounded by the
    // same auto-bounce cap as any red. A check that cannot run lets the delivery through; CI still holds the line.
    if (l.fresh && planted.planted && !l.dispatchError && branch && host.workRefBeforeReview) {
      const missing = await host.workRefBeforeReview(taskId, branch).catch((err: unknown) => { log(`nodo: controllo work-ref di ${taskId} fallito`, err); return null; });
      if (typeof missing === "string") return conclude(missing, true);
      if (missing) {
        // The board added the trailer commit: the card's delivery is that tip, with the same numbers (it is empty).
        planted = { ...planted, commit: missing.tip };
        const card = svc.get(taskId)?.task;
        const stat = card && card.deliveryFilesChanged !== null
          ? { filesChanged: card.deliveryFilesChanged, insertions: card.deliveryInsertions ?? 0, deletions: card.deliveryDeletions ?? 0 }
          : null;
        try { svc.recordDelivery({ taskId, branch, commit: missing.tip, stat }); }
        catch (err) { log(`nodo: consegna non registrata su ${taskId}`, err); }
      }
    }
    // The same gate a local delivery passes: a red goes back to the agent inside its run, not into a review round.
    // Detached from the reconcile pass: the measure can last minutes and the pass polls every other run, so the
    // verdict comes back through `conclude` and the card is held out of every sweep while it is measured.
    if (l.fresh && planted.planted && !l.dispatchError && host.measureDeliveryRed) {
      measuringBeforeReview.add(taskId);
      const measuredRun = svc.nodeRunOf(taskId);
      // A wall-clock ceiling: the meter caps its legs, not a hung checkout or gate. Null means "go on to review".
      // It starts when the meter gives the measure its slot (`onSlot`), never while the card waits in the queue
      // for one: at a boot that resumes 20+ landings the ones behind the first three (`maxParallel`) spent their
      // whole ceiling queued and went to review unmeasured (18/12, 06:53Z).
      let ceiling: ReturnType<typeof setTimeout> | undefined;
      let startCeiling: () => void = () => undefined;
      const timedOut = new Promise<null>((resolve) => {
        startCeiling = () => {
          if (ceiling !== undefined) return;
          ceiling = setTimeout(() => { log(`nodo: misura prima della review di ${taskId} oltre il tetto, si procede senza`); resolve(null); }, host.measureCeilingMs ?? MEASURE_BEFORE_REVIEW_CEILING_MS);
        };
      });
      void Promise.race([host.measureDeliveryRed(taskId, { onSlot: startCeiling, waitCeilingMs: host.measureCeilingMs ?? MEASURE_BEFORE_REVIEW_CEILING_MS }), timedOut])
        .catch((err) => { log(`nodo: misura prima della review fallita per ${taskId}`, err); return null; })
        .then((red) => {
          // Another measure of this card is running and never moves it out of in_progress: nobody else would
          // conclude it, so go on to review as an unmeasured delivery.
          if (red === undefined) log(`nodo: misura di ${taskId} già in corso, si procede senza`);
          // The card moved while the measure ran (a person dragged it, another run started): the verdict is stale.
          const current = svc.get(taskId)?.task;
          if (!current || current.status !== "in_progress" || svc.nodeRunOf(taskId) !== measuredRun || inFlight.has(taskId) || launching.has(taskId)) {
            log(`nodo: verdetto della misura di ${taskId} scartato, la card non è più com'era`);
            return;
          }
          return conclude(red ?? null);
        })
        .catch((err) => log(`nodo: verdetto della misura non applicato su ${taskId}`, err))
        .finally(() => { clearTimeout(ceiling); measuringBeforeReview.delete(taskId); });
      return;
    }
    await conclude(null);
  }

  /**
   * The note a retired mirror leaves, replaced (not repeated) if it happens again.
   */
  const NODE_OLD_MIRROR_NOTE = "La corsa sul nodo era la copia della consegna precedente";

  /**
   * Is this report the PREVIOUS round's delivery coming back? A run that has just been created cannot
   * already have delivered, so a first answer in review whose delivery comment this card has already
   * taken in (the anchor is the node's comment id) is the old mirror. It happens after a restart of this
   * server: `lastNodeRun` lives in memory, nobody cancels the old run, and the node answers `createRun`
   * with the live mirror of the card as it is (ff293eda, 26/10: the old branch was landed again).
   */
  function isPreviousDelivery(taskId: string, report: NodeRunReport): boolean {
    const anchored = new Set<string>();
    for (const c of svc.get(taskId)?.comments ?? []) if (c.messageId) anchored.add(c.messageId);
    return report.comments.some((c) => c.kind === "delivery" && anchored.has(c.id));
  }

  /**
   * Cancel the old mirror on the node and send the card back to the queue, attempt refunded: the next
   * dispatch creates a NEW run, with the thread as it is now. `false` = the cancel did not go through,
   * and then nothing else happens: re-queueing would hand the same mirror back.
   */
  async function retirePreviousMirror(taskId: string, node: NodeSlot): Promise<boolean> {
    try { await host.client!.cancelRun({ baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation }); }
    catch (err) { log(`nodo: la copia vecchia ${node.runId} non si è cancellata`, err); return false; }
    lastNodeRun.delete(taskId);
    // The slot goes first, as in `landNodeDelivery`: a card still «in flight» is never dispatched again.
    inFlight.delete(taskId);
    try {
      svc.addComment({
        taskId, author: "system", kind: "service", replaces: NODE_OLD_MIRROR_NOTE,
        content: `${NODE_OLD_MIRROR_NOTE} (il nodo la conservava): l'ho cancellata, la card riparte da capo con la discussione di adesso.`,
      });
    } catch { /* dedupe/best-effort */ }
    try { releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true }); }
    catch (err) { log(`nodo: la card ${taskId} non è tornata in coda dopo la copia vecchia`, err); }
    return true;
  }

  /**
   * ONE POLL PER REMOTE SLOT, every reconcile tick. This is the whole life
   * signal of a remote run: there is no promise to await and no process to
   * probe (KANBAN-76, KANBAN-77).
   */
  /**
   * The cloud answered with its weekly-limit wall: the plan is spent until the
   * reset the message names. The hold is set, so the overflow picks the PC while
   * it lasts. A run that brought no branch did no work: the card goes back to
   * the queue and off the cloud, when the overflow put it there, instead of
   * landing in review as an empty delivery. A run that DID deliver a branch
   * still lands: the work is not lost, only the hold is recorded.
   * Returns true when the card was requeued.
   */
  function stopOnWeeklyLimit(taskId: string, report: NodeRunReport, task: Task | undefined): boolean {
    let limit: CloudWeeklyLimit | null = null;
    for (const text of [report.reason, report.dispatchError, ...report.comments.map((c) => c.content)]) {
      limit = text ? parseCloudWeeklyLimit(text) : null;
      if (limit) break;
    }
    if (!limit) return false;
    // One login out of quota is not the cloud out of quota: block that login and let the next one take the card.
    let otherAccountLeft = false;
    if (report.account) {
      try { otherAccountLeft = host.client?.blockCloudAccount?.(report.account, limit.reason, limit.untilMs) ?? false; }
      catch (err) { log("nodo: account cloud non bloccato", err); }
    }
    if (!otherAccountLeft) {
      try { setProviderHold({ untilMs: limit.untilMs, window: "seven_day", reason: limit.reason, provider: CLOUD_HOLD_KEY }); }
      catch (err) { log("nodo: fermo del limite settimanale non registrato", err); }
    }
    // A card put on the cloud by hand would come straight back here until the
    // reset: it stays in review with the message, where a person sees why.
    if (report.deliveryBranch || !task || !task.overflowedAt) return false;
    inFlight.delete(taskId);
    log(`nodo: ${taskId} tornata in coda, limite settimanale del cloud fino a ${new Date(limit.untilMs).toISOString()}`);
    requeueOffMachine(taskId,
      `Il Cloud ha risposto col limite settimanale del piano Claude (riprende ${new Date(limit.untilMs).toISOString().slice(0, 16).replace("T", " ")} UTC). ` +
        (otherAccountLeft ? "Rimetto la card in coda: riparte sul prossimo account del Cloud." : "Rimetto la card in coda: finché dura il fermo va sul PC o sul Mac."));
    return true;
  }

  /**
   * The work clock of a card that runs elsewhere, from what the run reports. No
   * turn opens here for it, so nothing ever booked its time: 165 of the 193
   * cards other machines closed by 23/12 read zero. Before the mirror on
   * purpose: the first estimate asks for a card nobody has worked on yet, and
   * the mirror writes the tokens the run already spent.
   */
  function keepRemoteClock(taskId: string, report: NodeRunReport): void {
    try {
      if (report.status === "in_progress" && report.dispatchState === CHIP_WORKING && !report.archived) {
        // `wentOn`: this server may have been away, the run was not.
        const known = svc.get(taskId)?.task;
        if (known?.workSince) svc.bookWork({ taskId, wentOn: true });
        else {
          // First seen at work well after it left, and not queued or being prepared over there: this server was away while it began.
          const left = known?.inProgressAt ? Date.parse(known.inProgressAt) : NaN;
          const underWay = known?.dispatchState !== "queued" && known?.dispatchState !== CHIP_STARTING && Date.now() - left > WORK_BOOK_EVERY_MS;
          const started = svc.startWork({ taskId, underWay });
          if (started) emit(started);
        }
        return;
      }
      const stopped = svc.stopWork({ taskId, lastAliveAt: report.aliveAt ?? undefined });
      if (stopped) emit(stopped);
    } catch (err) { log(`node: work clock of ${taskId} not kept`, err); }
  }

  async function poll(): Promise<void> {
    const client = host.client;
    if (!client) return;
    for (const [taskId, slot] of [...inFlight]) {
      const node = slot.node;
      if (!node) continue;
      // A card closed while its run was alive: cancel the run on the node and
      // clear the chip. Left alone, the mirror rewrote `working` on a done card
      // and the delivery that followed carried it back to review (12/11, 17436204).
      if (svc.get(taskId)?.task?.status === "done") {
        await retireDoneRun(taskId, node);
        continue;
      }
      if (node.cancelPending || svc.isHeld(taskId)) {
        await cancelTask(taskId);
        continue;
      }
      const task = svc.get(taskId)?.task;
      if (task?.delegatedStartCapabilityId && !host.delegatedPolicyForTask?.(taskId)) {
        await cancelTask(taskId);
        continue;
      }
      // A human PATCHed the card back to `todo` while this remote slot was
      // still open — the usual move to try to restart a card that looks
      // stuck. `inFlight` is dispatcher memory, not a card field: the patch
      // alone never freed it, so the next poll kept re-mirroring the node's
      // old chip onto a card whose mandate had already changed, and the card
      // sat in `todo` forever — only a restart (which empties `inFlight`)
      // ever unstuck it. `review`/`done`/archived are NOT this case: those
      // already have their own dedicated treatment below (never requeued),
      // and unconditionally cancelling here would race it. Cancel the stale
      // run and free the slot: the ordinary dispatch loop picks the card up
      // again on its own, on its next tick.
      // Also the card that LEFT this node (moved to the Mac or to another machine) while its run was alive: the run
      // keeps building there for hours if nobody cuts it (06/12). The node's cancel also sweeps its worktree.
      const leftThisNode = !!task && task.status === "in_progress" && !task.archived && task.machineId !== node.machineId && !launching.has(taskId);
      // A card a person stopped (PATCH to backlog, then /stop) while the node still held its run: the node keeps
      // preparing the worktree and the mirror writes `starting`/`working` back over the stopped chip. A node
      // that PARKED the run itself frees the slot in the same pass that writes the backlog, so a backlog card
      // that still owns a slot here is always a local stop.
      if (task && (task.status === "todo" || task.status === "backlog" || leftThisNode)) {
        inFlight.delete(taskId);
        try { await client.cancelRun({ baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation }); lastNodeRun.delete(taskId); }
        catch (err) { log(`nodo: la corsa ${node.runId} di ${taskId} non si è cancellata dopo il cambio di stato o di nodo`, err); }
        continue;
      }
      let report: NodeRunReport;
      try {
        report = await client.readRun({
          baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation,
        });
      } catch (err) {
        // The node answered, and what it said is that THIS ACCOUNT cannot reach
        // the run (no active cloud environment, credentials refused). Counted as
        // a silent poll, it buried the run after thirty rounds with "did not
        // answer" and the cause was never written. The run id stays in
        // `lastNodeRun`: the next dispatch cancels it before starting another.
        // Parked only after `NODE_SETUP_POLLS` such answers in a row: a single
        // credential read that times out is not the account.
        if ((nodeFailureReason(err) === "cloud_setup" || nodeFailureReason(err) === "cloud_account") && task) {
          node.setupFails = (node.setupFails ?? 0) + 1;
          if (node.setupFails >= NODE_SETUP_POLLS) {
            const still = inFlight.get(taskId);
            if (!still || still.runId !== slot.runId) continue;
            inFlight.delete(taskId);
            parkNodeCard(task, cloudSetupParkReason(nodeName(node.machineId), err));
            continue;
          }
        } else {
          node.setupFails = 0;
        }
        node.fails++;
        log(`nodo: giro fallito per ${taskId} (${node.fails}/${NODE_DEAD_POLLS})`, err);
        continue;
      }
      // In the spirit of `ownsRun`: while this poll was in the air the run may
      // have been buried and the card re-dispatched onto a NEW run. A report
      // carrying a run this dispatcher no longer owns is DROPPED, or the card
      // collects two deliveries (KANBAN-77).
      const still = inFlight.get(taskId);
      if (!still || still.runId !== slot.runId || still.node?.runId !== node.runId) continue;
      // Taken while the poll was in the air: the report is not applied.
      if (svc.isHeld(taskId)) { await cancelTask(taskId); continue; }
      // The card may have been closed while `readRun` was in the air: the first
      // look above predates the report, and mirroring it would write `working`
      // back on a done card.
      if (svc.get(taskId)?.task?.status === "done") {
        await retireDoneRun(taskId, node);
        continue;
      }
      // A cloud wait keeps the pushed branch: recorded before anything can requeue the card, so the next run starts from it.
      if (report.status === "todo" && report.dispatchState === CHIP_WAITING && report.deliveryBranch && isCloudRun(node.baseUrl)) {
        try { svc.setDeliveryBranch(taskId, report.deliveryBranch); }
        catch (err) { log(`node: waiting branch ${report.deliveryBranch} not kept on ${taskId}`, err); }
      }
      const startsOver = report.status !== "review" && await questions.handOver(taskId, node) === "no_road";
      if (report.status !== "review" && await lateComment.requeue(taskId, node, startsOver)) continue;
      node.fails = 0;
      node.setupFails = 0;
      // The node just answered a poll: whatever closed the breaker before, it
      // is reachable again, and the next card may go to it.
      hangBreaker.success(node.machineId);
      if (!node.primed && report.status === "review" && isPreviousDelivery(taskId, report)) {
        if (await retirePreviousMirror(taskId, node)) continue;
        node.retireFails = (node.retireFails ?? 0) + 1;
        if (node.retireFails >= NODE_RETIRE_TRIES && task) {
          inFlight.delete(taskId);
          parkNodeCard(
            task,
            nodeKeepsOldCopyNote(nodeName(node.machineId)),
          );
        }
        continue;
      }
      keepRemoteClock(taskId, report);
      await mirrorNodeReport(taskId, node, report);
      await questions.mirror(taskId, node, report);
      // The agent on the node DECLARED a wait (`wait_for_condition`): there the card went back to
      // `todo` with the chip `waiting`, but here the mirror only ever received the chip and the
      // comment, so the card sat `in_progress` with an open run and no deferral for hours, out of
      // reach of both the deferral timer and the boot recovery. Apply the wait the way a local turn
      // does (`deferWait(..., "agent")`): card in todo, deferral set, node run closed.
      if (
        task && task.status === "in_progress" && !svc.isArchived?.(taskId)
        && report.status === "todo" && report.dispatchState === CHIP_WAITING
      ) {
        const declared = [...report.comments].reverse().find((c) => /^\s*in attesa/i.test(c.content));
        const why = report.reason?.trim().slice(0, 300) || declared?.content.replace(/^\s*in attesa:?\s*/i, "").trim().slice(0, 300) || "attesa dichiarata dall'agente sul nodo";
        // Asked while the run still holds the card: nobody else may take it meanwhile.
        const keepBranch = await svc.branchToKeep?.(taskId);
        inFlight.delete(taskId);
        lastNodeRun.delete(taskId);
        try { svc.closeNodeRun(taskId); } catch (err) { log(`nodo: corsa di ${taskId} non chiusa`, err); }
        // A wait for another machine is not a wait: deferred with its pin, the card went back to this same node.
        const fresh = svc.get(taskId)?.task ?? task;
        if (leaveUnfitNode({ svc, releaseAndEmit, emit, log }, fresh, nodeName(node.machineId), nodeNeeds(node, report))) continue;
        try { host.deferWait(taskId, why, report.waitMinutes ?? undefined, "agent", undefined, undefined, keepBranch); }
        catch (err) { log(`nodo: attesa dichiarata di ${taskId} non applicata`, err); }
        continue;
      }
      // The node parked the run ITSELF (`backlog` + `failed`/`blocked`: its own
      // dispatch ran out of road, e.g. no runtime for the model). It will never
      // come back no matter how many more times this polls it, and mirroring
      // the chip forever only kept the slot open and the card frozen wherever
      // it happened to be. Close the slot here and park the card with the
      // node's own reason, instead of waiting for a human to notice the chip
      // and drag the card back to `todo`.
      if (
        task && task.status === "in_progress" && !svc.isArchived?.(taskId)
        && report.status === "backlog" && (report.dispatchState === "failed" || report.dispatchState === CHIP_BLOCKED)
      ) {
        inFlight.delete(taskId);
        lastNodeRun.delete(taskId);
        const why = report.reason || report.dispatchError || "nessun motivo riportato";
        // The node has no agent for this card's model: a verdict on the node, not a failed start. The card
        // leaves it (no attempt spent, nothing parked) and the node is skipped for it.
        if (isModelUnavailable(why) && requeueOffMachine(taskId, `Il nodo «${nodeName(node.machineId)}» non ha il modello di questa card. La rimetto in coda: parte su un'altra macchina.`, undefined, node.machineId)) continue;
        parkNodeCard(task, `Il nodo «${nodeName(node.machineId)}» ha parcheggiato la corsa: ${why}`);
        continue;
      }
      // A run that answers every poll and never moves (see `node-run-stall.ts`): close it and requeue off that node.
      const observed = observeRun(node.stall, report, {
        now: (host.now ?? Date.now)(),
        launchedAt: task?.inProgressAt ? Date.parse(task.inProgressAt) : null,
      });
      node.stall = observed.watch;
      // MACHINE-72, work stealing: an overflow-placed run (a person's pin has no `overflowedAt`) queued on the node too long.
      const stolen = !!task?.overflowedAt && report.status === "todo" && report.dispatchState === "queued"
        && (host.now ?? Date.now)() - Date.parse(task.inProgressAt ?? "") >= STEAL_AFTER_MS
        && host.seatElsewhere?.(task, [...(task.overflowSkipMachines ?? []), node.machineId]) === true;
      if ((observed.stalled || stolen) && task && task.status === "in_progress" && !svc.isArchived?.(taskId)) {
        // A queued run that did not cancel would start on the node too: the card stays here until it does.
        try { await client.cancelRun({ baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation }); lastNodeRun.delete(taskId); }
        catch (err) { log(`nodo: la corsa ${node.runId} di ${taskId} non si è cancellata`, err); if (!observed.stalled) continue; }
        inFlight.delete(taskId);
        try { svc.closeNodeRun(taskId); } catch (err) { log(`nodo: corsa di ${taskId} non chiusa`, err); }
        requeueOffMachine(taskId, stolen
          ? `La card era in coda sul nodo «${nodeName(node.machineId)}» da oltre ${STEAL_AFTER_MS / 60_000} minuti mentre un'altra macchina ha posto. La rimetto in coda col tentativo rimborsato: parte dove c'è posto.`
          : `La corsa sul nodo «${nodeName(node.machineId)}» risponde ma non si muove da oltre ${NODE_STALL_MS / 3_600_000} ore (stato «${report.status}»). ` +
            "La chiudo e rimetto la card in coda col tentativo rimborsato: riparte su un'altra macchina.",
          undefined, node.machineId);
        continue;
      }
      if (report.status !== "review") continue;
      if (stopOnWeeklyLimit(taskId, report, task)) continue;
      // A paired node never sends `reason`: review with no branch and no error may be
      // the half second between the node's two writes, so give it a few polls.
      if (!report.deliveryBranch && !report.reason && !report.dispatchError) {
        node.reviewWithoutBranch = (node.reviewWithoutBranch ?? 0) + 1;
        if (node.reviewWithoutBranch < NODE_BRANCH_GRACE_POLLS) continue;
      }
      await landNodeDelivery(taskId, node, report);
    }
    // Never awaited: a node that does not answer must not hold the poll, and the recovery behind it.
    if (!mirrorSweep) {
      mirrorSweep = retireClosedMirrors()
        .catch((err) => log("node: retired mirrors sweep failed", err))
        .finally(() => { mirrorSweep = null; });
    }
  }

  /** Minutes a closed delivery may sit in progress before the sweep concludes it (a landing in memory never takes this long). */
  const STRANDED_DELIVERY_GRACE_MS = 5 * 60_000;
  /** Checks still running get a longer wait: they usually finish, and a hung one must not hold the card forever. */
  const STRANDED_RUNNING_CHECKS_GRACE_MS = 30 * 60_000;
  function strandedLongEnough(task: Task): boolean {
    const grace = task.checksState === "running" ? STRANDED_RUNNING_CHECKS_GRACE_MS : STRANDED_DELIVERY_GRACE_MS;
    const raw = task.updatedAt ?? "";
    const at = Date.parse(raw.includes("T") ? raw : `${raw.replace(" ", "T")}Z`);
    return Number.isNaN(at) || Date.now() - at >= grace;
  }

  /** Ends a node delivery that was recorded but never concluded: red checks back to the agent, otherwise review. */
  function concludeStranded(task: Task): void {
    const taskId = task.id;
    const bounced = nodePreReviewBounces(svc.get(taskId)?.comments ?? []);
    try {
      // Nothing recorded on a card that has delivered before: the work of this round is on a branch
      // the row does not name, and a review would be approved over no delivery at all.
      const earlier = earlierBranchesOf(task);
      if (!task.deliveryBranch && !task.deliveryCommit && earlier.length > 0) {
        parkNodeCard(task, `La consegna del nodo non è in review: la card non ha registrato nessun ramo né commit, e ha già lavoro su ${earlier.map((b) => `\`${b}\``).join(", ")}. Controlla su origin qual è il ramo buono, poi rimandala.`);
        return;
      }
      if (task.checksState === "fail" && bounced < MAX_AUTO_BOUNCES) {
        releaseAndEmit({ taskId, requeue: true, rollbackAttempt: true });
        svc.addComment({ taskId, author: "system", content: nodePreReviewRedMessage(bounced + 1, "I check della consegna sono rossi: guarda il loro esito sulla card.") });
        return;
      }
      const delivered = svc.deliverToReviewBySystem({
        taskId,
        reason: "La consegna del nodo era rimasta in lavorazione senza essere conclusa: la porto in review.",
        quietReason: true,
        deliveredTip: task.deliveryCommit ?? null,
      });
      emit(delivered);
      fireNodeDeliverHook(delivered, task.machineId!, task.deliveryCommit, []);
    } catch (err) { log(`nodo: consegna ferma di ${taskId} non conclusa`, err); }
  }

  /**
   * A card that names a NODE is never RESUMED here (the recovery in `reconcile`
   * ends in `resume`, which opens a local topic and a local turn: for a remote
   * card that is the one thing KANBAN-76 forbids), but its run is not thrown
   * away either. `tasks.node_run_id` and the machine's `baseUrl`/token survive a
   * restart (13/11): what lived only in memory was the slot, not the run, so
   * this asks the node (with a timeout: a boot that waits on one hung node for
   * every other card is the queue's own failure mode) whether that run is
   * still OPEN — in_progress, todo (its grace window) or review, never the
   * card's own stale idea of the status — and REATTACHES the slot instead of
   * queueing over it. Only when the node says the run is gone, done or
   * parked, or answering fails, is the queue the honest move - the tick
   * re-dispatches the card, and that dispatch cancels the old run before
   * creating a new one (KANBAN-77). export-morti-2 lost 257 files and a clean
   * typecheck to three restarts before this (22/11, 0ed45466).
   */
  async function queueAfterRestart(task: Task): Promise<boolean | "reattached" | "waiting" | null> {
    if (!task.machineId || !host.client) return null;
    // Pinned to THIS machine: not a node card, the local recovery resumes it (same test as `remoteLaunch`).
    if (task.machineId === localMachineId()) return null;
    // Still being launched by this process: not an orphan of a restart.
    if (launching.has(task.id) || proving.has(task.id) || measuringBeforeReview.has(task.id)) return false;
    // A person took the card: nothing is resumed, concluded or requeued. An open run is cancelled.
    if (svc.isHeld(task.id)) {
      const runId = svc.nodeRunIsOpen(task.id) ? svc.nodeRunOf(task.id) : null;
      const baseUrl = host.client.baseUrlOf(task.machineId);
      const token = host.client.tokenOf(task.machineId);
      if (runId && baseUrl && token && await cancelOnNode({ machineId: task.machineId, baseUrl, token, runId, fails: 0, seen: new Set(), primed: true })) {
        lastNodeRun.delete(task.id);
        svc.closeNodeRun(task.id);
      }
      return false;
    }
    // The chip is no sign of an orphan: a remote card's chip is copied from the node by the poll
    // (needs_input, waiting...). What persists is whether a run is still open on the node. A card a
    // human closed and dragged back to In Progress has none: nothing to relaunch, leave it be.
    const runOpen = svc.nodeRunIsOpen(task.id);
    // LANDED, NOT YET CONCLUDED. A delivery closes the run, records the branch and plants it
    // here, then the card stays in_progress while the gate measures it (`finishLanding`). That
    // measure lived only in memory: a restart in it read the card as a launch cut before its
    // run, requeued it, and the node redid from scratch work already planted here (e8ca17e0
    // and 575c375d on 05/12). The row says all a landing needs, so it resumes from there.
    if (!runOpen && landedNotConcluded(task)) { resumeLanding(task); return false; }
    if (!runOpen) {
      // With no open run a card is either dragged to In Progress by hand (not an orphan: leave
      // it) or CUT BY THE SERVER while the launch had not created the run yet. The two differ by
      // the cut: `interrupted_at`, written by the shutdown, is later than the entry into
      // in-progress. Left alone, the second stayed in_progress forever with the node slot
      // counted as busy (f4dbe271, 17/11: the token rotation waited two days).
      //
      // A chip still at `starting` is the cut itself, whatever the mark says: the claim writes it
      // and `launching` takes the card in the same synchronous run (nothing awaited in between),
      // so with no launch of this process holding it, that launch died with the old process. The
      // mark cannot tell: it is written for in-flight turns only, and a second cut keeps the
      // first one's older mark (62be09ff).
      // A delivery already planted here (tip differs from the one sent back) whose run was closed
      // by the landing, cut while it was being measured before review: the run exists and finished,
      // so it is not a launch cut short. Requeueing would redo the whole run: go on to review as an
      // unmeasured delivery, the same way a measure past its ceiling does.
      // A delivery the node closed (chip `delivered`) that nobody concluded and that this card's tip
      // does not tell from the previous round's (or carries none): the branch above cannot see it, and
      // nothing else ever moved it, so it sat in progress with no run for days. A red check goes back to
      // the agent with the reason on the thread, anything else reaches review.
      if (task.dispatchState === "delivered" && strandedLongEnough(task)) { concludeStranded(task); return true; }
      if (task.deliveryCommit && task.deliveryCommit !== (task.priorCommit ?? null)) {
        try {
          emit(svc.deliverToReviewBySystem({
            taskId: task.id,
            reason: "La consegna del nodo era in misura quando il server si è riavviato: la porto in review senza la misura.",
            quietReason: true,
            deliveredTip: task.deliveryCommit,
          }));
          return true;
        } catch (err) {
          log(`node: cut delivery ${task.id} not sent to review after restart`, err);
          return false;
        }
      }
      const cut = task.interruptedAt, since = task.inProgressAt;
      if (task.dispatchState !== CHIP_STARTING && (!cut || !since || cut < since)) return false;
    }
    if (task.delegatedStartCapabilityId && !host.delegatedPolicyForTask?.(task.id)) {
      try {
        releaseAndEmit({
          taskId: task.id,
          requeue: false,
          rollbackAttempt: true,
          parkState: CHIP_BLOCKED,
          reason: "Delegated start authorization is no longer valid.",
        });
        return true;
      } catch (err) {
        log(`node: revoked delegated card ${task.id} was not stopped after restart`, err);
        return false;
      }
    }
    const runId = runOpen ? svc.nodeRunOf(task.id) : null;
    if (runOpen && runId) {
      const outcome = await reattachOpenRun(task, runId);
      // Said apart, not folded into `false`: the boot line counted every card resumed here as
      // nothing, and 7 cut against 4 resumed read as 3 lost (06/12, 21:15).
      if (outcome === "reattached") return "reattached";
      if (outcome === "skip" && !stillOursToHandle(task.id, runId)) return false;
      if (outcome !== "queue") return "waiting";
    }
    // A race can land here too (readRun said the run is closed WHILE another path was
    // already relaunching the same card): the same freshness check `reattachOpenRun`
    // runs before touching its slot, run one more time before requeueing over it.
    if (!stillOursToHandle(task.id, runId)) return false;
    try {
      svc.claimInterruption({
        taskId: task.id,
        note:
          `${SERVER_RESTART_NOTE}: la rimetto in coda (nessun tentativo consumato). ` +
          "Riparte sul nodo, dopo aver cancellato la corsa vecchia.",
      });
      releaseAndEmit({ taskId: task.id, requeue: true, rollbackAttempt: true });
      return true;
    } catch (err) {
      log(`nodo: card ${task.id} non rimessa in coda dopo il riavvio`, err);
      return false;
    }
  }

  /**
   * A run the node still counts as open: ongoing, in its grace window, or
   * finished but not yet landed here. `backlog` (parked by the node itself)
   * and `done` are NOT this - reattaching to either leaves the slot occupied
   * forever over a run that will never move again (regression found 22/11:
   * the old code checked only that `readRun` did not throw, so a 200 for a
   * cancelled or finished run was read as "still open").
   */
  const OPEN_NODE_RUN_STATUSES = new Set(["in_progress", "todo", "review"]);

  /** Since when each card's node has not answered the reattach (in memory: a restart starts the patience over). */
  const unansweredSince = new Map<string, number>();

  /**
   * Is this card still exactly what `queueAfterRestart`/`reattachOpenRun` read at the
   * top, with nobody else already holding it? `readRun` (and its timeout) takes a
   * while, and in that time the ordinary dispatch (`tick`, independent of this boot
   * reconcile) can relaunch the same card on its own - cancelling `expectedRunId` and
   * creating a new one. Acting on a stale read then would either overwrite the NEW
   * slot with this stale one, or requeue a card another path already owns.
   */
  function stillOursToHandle(taskId: string, expectedRunId: string | null): boolean {
    const fresh = svc.get(taskId)?.task;
    if (!fresh || fresh.status !== "in_progress") return false;
    if (inFlight.has(taskId) || launching.has(taskId) || proving.has(taskId) || measuringBeforeReview.has(taskId)) return false;
    if (expectedRunId !== null && svc.nodeRunOf(taskId) !== expectedRunId) return false;
    return true;
  }

  /**
   * Asks the node whether the run this card had open before the restart is still
   * there, and rebuilds the slot (inside the node's own seats, same as any other
   * launch) instead of queueing over it.
   * - `"reattached"` - the slot is rebuilt, the caller is done.
   * - `"queue"` - the node says the run is gone or closed (or there is no way to ask
   *   it: unpaired, revoked, unreachable, timed out), the caller falls back to the queue.
   * - `"skip"` - a concurrent relaunch already moved this card on, discovered either
   *   before touching the node or after it answered: neither reattaching NOR
   *   queueing is safe, the caller does nothing and leaves the other path alone.
   */
  async function reattachOpenRun(task: Task, runId: string): Promise<"reattached" | "queue" | "skip"> {
    const client = host.client;
    const machineId = task.machineId;
    if (!client || !machineId) return "queue";
    const baseUrl = client.baseUrlOf(machineId);
    const capabilityId = task.delegatedStartCapabilityId ?? null;
    const policy = capabilityId ? host.delegatedPolicyForTask?.(task.id) ?? null : null;
    // THE SAME GUARD `launchOnNode` PUTS BEFORE A TOKEN: an authorization that is gone, or
    // that now names another capability or another machine, must not be used to read the run
    // either. The queue is the honest move here rather than the park `launchOnNode` writes:
    // the tick right after takes the card through that very launch, which parks it with its
    // own reason instead of this path inventing a second wording for it.
    if (capabilityId && (!policy || policy.id !== capabilityId || policy.machineId !== machineId)) return "queue";
    const token = policy
      ? client.delegatedTokenOf?.(machineId, policy.id) ?? null
      : client.tokenOf(machineId);
    if (!baseUrl || !token) return "queue";
    const delegation: NodeRunBinding | undefined = policy ? {
      capabilityId: policy.id,
      subjectPersonId: policy.initiatorPersonId,
      subjectDeviceId: policy.initiatorDeviceId,
    } : undefined;
    let report: NodeRunReport;
    try {
      // A boot reads every orphan ONE AT A TIME (`task-dispatcher-reconcile.ts`):
      // a node that never answers must not hold up every other card behind it.
      report = await withTimeout(client.readRun({ baseUrl, token, runId, delegation }), MIRROR_CANCEL_TIMEOUT_MS);
    } catch (err) {
      // NOT ANSWERING IS NOT «GONE». Right after a restart the road to the node
      // (its tunnel) is often still coming back: «Unable to connect» there was read
      // as «the run is gone», the card went back to the queue, and the dispatch
      // after it CANCELLED the run that was still working on the node, to start
      // it over. Measured: b8599947, e6e7045a, 9921f549 lost their run at every
      // restart from 04/12 to 05/12, never once because the node said it was
      // closed. So any error but «not found» keeps the card's run: the next
      // reconcile asks again, and only past `NODE_REATTACH_PATIENCE_MS` of it
      // does the card go back to the queue. A 404 (or a closed status, below)
      // is believed at once, as before.
      if (!runIsGone(err)) {
        const t = (host.now ?? Date.now)();
        const since = unansweredSince.get(task.id) ?? t;
        if (!unansweredSince.has(task.id)) {
          unansweredSince.set(task.id, t);
          log(`nodo: la corsa ${runId} della card ${task.id} non risponde dopo il riavvio: resta sua, riprovo al prossimo giro`, err);
        }
        if (t - since < NODE_REATTACH_PATIENCE_MS) return "skip";
        log(`nodo: la corsa ${runId} della card ${task.id} non risponde da ${Math.round((t - since) / 60_000)} min, la rimetto in coda`);
      } else {
        log(`nodo: la corsa ${runId} della card ${task.id} non è stata ritrovata dopo il riavvio, la rimetto in coda`, err);
      }
      unansweredSince.delete(task.id);
      return "queue";
    }
    unansweredSince.delete(task.id);
    if (!OPEN_NODE_RUN_STATUSES.has(report.status)) {
      log(`nodo: la corsa ${runId} della card ${task.id} è chiusa sul nodo (${report.status}), la rimetto in coda`);
      return "queue";
    }
    // ARCHIVED IS NOT IN THE STATUS. The node's board DELETE archives the card and leaves
    // `in_progress` where it was, so an archived run reads as open: reattaching to one keeps
    // the seat for forty polls over work that will never move again, where a restart used to
    // put the card back in the queue.
    if (report.archived) {
      log(`nodo: la corsa ${runId} della card ${task.id} è archiviata sul nodo, la rimetto in coda`);
      return "queue";
    }
    // `report.status === "review"` with a delivery this card ALREADY carries is the exact
    // shape of ff293eda (26/10): the old run's own mirror, not new work to reattach to.
    if (report.status === "review" && report.deliveryCommit && report.deliveryCommit === task.deliveryCommit) return "queue";
    // THE ANCHOR GUARD, which a rebuilt slot would otherwise walk straight past: a card sent
    // back from review carries the tip it was sent back on in `priorCommit`, and a node that
    // still answers with that same delivery is handing back the work that was already
    // refused. Reattaching plants that old branch again after a restart, and only the
    // same-tip bounce stops it. `isPreviousDelivery` is deliberately NOT used here: it would
    // read the legitimate «a real run waiting for its branch» as old too.
    const priorCommit = (svc.get(task.id)?.task ?? task).priorCommit ?? null;
    if (report.status === "review" && report.deliveryCommit && report.deliveryCommit === priorCommit) {
      log(`nodo: la corsa ${runId} della card ${task.id} riporta la consegna già rimandata (${report.deliveryCommit}), la rimetto in coda`);
      return "queue";
    }
    // The readRun above took a while: re-check the card is still exactly where this call
    // left it before touching the slot. A relaunch in the meantime (burial, a human's
    // drag, another restart path) already owns `inFlight`/`launching`, or moved the card,
    // or cancelled/replaced this very run - overwriting its slot would strand that NEW run
    // on the node with nobody polling it (KANBAN-77, the two-deliveries defect in reverse).
    if (!stillOursToHandle(task.id, runId)) return "skip";
    host.beginRun(task.id, nodeSessionKey(machineId, runId));
    const slot = inFlight.get(task.id);
    if (!slot) return "skip";
    // `primed: true` and a `seen` seeded with only the node's own "mirrored from
    // us" note (the one `primed: false` swallows whole on a fresh launch, when it
    // is the only comment there) - the first poll after reattach mirrors every
    // comment written on the node WHILE THIS SERVER WAS DOWN instead of silently
    // adopting them as already-seen and losing them for good (export-morti-2,
    // 22/11: its summary and delivery line never made it back).
    const seen = new Set<string>();
    const mirrorNote = report.comments.find((c) => c.kind === "service" && c.content.startsWith("Card specchiata da "));
    if (mirrorNote) seen.add(mirrorNote.id);
    slot.node = { machineId, baseUrl, token, runId, fails: 0, seen, primed: true, briefedAt: svc.nodeRunBriefedAt(task.id) ?? undefined, ...(delegation ? { delegation } : {}) };
    return "reattached";
  }

  /**
   * The run of a card that is already done. The cancel is best effort: a node
   * that cannot be reached must not keep the slot forever, and a late report is
   * harmless now that a done card ignores system deliveries.
   */
  async function retireDoneRun(taskId: string, node: NodeSlot): Promise<void> {
    const client = host.client;
    if (client) {
      try {
        await client.cancelRun({ baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation });
      } catch (err) { log(`node: run ${node.runId} of the done card ${taskId} was not cancelled`, err); }
    }
    inFlight.delete(taskId);
    lastNodeRun.delete(taskId);
    try { releaseAndEmit({ taskId, requeue: false }); }
    catch (err) { log(`node: done card ${taskId} was not released`, err); }
  }

  /**
   * A card leaves its node for this machine ("this Mac only"): the run it left over there is
   * retired first, by the same road `launchOnNode` takes (cancel on the node, then clear the id),
   * or the node keeps a mirror in review and a buried run keeps working. False = the cancel did
   * not go through and the card must stay where it is, to be tried again next round.
   */
  async function retirePreviousRun(task: Task): Promise<boolean> {
    // Source of truth is the persisted column (`tasks.node_run_id`), read fresh: no in-memory map to be empty after a restart.
    const previous = svc.nodeRunOf(task.id);
    if (!previous) return true;
    const client = host.client;
    if (!client || !task.machineId) return false;
    const baseUrl = client.baseUrlOf(task.machineId);
    const policy = task.delegatedStartCapabilityId ? host.delegatedPolicyForTask?.(task.id) ?? null : null;
    const token = policy
      ? client.delegatedTokenOf?.(task.machineId, policy.id) ?? client.tokenOf(task.machineId)
      : client.tokenOf(task.machineId);
    if (!baseUrl || !token) return false;
    try {
      await withTimeout(client.cancelRun({
        baseUrl, token, runId: previous,
        delegation: policy ? {
          capabilityId: policy.id,
          subjectPersonId: policy.initiatorPersonId,
          subjectDeviceId: policy.initiatorDeviceId,
        } : undefined,
      }), MIRROR_CANCEL_TIMEOUT_MS);
    } catch (err) {
      if (!(isNodeError(err) && err.status === 404)) {
        log(`node: run ${previous} of card ${task.id} not retired, the card stays on its node`, err);
        return false;
      }
    }
    lastNodeRun.delete(task.id);
    return true;
  }

  /**
   * Mirrors left open on the node by cards that left the cycle (done or archived) after their run
   * came home. `landNodeDelivery` closes the slot here, and nothing else archived the mirror over
   * there: it stayed in review and the node GC kept its worktree forever (16/11, 145 worktrees on
   * the PC, disk under the dispatch floor). The cancel archives the node card, the branch stays
   * pinned there. Best effort and idempotent: a silent node is retried next round, a 404 is done.
   * A card in review here is NOT retired: a review sent back resumes from the branch.
   */
  let mirrorSweep: Promise<void> | null = null;
  // Runs the node answered with a verdict (409 and the like): when to ask again. A refusal is about
  // that one mirror, so it never silences the node, and it is logged once, not every round.
  const mirrorRefusedUntil = new Map<string, number>();
  async function retireClosedMirrors(): Promise<void> {
    const client = host.client;
    // One failed node is skipped for the rest of the round: 39 cancels to a dead PC would
    // otherwise each wait for the network to give up.
    const silent = new Set<string>();
    if (!client || !svc.retiredNodeRuns) return;
    let rows: ReturnType<NonNullable<TaskService["retiredNodeRuns"]>>;
    try { rows = svc.retiredNodeRuns(); } catch (err) { log("node: retired mirrors not read", err); return; }
    for (const row of rows) {
      // A live slot belongs to retireDoneRun or the restart path, not to this sweep.
      if (inFlight.has(row.taskId) || launching.has(row.taskId) || proving.has(row.taskId)) continue;
      if (!row.machineId) { lastNodeRun.delete(row.taskId); continue; }
      if (silent.has(row.machineId)) continue;
      if ((mirrorRefusedUntil.get(row.runId) ?? 0) > (host.now ?? Date.now)()) continue;
      const baseUrl = client.baseUrlOf(row.machineId);
      const policy = row.capabilityId ? host.delegatedPolicyForTask?.(row.taskId) ?? null : null;
      const token = policy
        ? client.delegatedTokenOf?.(row.machineId, policy.id) ?? client.tokenOf(row.machineId)
        : client.tokenOf(row.machineId);
      if (!baseUrl || !token) continue;
      try {
        await withTimeout(client.cancelRun({
          baseUrl, token, runId: row.runId,
          delegation: policy ? {
            capabilityId: policy.id,
            subjectPersonId: policy.initiatorPersonId,
            subjectDeviceId: policy.initiatorDeviceId,
          } : undefined,
        }), MIRROR_CANCEL_TIMEOUT_MS);
      } catch (err) {
        if (!(isNodeError(err) && err.status === 404)) {
          if (isNodeError(err) && err.status !== null) {
            // The node answered: only this row is refused, the rest of its mirrors still go.
            if (!mirrorRefusedUntil.has(row.runId)) {
              log(`node: mirror of run ${row.runId} (card ${row.taskId}) refused by the node, retrying every ${MIRROR_REFUSED_RETRY_MS / 60_000} min`, err);
            }
            mirrorRefusedUntil.set(row.runId, (host.now ?? Date.now)() + MIRROR_REFUSED_RETRY_MS);
            continue;
          }
          // Network error or timeout: the node is mute, skip it for the rest of the round.
          silent.add(row.machineId);
          log(`node: mirror of run ${row.runId} (card ${row.taskId}) not archived, retrying next round`, err);
          continue;
        }
      }
      mirrorRefusedUntil.delete(row.runId);
      // Only clear the id that was cancelled: a new dispatch may have written another meanwhile.
      if (lastNodeRun.get(row.taskId) === row.runId) lastNodeRun.delete(row.taskId);
    }
  }

  async function cancelTask(taskId: string): Promise<boolean | null> {
    const slot = inFlight.get(taskId);
    const node = slot?.node;
    const client = host.client;
    if (!slot || !node || !client) return null;
    if (node.cancelReason === "taken" || svc.isHeld(taskId)) return dropTakenRun(taskId, node);
    try {
      await client.cancelRun({
        baseUrl: node.baseUrl,
        token: node.token,
        runId: node.runId,
        delegation: node.delegation,
      });
    } catch (err) {
      log(`node: delegated run ${node.runId} cancellation failed`, err);
      try {
        emit(svc.setDispatchState({
          taskId,
          state: CHIP_BLOCKED,
          error: "delegated_cancel_unconfirmed",
        }));
      } catch { /* the persisted authority is still closed */ }
      return false;
    }
    inFlight.delete(taskId);
    lastNodeRun.delete(taskId);
    try {
      releaseAndEmit({
        taskId,
        requeue: false,
        rollbackAttempt: true,
        parkState: CHIP_BLOCKED,
        reason: node.cancelReason === "audit_binding_failed"
          ? "Remote run audit binding failed; cancellation is now confirmed."
          : "Delegated start authorization was revoked.",
      });
      if (node.delegation) {
        try { host.recordDelegatedPhase?.({ taskId, phase: "cancelled", outcome: "capability_revoked" }); }
        catch { /* audit never opens authority */ }
      }
    } catch (err) {
      log(`node: delegated card ${taskId} was not released after cancellation`, err);
    }
    return true;
  }

  /** Cancels one run on its node; false = not confirmed. */
  async function cancelOnNode(node: NodeSlot): Promise<boolean> {
    try {
      await host.client!.cancelRun({ baseUrl: node.baseUrl, token: node.token, runId: node.runId, delegation: node.delegation });
      return true;
    } catch (err) {
      log(`node: run ${node.runId} of a taken card not cancelled`, err);
      return false;
    }
  }

  /**
   * A person took the card: its run stops on the node and the card stays where it is. Nothing of the run is
   * applied from here on. An unconfirmed cancel keeps the slot, and the next poll asks again.
   */
  async function dropTakenRun(taskId: string, node: NodeSlot): Promise<boolean> {
    node.cancelPending = true;
    node.cancelReason = "taken";
    if (!await cancelOnNode(node)) return false;
    if (inFlight.get(taskId)?.node !== node) return true;
    inFlight.delete(taskId);
    lastNodeRun.delete(taskId);
    try {
      svc.closeNodeRun(taskId);
      emit(svc.setDispatchState({ taskId, state: null }));
    } catch (err) { log(`node: taken card ${taskId} not closed`, err); }
    return true;
  }

  const parkDeps: ParkDeps = { host, launching, lastNodeRun };

  /** Answers given on a card at work on a node leave now, instead of at the next round. */
  async function sendAnswers(taskId: string): Promise<void> {
    const node = inFlight.get(taskId)?.node;
    if (node) await questions.handOver(taskId, node);
  }

  return { remoteLaunch, sendAnswers, sweepVerdict, buryRun, poll, queueAfterRestart, cancelTask, retirePreviousRun, runsOn: (machineId) => runsOn(parkDeps, machineId), launchesInFlight: () => launchesInFlight(parkDeps), measuringIds: () => [...measuringBeforeReview], parkRun: (taskId, note) => parkRun(parkDeps, taskId, note) };
}
