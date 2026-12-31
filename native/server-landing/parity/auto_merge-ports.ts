/**
 * The ports of the Rust merge, answered by the functions of the Bun server that
 * other cards own, or by the fakes a test injected, with the defaults of
 * `createTaskAutoMerge`. The names are `<trait>.<method>` of `src/ports/auto_merge.rs`.
 */
import { applyRenumber, planDuplicateIds, rewriteIdReferences, type RequirementOccurrence } from "../../../shared/spec-duplicate-ids";
import { agentAskInThread, askNeedsPerson } from "../../../shared/workflow";
import { whoCloses } from "../../../shared/task-labels";
import { commentAuthorLabel } from "../../../shared/comment-author";
import { isCiEvidenceCheck, isPersonSpeech, isThreadSpeech } from "../../../shared/board";
import { bundleBreakageReason } from "../../../scripts/lib/bundle/client-bundle";
import { gitEnvFor } from "../../../scripts/lib/git/git-identity";
import { isOwnGitRoot } from "../../../scripts/lib/git/git-own-root";
import { missingPackageManager, runScriptArgv } from "../../../server/lib/project-scripts";
import { discardWorktree } from "../../../server/lib/worktree-discard";
import { installWorktreeDeps } from "../../../server/lib/worktree-install-deps";
import type { createAutoLander } from "../../../server/services/auto-land";
import type { AutoLandComment } from "../../../shared/land-stops";
import { carriedBranch, isPlainBranchName } from "../../../server/services/branch-on-origin";
import { branchContentIsOnMain, branchContentWasOnMain, commitStatusFromRepo } from "../../../scripts/lib/git/branch-status";
import { workOnMain } from "../../../server/services/work-on-main";
import { mergeQueueHold, readCardPullRequest, type Rearm } from "../../../server/services/card-pull-request";
import { githubPort, type Got, type QueuedPullRequest } from "../../../server/services/ci-evidence";
import { findOrResignViolations } from "../../../server/services/land-attribution-gate";
import { advanceLiveCheckout, photographWork, precheckLiveCheckout } from "../../../server/services/land-carry";
import { undoLandMerge } from "../../../server/services/land-merge-undo";
import { mergeMessageRefused, neutralizeRefusedMergeMessage } from "../../../server/services/land-prepush-message";
import { createLandStall } from "../../../server/services/land-stall";
import { landViaPullRequest, requeueNote } from "../../../server/services/land-via-pull-request";
import { lastLook } from "../../../server/services/landing-last-look";
import { fetchMergedPullRequests, mergedPullRequestCarries } from "../../../server/services/merged-pr-proof";
import { repairManifestOrder } from "../../../server/services/migrations-manifest-order";
import { commitIsIn, countOwnCommits, otherLocalBranches, type GitRunEnv } from "../../../scripts/lib/git/own-commits";
import { migrationNumberCollision, specIdCollision } from "../../../server/services/realign-collisions";
import { defaultRunGit, GENERATED_BASELINES, runRepoScript, type AutoMergeDeps, type DeliverySnapshot } from "../../../server/services/task-automerge";
import { runStaticGates } from "../../../server/services/task-automerge-gates";
import { landedMergeRange } from "../../../server/services/task-diff-range";
import { contentProof } from "../../../server/services/task-landing-content-proof";
import { isHeldByBounceCap } from "../../../server/services/tasks/review-bounce";
import { resolveLandingBaseFresh } from "../../../server/services/worktree-base-ref";
import { realDirtPaths } from "../../../server/services/worktree-junk";
import { worktreeHasNoGit, worktreeRegistrationLost } from "../../../scripts/lib/git/worktree-registration";
import { scratchDir, scratchId, type ScratchKind } from "../../../server/services/worktree-scratch";
import { port, rebuilt, type Ports } from "./auto_merge-driver";
import { asked, logged } from "./auto_merge-recording";

export type RunGit = NonNullable<AutoMergeDeps["runGit"]>;
export type LanderDeps = Parameters<typeof createAutoLander>[0];
type Recheck = Parameters<LanderDeps["land"]>[2];

/** `runGit` that writes down every command it is given. */
export const recordedGit = (instance: number, runGit: RunGit): RunGit => (cwd, args, opts) => {
  asked(instance, ["git", cwd, args, ...(opts ? [{ ...opts }] : [])]);
  return opts ? runGit(cwd, args, opts) : runGit(cwd, args);
};

