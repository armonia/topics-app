/**
 * The values the tasks router shares with the modules split out of it: the core
 * every one of them reads, and the functions they reach in each other.
 */
import type { AppContext } from "../types";
import type { TaskService } from "../services/tasks";
import type { TaskDispatcher } from "../services/task-dispatcher";
import type { createTaskAttemptStore } from "../services/task-attempts";
import type { createDeliveryCapture } from "../services/task-delivery-capture";
import type { createCiPhase } from "./tasks-ci-phase";
import type { createAutoLander } from "../services/auto-land";
import type { LandingTicket } from "../services/landing-queue";
import type { LandOutcome } from "../services/worktree-gc";
import type { ChecksLeg } from "../services/checks-gate";
import type { TasksRouterOpts } from "./tasks-opts";

export interface TasksCore {
  ctx: AppContext;
  opts: TasksRouterOpts | undefined;
  dispatcher: TaskDispatcher | undefined;
  svc: TaskService;
  attempts: ReturnType<typeof createTaskAttemptStore>;
  db: AppContext["db"];
  json: AppContext["json"];
  readJSON: AppContext["readJSON"];
  matchRoute: AppContext["matchRoute"];
  broadcastToAll: AppContext["broadcastToAll"];
  broadcastToTopicSubscribers: AppContext["broadcastToTopicSubscribers"];
  getTopicBySessionKey: AppContext["getTopicBySessionKey"];
  isPathAllowed: AppContext["isPathAllowed"];
}

// Filled by the factories, in the order the router builds them; read lazily.
export interface TasksLate {
  reapAfterLand(taskId: string, outcome: LandOutcome): Promise<void>;
  sweepRemoteDelivery(
    projectId: string, taskId: string, reason: string,
    over?: { cwd?: string | null; landed?: string | null; extra?: Array<string | null | undefined> },
  ): Promise<void>;
  capturaConsegna: ReturnType<typeof createDeliveryCapture>;
  triggerUrlProbe(taskId: string, outputUrl: string | null, projectId?: string): void;
  runChecksGate(
    taskId: string, projectId: string, legMs: number,
    /** `target`, when given, is the commit a pre-review realign just produced: a node delivery's detached
     *  checkout reattaches onto it instead of staying on the commit it had before. */
    checkout?: (target?: string) => Promise<{ cwd: string; commit: string | null } | null>,
    /** Drop a retained verdict first: the caller wants this commit measured again, not the last answer. */
    fresh?: boolean,
  ): Promise<ChecksLeg>;
  tellChatAboutChecksWait(
    sessionKey: string, topicId: string | null, taskId: string, projectId: string,
    task: { checksProgress?: { done: number; total: number } | null } | undefined,
  ): void;
  rememberDelivery(taskId: string, pathname: string, body: Record<string, unknown>): void;
  /** Re-issues a remembered PATCH once nothing this card's delivery depends on is still running
   *  (the checks gate, or any gate registered with `registerDeliveryGate`). A no-op if nothing was remembered. */
  settleDelivery(taskId: string): void;
  /** Lets another gate (e.g. `previewGate` in tasks-delivery-gate.ts) count as "still running"
   *  for `settleDelivery`'s purposes, so it does not re-issue a PATCH while that gate is mid-leg. */
  registerDeliveryGate(isRunning: (taskId: string) => boolean): void;
  /** Is the code running inside a PATCH the server re-issued to itself? */
  isReissue(): boolean;
  /** Writes a refusal nobody was waiting for on the card and wakes its agent. */
  refuseDelivery(taskId: string, refusal: Response): Promise<void>;
  wakesOnRefusal(taskId: string): boolean;
  checksWaitSince: Map<string, number>;
  /** Checks running right now in the gate's lanes (the scheduled review reads it to stay under the same cap). */
  checksRunning(): number;
  /** Ends this card's live round with no verdict; resolves when nothing of it runs any more (`ChecksGate.cancel`). */
  cancelChecks(taskId: string): Promise<void>;
  enterCiPhase: ReturnType<typeof createCiPhase>["enterCiPhase"];
  landDirect(projectId: string, taskId: string, landOpts?: { force?: boolean }): LandingTicket;
  afterDelivery: ReturnType<typeof createCiPhase>["afterDelivery"];
  enqueueLandOnDone(projectId: string, taskId: string, branch: string): LandingTicket | null;
  autoLander: ReturnType<typeof createAutoLander>;
  tasksRouter(req: Request, url: URL, pathname: string, method: string): Promise<Response | null>;
  forgetDeliveryMemo(taskId: string): void;
  captureDelivery<T extends { id: string; status: string }>(task: T, prevStatus?: string): Promise<T>;
}
