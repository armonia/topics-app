/**
 * Every branch that belongs to a card, by registration and never by ancestry.
 *
 * The land guard counts a commit reachable from a branch that is not the card's as
 * "another session's work". A branch that is the card's but is not named here makes the
 * guard refuse a green card (20/11: three cards bounced for a branch of their own).
 * Ancestry is deliberately not a rule: a branch of another session the card started
 * from is an ancestor too, and the guard has to stop exactly that.
 */

export interface CardOwnBranchSources {
  /** Branches of the card's recorded attempts. */
  attemptBranches: Array<string | null | undefined>;
  /** Delivery pointers the card carries: current, previous, past. */
  deliveryBranches: Array<string | null | undefined>;
  /** Session keys the card's agent ran under (its assigned chat, the chat it last had). */
  agentSessionKeys: Array<string | null | undefined>;
  /** Branches of the sub-agents spawned by a session key (`topics-child-<id>`, worktree branches). */
  childBranchesOf: (sessionKey: string) => Array<string | null | undefined>;
}

export function collectCardOwnBranches(src: CardOwnBranchSources): string[] {
  const keys = [...new Set(src.agentSessionKeys.filter((k): k is string => typeof k === "string" && k.length > 0))];
  const children = keys.flatMap((k) => src.childBranchesOf(k));
  const named = [...src.attemptBranches, ...src.deliveryBranches, ...children];
  return [...new Set(named.filter((b): b is string => typeof b === "string" && b.length > 0))];
}

/** What the production wiring reads to name a card's branches: the task row, its attempts, its worktree, its agent chats. */
export interface CardOwnBranchWiring {
  getTask: (taskId: string) => {
    deliveryBranch?: string | null;
    priorBranch?: string | null;
    pastDeliveryBranches?: string[] | null;
    assignedTopicId?: string | null;
    chatId?: string | null;
  } | null | undefined;
  attemptBranches: (taskId: string) => Array<string | null | undefined>;
  worktreeBranch: (taskId: string) => string | null | undefined;
  sessionKeyOfTopic: (topicId: string) => string | null | undefined;
  childBranchesOf: (sessionKey: string) => Array<string | null | undefined>;
}

/**
 * The card's own branches as the land asks for them (`ownBranches`): attempt branches, delivery
 * pointers (current, prior, past: a round registers its branch there as soon as a node reports it,
 * delivered or not) and the worktree branch. One function so the boot and its test share it.
 */
export function cardOwnBranchesOf(wiring: CardOwnBranchWiring, taskId: string): string[] {
  const task = wiring.getTask(taskId);
  return collectCardOwnBranches({
    attemptBranches: wiring.attemptBranches(taskId),
    deliveryBranches: [task?.deliveryBranch, task?.priorBranch, ...(task?.pastDeliveryBranches ?? []), wiring.worktreeBranch(taskId)],
    // The chat the dispatcher holds is cleared on release, `chatId` keeps the last one.
    agentSessionKeys: [task?.assignedTopicId, task?.chatId].map((id) => (id ? wiring.sessionKeyOfTopic(id) : null)),
    childBranchesOf: wiring.childBranchesOf,
  });
}