/** What a land calls and only the ported code calls, with its defaults, each call written down. */
export function recordedSteps(instance: number, deps: AutoMergeDeps) {
  const landVia = deps.landViaPullRequest ?? landViaPullRequest;
  const build = deps.runBuild ?? ((cwd: string) => runRepoScript(cwd, ["build:client"]));
  const baseline = deps.regenerateBaseline ?? (async (cwd: string, file: string) => {
    const script = GENERATED_BASELINES[file];
    return script ? runRepoScript(cwd, [script, "--update-baseline"]) : { code: 1, stdout: "", stderr: `${file}: not a generated baseline` };
  });
  const manifest = deps.regenerateManifest ?? ((cwd: string) => runRepoScript(cwd, ["scripts/gen-migrations-manifest.ts"]));
  const gates = deps.staticGates ?? ((cwd: string) => runStaticGates(cwd, runRepoScript));
  const verify = deps.verifyBundle ?? bundleBreakageReason;
  return {
    landViaPullRequest: (input, ...rest) => { asked(instance, ["land_via_pull_request", input]); return landVia(input, ...rest); },
    runBuild: (cwd) => { asked(instance, ["build", cwd]); return build(cwd); },
    regenerateBaseline: (cwd, file) => { asked(instance, ["regenerate_baseline", cwd, file]); return baseline(cwd, file); },
    regenerateManifest: (cwd) => { asked(instance, ["regenerate_manifest", cwd]); return manifest(cwd); },
    staticGates: (cwd) => { asked(instance, ["static_gates", cwd]); return gates(cwd); },
    verifyBundle: (dir) => { asked(instance, ["verify_bundle", dir]); return verify(dir); },
    log: (message, error) => {
      logged(instance, message, error);
      if (error === undefined) deps.log?.(message);
      else deps.log?.(message, error);
    },
  } satisfies Partial<AutoMergeDeps>;
}

export function recordedDelivery(instance: number, delivery: DeliverySnapshot | undefined): DeliverySnapshot | undefined {
  const ask = delivery?.beforeMerge;
  if (!delivery || !ask) return delivery;
  return { ...delivery, beforeMerge: (sha) => { asked(instance, ["before_merge", sha]); return ask(sha); } };
}

/** The checkouts, for a call that only reads one. */
export const CHECKOUTS: Ports = {
  "checkouts.registration_lost": port(([path]: [string]) => worktreeRegistrationLost(path)),
  "checkouts.has_no_git": port(([path]: [string]) => worktreeHasNoGit(path)),
  "checkouts.is_own_git_root": port(([path]: [string]) => isOwnGitRoot(path)),
  "checkouts.real_dirt_paths": port(([porcelain]: [string]) => realDirtPaths(porcelain)),
};

/** Pure questions about branch names. */
export const BRANCH_NAMES: Ports = {
  "commits.is_plain_branch": port(([name]: [string]) => isPlainBranchName(name)),
  "commits.carried_branch": port(([deliveryBranch, priorBranch]: [string | null, string | null]) => carriedBranch({ deliveryBranch, priorBranch })),
};

export const gitPort = (instance: number, runGit: RunGit): Ports => ({
  "git.git_with": port(([cwd, args, opts]: [string, string[], GitRunEnv | null]) => recordedGit(instance, runGit)(cwd, args, opts ?? undefined)),
});

/** `manifestOutOfOrder` is private: its only caller opens a worktree exactly when it says yes. */
async function manifestOutOfOrder(manifest: string): Promise<boolean> {
  let opened = false;
  const never = () => Promise.reject(new Error("the worktree was not entered"));
  await repairManifestOrder({
    show: async () => ({ code: 0, stdout: manifest }),
    withWorktree: async () => { opened = true; },
    regenerate: never, commit: never, restore: never, log: () => {},
  });
  return opened;
}

