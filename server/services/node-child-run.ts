/**
 * A node's mirror card for a parent's spawn_agent child (openspec sottoagenti-nodo).
 *
 * `POST /api/nodes/runs` keys the mirror as `node-run:<originTaskId>`, and a child
 * always starts from its snapshot branch `topics-child-<originTaskId>`
 * (`subagent-remote-spawn.ts`). Both together mark it: a board card carried to a
 * node keeps its own delivery branch, never this one.
 *
 * A child weighs a few tens of MB and its parent is waiting on it, so the board's
 * heavy hold (one heavy turn takes the machine alone) does not apply to it. It
 * still takes a seat: the node's `slots` cap counts it like any other card.
 */
import type { Task } from "./task-shapes";

const NODE_RUN_KEY_PREFIX = "node-run:";
const CHILD_BRANCH_PREFIX = "topics-child-";

/**
 * Any card a node mirrors from an origin board (`node-run:<originTaskId>`): its
 * commits travel back to the origin, so its branch must start from what origin
 * published, never from this checkout's own local main.
 */
export function isNodeMirror(task: Pick<Task, "claudeTaskId">): boolean {
  return !!task.claudeTaskId?.startsWith(NODE_RUN_KEY_PREFIX);
}

export function isNodeChildRun(task: Pick<Task, "claudeTaskId" | "baseBranch" | "dispatchWeight">): boolean {
  // A child that turned out heavy (it runs the suite, it builds) is a heavy turn like any
  // other: letting it start beside the one in flight is exactly what the hold prevents.
  if (task.dispatchWeight === "heavy") return false;
  const key = task.claudeTaskId;
  if (!key || !key.startsWith(NODE_RUN_KEY_PREFIX)) return false;
  const originTaskId = key.slice(NODE_RUN_KEY_PREFIX.length);
  const snapshot = CHILD_BRANCH_PREFIX + originTaskId;
  // A follow-up's run starts from `<snapshot>-next-<ms>`: the child's own name may exist there.
  return originTaskId.length > 0 && (task.baseBranch === snapshot || !!task.baseBranch?.startsWith(`${snapshot}-next-`));
}
