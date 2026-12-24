/**
 * The three modules of the automatic merge as their own tests import them, with
 * the ported functions answered by Bun or by Rust (`TOPICS_PARITY_ENGINE`), and
 * every call recorded the same way. What is not ported is re-exported as it is.
 */
import * as land from "../../../server/services/auto-land";
import * as merge from "../../../server/services/task-automerge";
import * as gates from "../../../server/services/task-automerge-gates";
import { installWorktreeDeps } from "../../../server/lib/worktree-install-deps";
import type { PersonPath } from "../../../shared/workflow";
import { callAsync, callSync, instances, port, type Ports } from "./auto_merge-driver";
import {
  BRANCH_NAMES, CHECKOUTS, gitPort, landerPorts, mergePorts, recordedDelivery, recordedDoors, recordedGit, recordedSteps, RULES,
  type LanderDeps, type RunGit,
} from "./auto_merge-ports";
import { asked, logged, record, underway } from "./auto_merge-recording";

export * from "../../../server/services/auto-land";
export * from "../../../server/services/task-automerge";
export * from "../../../server/services/task-automerge-gates";

export type Engine = "bun" | "rust";
let engine: Engine = process.env.TOPICS_PARITY_ENGINE === "rust" ? "rust" : "bun";
/** For a test that asks both engines in one process. */
export function useEngine(next: Engine): void { engine = next; }

let made = 0;

/** A synchronous function of the modules. */
const now = <R>(op: string, args: unknown[], bun: () => R, ports: Ports = {}): R =>
  record(0, op, args, (entry) => (engine === "bun" ? bun() : (callSync(entry, 0, op, args, ports) as R)));

/** One that answers a promise. */
const later = <R>(op: string, args: unknown[], bun: () => Promise<R>, ports: Ports): Promise<R> =>
  record(0, op, args, (entry) => (engine === "bun" ? bun() : (callAsync(entry, 0, op, args, ports) as Promise<R>)));

/** The caller of the wrapper this runs in: the files whose git commands are the ported code's own. */
const PORTED = /[\\/]server[\\/]services[\\/](task-automerge|migrations-manifest-order)\.ts/;
const HARNESS = /[\\/]parity[\\/]auto_merge-/;
export function portedCaller(): string | null {
  const frames = (new Error().stack ?? "").split("\n").slice(1);
  const caller = frames.find((frame) => !HARNESS.test(frame)) ?? "";
  return PORTED.test(caller) ? caller.trim() : null;
}

/** In Bun one `runGit` serves the ported code and the helpers: only the first one's commands are written down. */
function bunGit(instance: number, runGit: RunGit): RunGit {
  const recorded = recordedGit(instance, runGit);
  return (cwd, args, opts) => (portedCaller() ? recorded(cwd, args, opts) : opts ? runGit(cwd, args, opts) : runGit(cwd, args));
}

export function createTaskAutoMerge(deps: merge.AutoMergeDeps): merge.TaskAutoMerge {
  const instance = ++made;
  const steps = recordedSteps(instance, deps);
  const real = merge.createTaskAutoMerge({ ...deps, ...steps, runGit: bunGit(instance, deps.runGit ?? merge.defaultRunGit) });
  const rust = engine === "rust";
  if (rust) {
    instances.set(instance, mergePorts(instance, deps, steps));
    callSync(undefined, instance, "merge.new", []);
  }
  const promise = <R>(op: string, args: unknown[], bun: () => Promise<R>, ports: Ports = {}, wired: unknown[] = args): Promise<R> =>
    record(instance, op, args, (entry) => (rust ? (callAsync(entry, instance, op, wired, ports) as Promise<R>) : bun()));
  const plainly = <R>(op: string, args: unknown[], bun: () => R): R =>
    record(instance, op, args, (entry) => (rust ? (callSync(entry, instance, op, args) as R) : bun()));
  return {
    tryMerge(taskId, title, delivery) {
      const seen = recordedDelivery(instance, delivery);
      return promise("merge.try_merge", [taskId, title, delivery], () => real.tryMerge(taskId, title, seen), {
        "delivery.before_merge": port(([sha]: [string]) => seen!.beforeMerge!(sha)),
      }, [taskId, title, delivery ? { ...delivery, beforeMerge: Boolean(delivery.beforeMerge) } : null]);
    },
    realign: (taskId) => promise("merge.realign", [taskId], () => real.realign(taskId)),
    buildClient: (repo) => promise("merge.build_client", [repo], () => real.buildClient(repo)),
    landedPullRequestProof: (taskId, sha) => promise("merge.landed_pull_request_proof", [taskId, sha], () => real.landedPullRequestProof(taskId, sha)),
    resolveRepoPath: (taskId) => plainly("merge.resolve_repo_path", [taskId], () => real.resolveRepoPath(taskId)),
    landRepoPath: (taskId) => plainly("merge.land_repo_path", [taskId], () => real.landRepoPath(taskId)),
    // Nobody calls it: not translated.
    whenIdle: real.whenIdle,
  };
}