export function mergePorts(instance: number, deps: AutoMergeDeps, steps: ReturnType<typeof recordedSteps>): Ports {
  const runGit = deps.runGit ?? defaultRunGit;
  const gh = deps.githubPort ?? githubPort;
  type Merged = Got<QueuedPullRequest[]>;
  return {
    ...CHECKOUTS, ...BRANCH_NAMES, ...gitPort(instance, runGit),
    "log": port(([message, error]: [string, string | null]) => steps.log(message, error === null ? undefined : rebuilt(error))),

    "card.resolve_task_merge": port(([task]: [string]) => deps.resolveTaskMerge(task)),
    "card.default_branch_of": port(([repo]: [string]) => deps.defaultBranchOf?.(repo) ?? "main"),
    "card.declared_delivery": port(([task]: [string]) => deps.declaredDelivery?.(task)),
    "card.own_branches": port(([task]: [string]) => deps.ownBranches?.(task) ?? []),
    "card.approved_at": port(([task]: [string]) => deps.approvedAt?.(task)),
    "card.forced_at": port(([task]: [string]) => deps.forcedAt?.(task)),

    "checkouts.landing_base": port(([repo, main]: [string, string]) => resolveLandingBaseFresh(runGit, repo, main)),
    "checkouts.scratch_dir": port(([kind]: [ScratchKind]) => scratchDir(kind)),
    "checkouts.scratch_id": port(([parts]: [string[]]) => scratchId(...parts)),
    "checkouts.discard": port(([repo, path]: [string, string]) => discardWorktree(runGit, repo, path)),

    "commits.commit_is_in": port(([repo, sha, ref]: [string, string, string]) => commitIsIn(repo, sha, ref, { runGit })),
    "commits.commit_status": port(([repo, sha, main]: [string, string, string]) => commitStatusFromRepo(repo, sha, main, runGit)),
    "commits.content_is_on_main": port(([repo, ref, main]: [string, string, string]) => branchContentIsOnMain(repo, ref, main, runGit)),
    "commits.work_on_main": port(async ([repo, sha, main]: [string, string, string]) => workOnMain(repo, sha, main, runGit)),
    "commits.content_was_on_main": port(([repo, ref, main]: [string, string, string]) => branchContentWasOnMain(repo, ref, main, runGit)),
    "commits.other_local_branches": port(([repo, branch, mainRef, ownRefs, ownRefPrefixes]: [string, string, string, string[], string[]]) =>
      otherLocalBranches(repo, branch, { mainRef, runGit, ownRefs, ownRefPrefixes })),
    "commits.count_own_commits": port(([repo, branch, mainRef, others]: [string, string, string, string[]]) =>
      countOwnCommits(repo, branch, { mainRef, runGit, others })),
    "commits.landed_merge_exists": port(async ([repo, task, mainRef]: [string, string, string]) =>
      (await landedMergeRange(repo, task, { runGit, mainRef })) !== null),
    "commits.migration_collision": port(([repo, branch, main]: [string, string, string]) => migrationNumberCollision(runGit, repo, branch, main)),
    "commits.spec_id_collision": port(([cwd, ref, main]: [string, string, string]) => specIdCollision(runGit, cwd, ref, main)),
    "commits.manifest_out_of_order": port(([manifest]: [string]) => manifestOutOfOrder(manifest)),

    "spec_ids.plan_duplicate_ids": port(([merged, main]: [string, string | null]) => planDuplicateIds(merged, main)),
    "spec_ids.apply_renumber": port(([text, occurrence, id]: [string, RequirementOccurrence, string]) => applyRenumber(text, occurrence, id)),
    "spec_ids.rewrite_references": port(([text, old, id, owned, collapsed]: [string, string, string, number[], number[]]) => {
      const got = rewriteIdReferences(text, old, id, new Set(owned), new Set(collapsed));
      return got.ambiguous ? null : got.text;
    }),

    "scripts.build_client": port(([cwd]: [string]) => steps.runBuild(cwd)),
    "scripts.regenerate_baseline": port(([cwd, file]: [string, string]) => steps.regenerateBaseline(cwd, file)),
    "scripts.regenerate_manifest": port(([cwd]: [string]) => steps.regenerateManifest(cwd)),
    "scripts.static_gates": port(([cwd]: [string]) => steps.staticGates(cwd)),
    "scripts.verify_bundle": port(([dir]: [string]) => steps.verifyBundle(dir)),

    "messages.neutralize_refused": port(([cwd, neutral]: [string, string]) => neutralizeRefusedMergeMessage(cwd, neutral)),
    "messages.refused": port(([cwd, parent, message]: [string, string, string]) => mergeMessageRefused(cwd, parent, message)),

    "pulls.requeue_state": port(async ([cwd, pr]: [string, number]) => {
      const github = gh();
      if (!github.requeueState || !github.enqueuePullRequest) return null;
      const repo = await github.repo(cwd);
      return github.requeueState(cwd, repo.ok ? repo.value : "", pr);
    }),
    "pulls.enqueue": port(([cwd, id, head]: [string, string, string]) => gh().enqueuePullRequest!(cwd, id, head)),
    "pulls.merge_queue_hold": port(([repo, branch, tip, rearm]: [string, string, string | null, { approvedAt: string | null; forcedAt: string | null }], callback) =>
      mergeQueueHold(deps.cardPullRequest ?? readCardPullRequest, repo, branch, tip, deps.ejection, {
        ...rearm, enqueue: (pr, head) => callback("enqueue", pr, head) as ReturnType<Rearm["enqueue"]>,
      })),
    // The choice of `mergedPullRequestCarriesOn`: the injected list, the injected single answer, GitHub.
    "pulls.merged_of": port(async ([cwd, branch]: [string, string]): Promise<Merged> => {
      if (deps.mergedPullRequestsFor) return deps.mergedPullRequestsFor(cwd, branch);
      if (deps.pullRequestFor) {
        const one = await deps.pullRequestFor(cwd, branch);
        return one.ok ? { ok: true, value: one.value ? [one.value] : [] } : one;
      }
      const slug = await gh().repo(cwd);
      return slug.ok ? fetchMergedPullRequests(cwd, slug.value, branch) : slug;
    }),

    "steps.undo_merge": port(([merge]: [Parameters<typeof undoLandMerge>[1]]) => undoLandMerge(runGit, merge)),
    "steps.attribution": port(([repo, branch, base, exclude]: [string, string, string, string[]]) => findOrResignViolations(repo, branch, base, exclude, runGit)),
    "steps.last_look": port(([look]: [{ cwd: string; branch: string; pinned: string; beforeMerge: boolean }], callback) => lastLook({
      runGit, cwd: look.cwd, branch: look.branch, pinned: look.pinned,
      ...(look.beforeMerge ? { beforeMerge: (sha: string) => callback("before_merge", sha) as Promise<string | null> } : {}),
    })),
    "steps.content_proof": port(([repo, sha, main, task]: [string, string, string, string]) => contentProof(runGit, repo, sha, main, task)),
    "steps.merged_pull_request_carries": port(([got, sha]: [Merged, string], callback) =>
      mergedPullRequestCarries(got, sha, (delivered, head) => callback("is_ancestor", delivered, head) as Promise<boolean>)),
    "steps.land_via_pull_request": port(([input]: [Parameters<typeof landViaPullRequest>[0]]) => steps.landViaPullRequest(input, gh())),
    "steps.requeue_note": port(([pr, requeued]: [number, Parameters<typeof requeueNote>[1]]) => requeueNote(pr, requeued)),
    "steps.photograph_work": port(([cwd, task]: [string, string]) => photographWork(runGit, cwd, task)),
    "steps.precheck_live_checkout": port(([cwd, theirs]: [string, string]) => precheckLiveCheckout(runGit, cwd, theirs)),
    "steps.advance_live_checkout": port(([cwd, target]: [string, string]) => advanceLiveCheckout(runGit, cwd, target)),
  };
}

