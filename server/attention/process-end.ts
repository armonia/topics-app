/**
 * What the end of a process does to a subject's task map (design 5.5): pure,
 * applied by `processEnded` and by the start's recomposition (`store.ts`).
 */
import { isExternalWaitKind, type AttentionTaskMap } from "../../shared/attention";
import { countingTaskCount } from "./compose";

export type ProcessEndCause = "session-end" | "pty-exit" | "cli-exit" | "reaper" | "lifetime-cap" | "crash" | "swap-kill" | "restart";

/**
 * The tasks a process's end leaves in the map. A `run_command` of Topics is
 * not the CLI's: it runs on in Topics' process registry and its exit wakes the
 * chat again, so the CLI's end neither takes it nor counts it (design 5.5: the
 * reaper lights nothing). A restart keeps it only while the registry still
 * owes its wake (review 2 of notifications-redesign, B3).
 */
export function survivorsOfProcessEnd(background: AttentionTaskMap, end: { cause: ProcessEndCause; commandsOwed?: boolean; subagentsOwed?: boolean }): AttentionTaskMap {
  const survivors: AttentionTaskMap = {};
  if (end.cause !== "restart" || end.commandsOwed) for (const [id, t] of Object.entries(background)) if (t.kind === "command") survivors[id] = t;
  // The sub-agents of a chat are chats of their own (BGVIS-10): the chat's CLI dying does not end them.
  if (end.cause !== "restart" || end.subagentsOwed) if (background.subagent) survivors.subagent = background.subagent;
  // The external waits (BGVIS-11) live in the database, not in the CLI: no end of a process takes them.
  for (const [id, t] of Object.entries(background)) if (isExternalWaitKind(t.kind)) survivors[id] = t;
  return survivors;
}

/**
 * How many counting tasks died with the process. A restart does not count a
 * saved `wake`: the reattach reads the CLI's own queue again, and a wake the
 * server remembers is no task that died.
 */
export function lostWithProcess(background: AttentionTaskMap, survivors: AttentionTaskMap, end: { cause: ProcessEndCause }): number {
  const lost: AttentionTaskMap = {};
  // A saved sub-agent task that no child backs any more ended while the server was down: nothing died with a process.
  for (const [id, t] of Object.entries(background)) if (!(id in survivors) && !(end.cause === "restart" && (t.kind === "wake" || id === "subagent"))) lost[id] = t;
  return countingTaskCount(lost);
}