export function createAutoLander(deps: LanderDeps): ReturnType<typeof land.createAutoLander> {
  const instance = ++made;
  const doors = recordedDoors(instance, deps, (inner) => (commit) => record(instance, "lander.recheck", [commit], () => inner(commit)));
  const real = land.createAutoLander(doors);
  const rust = engine === "rust";
  /**
   * In Bun an ask runs up to its first wait, the files of the delivery, before a
   * second one starts: the second finds the first in flight. Rust runs each on a
   * thread of its own, where that order is chance. So a second ask about a card
   * is sent while the files of the first are being answered, and answers first.
   */
  const followers = new Map<string, Array<() => Promise<unknown>>>();
  const release = async (taskId: string): Promise<void> => {
    await Promise.allSettled((followers.get(taskId)?.splice(0) ?? []).map((send) => send()));
  };
  const inTurn = <R>(taskId: string, ask: () => Promise<R>): Promise<R> => {
    const queued = followers.get(taskId);
    if (queued) {
      const answer = Promise.withResolvers<R>();
      queued.push(() => {
        ask().then(answer.resolve, answer.reject);
        return answer.promise;
      });
      return answer.promise;
    }
    followers.set(taskId, []);
    return ask().finally(async () => {
      await release(taskId);
      followers.delete(taskId);
    });
  };
  if (rust) {
    const ports = landerPorts(doors, (id) => (commit) => callAsync(underway(), instance, "lander.recheck", [id, commit]) as Promise<string | null>);
    const files = ports["deps.files"]!;
    ports["deps.files"] = (args, callback) => {
      const task = args[0] as string;
      return followers.get(task)?.length ? release(task).then(() => files(args, callback)) : files(args, callback);
    };
    instances.set(instance, ports);
    callSync(undefined, instance, "lander.new", [{ pollMs: deps.pollMs, maxWaitMs: deps.maxWaitMs }]);
  }
  const plainly = <R>(op: string, args: unknown[], bun: () => R): R =>
    record(instance, op, args, (entry) => (rust ? (callSync(entry, instance, op, args) as R) : bun()));
  return {
    tryLand: (projectId, taskId, how = {}) => record(instance, "lander.try_land", [projectId, taskId, Boolean(how.quiet)], (entry) => (rust
      ? (inTurn(taskId, () => callAsync(entry, instance, "lander.try_land", [projectId, taskId, Boolean(how.quiet)])) as ReturnType<typeof real.tryLand>)
      : real.tryLand(projectId, taskId, how))),
    forgetExcept: (inReview) => { plainly("lander.forget_except", [[...inReview]], () => real.forgetExcept(inReview)); },
    forget: (taskId) => { plainly("lander.forget", [taskId], () => real.forget(taskId)); },
    staleBaseRound: (taskId, stale, at = Date.now()) => plainly("lander.stale_base_round", [taskId, stale, at], () => real.staleBaseRound(taskId, stale, at)),
    isWaiting: (taskId) => plainly("lander.is_waiting", [taskId], () => real.isWaiting(taskId)),
  };
}

export const landFallout: typeof merge.landFallout = (code, context = {}) =>
  now("land_fallout", [code, context], () => merge.landFallout(code, context));

export const chooseMergeTarget: typeof merge.chooseMergeTarget = (live, declared, defaultBranch = "main") =>
  now("choose_merge_target", [live, declared, typeof defaultBranch === "string" ? defaultBranch : null], () => merge.chooseMergeTarget(live, declared, defaultBranch), {
    "card.default_branch_of": port(([repo]: [string]) => (typeof defaultBranch === "string" ? defaultBranch : defaultBranch(repo))),
  });

