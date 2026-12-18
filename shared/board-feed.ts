/**
 * WHAT THE BOARD FEED DOES NOT CARRY.
 *
 * `GET /api/all-boards/tasks` is re-read by every open window, and every field
 * of a Task rides on every card of it. These are the fields that no code under
 * `client/src` reads off a task (2026-10-08: a word search over the client,
 * tests and the landing demo aside, finds each of them only in the `BoardTask`
 * declaration, if at all). They are dispatcher bookkeeping (`dispatchAttempts`,
 * `dispatchDeferredUntil`, `dispatchWeight`, the three `wait*`), audit identity
 * of a delegated run (the ids; the NAMES, which the card shows, stay), and
 * stamps nobody draws. On 150 cards they were 27 KB of 259 KB.
 *
 * Only the FEED drops them. `svc.get` and the server's own
 * readers keep the whole Task, and so does every `task:updated` frame on the
 * wire: the store of the feed passes frames and local patches through
 * `toFeedTask` too (`client/src/lib/boardTasksStore.ts`), so a row it absorbed
 * has the same keys as the row the next read brings back, and an unchanged
 * board stays an unchanged board.
 *
 * ADD A READER, TAKE THE FIELD OUT OF THIS LIST. `tests/unit/board-feed-fields.test.ts`
 * fails while a field listed here is read anywhere in `client/src`, or read by
 * the messaging service (`services/channels`), which finds the card a Discord
 * reply answers in this feed (`createdSource`, `card_reply.rs`).
 */
export const FEED_OMITTED_TASK_FIELDS = [
  "chatId",
  "checksCommit",
  "claudeTaskId",
  "delegatedStartCapabilityId",
  "deployCommandAtPropose",
  "dispatchAttempts",
  "dispatchDeferredUntil",
  "dispatchWeight",
  "doneActor",
  "landingCheckedAt",
  "modelEffort",
  "previewRejected",
  "runInitiatorDeviceId",
  "runInitiatorPersonId",
  "urlProbeCheckedAt",
  "waitReason",
  "waitSince",
  "waitStreak",
] as const;

/**
 * WHAT THE PROJECT LIST DOES NOT CARRY (`GET /api/boards/:id/tasks`,
 * `server/routes/board-list.ts`). A project board answered 5.2 MB for 2,102
 * rows (2026-12-15), and until then it carried the whole Task.
 *
 * Not the feed's list as it is: it has readers of its own outside the client.
 * Scripts read `dispatchAttempts` (`scripts/board-cases.ts`, the census of
 * resumed turns) and `waitReason` (a watchdog that says why a card waits in
 * `todo`) off this list, so the two stay. On top it drops fields no reader
 * takes off this list: delivery history (`pastDeliveryBranches`, `prior*`),
 * the landing intent and the overflow bookkeeping, which nothing reads off a
 * list at all, and `createdSource`, which only readers of the feed use.
 * `tests/unit/board-feed-fields.test.ts` holds both sides.
 */
export const PROJECT_LIST_OMITTED_TASK_FIELDS = [
  "chatId",
  "checksCommit",
  "claudeTaskId",
  "createdSource",
  "delegatedStartCapabilityId",
  "deployCommandAtPropose",
  "dispatchDeferredUntil",
  "dispatchWeight",
  "doneActor",
  "landIntent",
  "landIntentCommit",
  "landingCheckedAt",
  "modelEffort",
  "overflowSkipMachine",
  "overflowSkipMachines",
  "pastDeliveryBranches",
  "previewRejected",
  "priorBranch",
  "priorCommit",
  "runInitiatorDeviceId",
  "runInitiatorPersonId",
  "urlProbeCheckedAt",
  "waitSince",
  "waitStreak",
] as const;

export type FeedOmittedTaskField = (typeof FEED_OMITTED_TASK_FIELDS)[number];
export type ProjectListOmittedTaskField = (typeof PROJECT_LIST_OMITTED_TASK_FIELDS)[number];

function without(task: object, omitted: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(task)) {
    if (!omitted.has(key)) out[key] = (task as Record<string, unknown>)[key];
  }
  return out;
}

const FEED_OMITTED = new Set<string>(FEED_OMITTED_TASK_FIELDS);
const PROJECT_LIST_OMITTED = new Set<string>(PROJECT_LIST_OMITTED_TASK_FIELDS);

/** The task as the board feed carries it: the same object minus the feed's list. */
export function toFeedTask<T extends object>(task: T): Omit<T, FeedOmittedTaskField> {
  return without(task, FEED_OMITTED) as Omit<T, FeedOmittedTaskField>;
}

/** The task as the project list carries it: the same object minus the project list's fields. */
export function toProjectListTask<T extends object>(task: T): Omit<T, ProjectListOmittedTaskField> {
  return without(task, PROJECT_LIST_OMITTED) as Omit<T, ProjectListOmittedTaskField>;
}