/** How a card's thread is read. */
export const RULES: Ports = {
  "rules.ask_needs_person": port(([text, askClass]: [string, string | null]) => askNeedsPerson(text, askClass)),
  "rules.agent_asks": port(([thread]: [AutoLandComment[]]) => Boolean(agentAskInThread(thread))),
  "rules.held_by_bounce_cap": port(([description]: [string | null]) => isHeldByBounceCap(description)),
  "rules.waits_on_owner": port(() => false), // the TypeScript verdict reads it off the card, and these cards name no owner
  "rules.closes_alone": port(([labels, checksState]: [string[], Parameters<typeof whoCloses>[1]]) => whoCloses(labels, checksState) === "conductor"),
  "rules.is_ci_evidence": port(([cmd]: [string]) => isCiEvidenceCheck({ cmd })),
  "rules.is_thread_speech": port(([comment]: [AutoLandComment]) => isThreadSpeech(comment)),
  "rules.is_person_speech": port(([comment]: [AutoLandComment]) => isPersonSpeech(comment)),
  "rules.author_kind": port(([author]: [string | null]) => commentAuthorLabel(author).kind),
};

/** The doors of the lander, each ask written down. `recheck` wraps the closure the land is handed. */
export function recordedDoors(instance: number, deps: LanderDeps, recheck: (inner: Recheck) => Recheck): LanderDeps {
  const { files, referenced, liveTurns, noteStaleChecks } = deps;
  return {
    ...deps,
    land: (project, task, inner) => { asked(instance, ["land", project, task]); return deps.land(project, task, recheck(inner)); },
    note: (task, text) => { asked(instance, ["note", task, text]); deps.note(task, text); },
    log: (line) => { logged(instance, line, undefined); deps.log?.(line); },
    ...(noteStaleChecks && { noteStaleChecks: (...args) => { asked(instance, ["note_stale_checks", ...args]); noteStaleChecks(...args); } }),
    ...(files && { files: (...args) => { asked(instance, ["files", ...args], true); return files(...args); } }),
    ...(referenced && { referenced: (...args) => { asked(instance, ["referenced", ...args], true); return referenced(...args); } }),
    ...(liveTurns && { liveTurns: (opts) => { asked(instance, ["live_turns", opts], true); return liveTurns(opts); } }),
  };
}