export const declaredDeliveryFor: typeof merge.declaredDeliveryFor = (deps) => (taskId) => {
  const log = (message: string, error?: unknown) => { logged(0, message, error); deps.log?.(message, error); };
  return record(0, "declared_delivery_for", [taskId], (entry) => {
    if (engine === "bun") return merge.declaredDeliveryFor({ ...deps, log })(taskId);
    const task = deps.getTask(taskId);
    if (!task) return null;
    let repo: string | null = null;
    try { repo = deps.resolveRepoPath(task.projectId); } catch (error) { log(`[land] checkout non risolto per ${taskId}`, error); }
    const read = {
      projectId: task.projectId, deliveryBranch: task.deliveryBranch, priorBranch: task.priorBranch,
      pastDeliveryBranches: task.pastDeliveryBranches ?? [],
    };
    return callSync(entry, 0, "declared_delivery_for", [read, repo], BRANCH_NAMES) as merge.DeclaredDelivery;
  });
};

export const normalizePatch: typeof merge.normalizePatch = (diff) => now("normalize_patch", [diff], () => merge.normalizePatch(diff));

export const worktreeDirtProbe: typeof merge.worktreeDirtProbe = (path, runGit = merge.defaultRunGit) =>
  later("worktree_dirt_probe", [path], () => merge.worktreeDirtProbe(path, bunGit(0, runGit)), { ...CHECKOUTS, ...gitPort(0, runGit) });

export const worktreeRealDirt: typeof merge.worktreeRealDirt = (path, runGit = merge.defaultRunGit) =>
  later("worktree_real_dirt", [path], () => merge.worktreeRealDirt(path, bunGit(0, runGit)), { ...CHECKOUTS, ...gitPort(0, runGit) });

export const amendWithStagedRewrite: typeof merge.amendWithStagedRewrite = (cwd, runGit = merge.defaultRunGit) =>
  later("amend_with_staged_rewrite", [cwd], () => merge.amendWithStagedRewrite(cwd, bunGit(0, runGit)), { ...CHECKOUTS, ...gitPort(0, runGit) });

export const runStaticGates: typeof gates.runStaticGates = (cwd, runScript, install = installWorktreeDeps) => {
  const run: typeof runScript = (at, args) => { asked(0, ["run_script", at, args]); return runScript(at, args); };
  const prepare: typeof install = (at) => { asked(0, ["install", at]); return install(at); };
  return later("run_static_gates", [cwd], () => gates.runStaticGates(cwd, run, prepare), {
    "gates.run_script": port(([at, args]: [string, string[]]) => run(at, args)),
    "gates.install": port(async ([at]: [string]) => (await prepare(at)) ?? {}),
  });
};

export const sameCommit: typeof land.sameCommit = (a, b) => now("same_commit", [a, b], () => land.sameCommit(a, b));
export const touchesServer: typeof land.touchesServer = (files) => now("touches_server", [files], () => land.touchesServer(files));
export const scheduledReviewCmd: typeof land.scheduledReviewCmd = (commit) => now("scheduled_review_cmd", [commit], () => land.scheduledReviewCmd(commit));
export const autoLandVerdict: typeof land.autoLandVerdict = (card, board, thread, delegated = false) =>
  now("auto_land_verdict", [card, board, thread, delegated], () => land.autoLandVerdict(card, board, thread, delegated), RULES);
export const personSpokeSinceReview: typeof land.personSpokeSinceReview = (reviewAt, thread) =>
  now("person_spoke_since_review", [reviewAt, thread], () => land.personSpokeSinceReview(reviewAt, thread), RULES);
export const personPlace: typeof land.personPlace = (path, extra: readonly PersonPath[] = []) =>
  now("person_place", [path, extra], () => land.personPlace(path, extra));
export const mayLandAloneByPlace: typeof land.mayLandAloneByPlace = (path, extra: readonly PersonPath[] = []) =>
  now("may_land_alone_by_place", [path, extra], () => land.mayLandAloneByPlace(path, extra));
export const classifyDelivery: typeof land.classifyDelivery = (files, judged = new Set(), extra = []) =>
  now("classify_delivery", [files, [...judged], extra], () => land.classifyDelivery(files, judged, extra));
