/**
 * The card's branch on origin, and its pull request on the card: the one check a local
 * delivery and a node's both pass before review. Out of the boot file so the skip of a
 * node mirror (`publishedByOrigin`) and the origin's real push are under test.
 */
import type { PublishMode } from "../../shared/types";
import { closeCardMergedOnGithub, mergedPrIsCards, type MergedPrSettleSvc } from "./merged-pr-settle";
import { publishDeliveryBranch, publishedByOrigin } from "./publish-delivery-branch";
import type { Task } from "./task-shapes";
import type { TaskService } from "./tasks-service-types";

export interface PublishCardBranchDeps {
  resolveRef: (taskId: string) => Promise<{ repoPath: string; branch: string } | null>;
  card: (taskId: string) => (Pick<Task, "claudeTaskId" | "deliveryCommit" | "deliveryBranch"> & Partial<Pick<Task, "status" | "landingState" | "reopenedAt" | "projectId" | "subtaskCount" | "subtaskDoneCount">>) | null | undefined;
  publishModeOf: (repoPath: string) => PublishMode | undefined;
  addComment: (input: { taskId: string; author: "system"; kind: "service"; replaces: string; content: string }) => void;
  publish?: typeof publishDeliveryBranch;
  /** Closes a card whose branch a merged pull request already carries, and tells the clients. */
  landed?: { svc: MergedPrSettleSvc; changed: (taskId: string) => void };
}

/** The card as the board's own task service reads it: what the boot wiring hands to `card`. */
export function cardFromBoard(tasks: Pick<TaskService, "get">): PublishCardBranchDeps["card"] {
  return (taskId) => tasks.get(taskId)?.task;
}

/** `null` = nothing to refuse; otherwise the refusal for the card. */
export function createPublishCardBranch(deps: PublishCardBranchDeps) {
  const publish = deps.publish ?? publishDeliveryBranch;
  return async (taskId: string): Promise<string | null> => {
    const ref = await deps.resolveRef(taskId);
    const card = deps.card(taskId);
    if (!card || publishedByOrigin(card)) return null;
    if (!ref) {
      // A delivery recorded on the card whose branch cannot be found anywhere is not "nothing to publish".
      return card.deliveryCommit || card.deliveryBranch
        ? "the branch of this delivery cannot be found in any checkout: publish the work under the card's own branch name, THEN set status='review'"
        : null;
    }
    // The recorded commit belongs to the recorded branch. A card resumed on a new one (rebased,
    // new worktree) still carries the earlier round's snapshot, and this check runs before the
    // new one is taken: judged on that commit, every move to review was a 409 (card 81b6704c).
    const otherRound = !!card.deliveryBranch && card.deliveryBranch !== ref.branch;
    const outcome = await publish(
      ref.repoPath, ref.branch, deps.publishModeOf(ref.repoPath) ?? "github",
      undefined, undefined, undefined, otherRound ? null : card.deliveryCommit ?? null, taskId,
    );
    const merged = outcome.merged;
    // Sent back after that merge with no new commit: the card goes to review as any other, without a draft.
    // Open steps keep it open too: closing would refuse, and clear the chip of the agent still delivering.
    const openSteps = (card.subtaskCount ?? 0) > (card.subtaskDoneCount ?? 0);
    if (deps.landed && !openSteps && merged?.mergeCommit && mergedPrIsCards({ deliveryCommit: merged.headRefOid, reopenedAt: card.reopenedAt }, merged)) {
      const closed = closeCardMergedOnGithub(deps.landed.svc, {
        id: taskId, status: card.status ?? "in_progress", landingState: card.landingState ?? null, branch: ref.branch, repoPath: ref.repoPath,
      }, { ...merged, mergeCommit: merged.mergeCommit, state: "MERGED", inMergeQueue: false, intoDefault: true, ejected: null });
      deps.landed.changed(taskId);
      if (closed?.status === "done") {
        return `the work of \`${ref.branch}\` is already on main through ${merged.url}: the card is closed as done, there is nothing to deliver. do not set status='review' again`;
      }
    }
    if (outcome.prUrl) {
      try {
        deps.addComment({ taskId, author: "system", kind: "service", replaces: "Pull request:", content: `Pull request: ${outcome.prUrl}` });
      } catch { /* the link is a courtesy: the branch is published */ }
    }
    return outcome.refusal;
  };
}