/** `recheckOf`: the closure Rust keeps under that number. */
export function landerPorts(doors: LanderDeps, recheckOf: (id: number) => Recheck): Ports {
  const stall = createLandStall({ maxRounds: doors.maxStaleBase ?? 3 });
  return {
    ...RULES,
    "deps.read": port(([task, project]: [string, string]) => doors.read(task, project)),
    "deps.board": port(([project]: [string]) => doors.board(project)),
    // Not awaited, as in Bun: the land goes on by itself.
    "deps.land": port(([project, task, recheck]: [string, string, number]) => { doors.land(project, task, recheckOf(recheck)); }),
    "deps.note": port(([task, text]: [string, string]) => doors.note(task, text)),
    "deps.note_stale_checks": port(([task, checks, delivery]: [string, string | null, string]) => doors.noteStaleChecks?.(task, checks, delivery)),
    // `undefined` (this installation cannot ask) does not travel as JSON.
    "deps.head": port(async ([task]: [string]) => { const head = await doors.head?.(task); return head === undefined ? "unknown" : head; }),
    "deps.head_moved": port(([task]: [string]) => doors.headMoved?.(task)),
    "deps.left_to_person": port(([task, commit]: [string, string]) => doors.leftToPerson?.(task, commit)),
    "deps.files": port(([task, commit]: [string, string]) => doors.files?.(task, commit)),
    "deps.referenced": port(([task, commit, files]: [string, string, string[]]) => doors.referenced?.(task, commit, files)),
    "deps.live_turns": port(([insideLand]: [boolean]) => doors.liveTurns?.(insideLand ? { insideLand } : undefined)),
    "deps.card_turn_live": port(([task]: [string]) => doors.cardTurnLive?.(task) ?? false),
    "deps.sight_delegated": port(([task, project]: [string, string]) => doors.sightDelegated?.(task, project) ?? false),
    "deps.person_paths": port(([project]: [string]) => doors.personPaths?.(project) ?? []),
    "deps.waits_for_turns": port(([task]: [string]) => doors.waitsForTurns?.(task) ?? true),
    "deps.log": port(([line]: [string]) => doors.log?.(line)),
    "stall.round": port(([task, stalled, now]: [string, boolean, number]) => stall.round(task, stalled, now)),
    "stall.keep_only": port(([ids]: [string[]]) => stall.keepOnly(new Set(ids))),
  };
}

/** What the scripts of a repository need around them. */
export const TOOLS: Ports = {
  "tools.missing_package_manager": port(([dir]: [string]) => missingPackageManager(dir)),
  "tools.run_script_argv": port(([dir, args]: [string, string[]]) => runScriptArgv(dir, args)),
  "tools.install_dependencies": port(([dir]: [string]) => installWorktreeDeps(dir)),
  "tools.bundle_breakage": port(([dir]: [string]) => bundleBreakageReason(dir)),
  // Only what the machine lacks: the rest of that environment is the driver's own.
  "identity.env_for": port(async ([cwd]: [string]) =>
    Object.entries((await gitEnvFor(cwd)) ?? {}).filter(([key, value]) => value !== undefined && process.env[key] !== value)),
};
