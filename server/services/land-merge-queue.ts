import { githubPort } from "./ci-evidence";
import { freshMergeQueueOn } from "./merge-queue";

export type MergeQueueMode = "on" | "off" | "unknown";

/**
 * LAND-16: asks GitHub whether the merge queue is on for the repo behind a card, through the repo's origin.
 * Any failure to find out is "unknown", which the CI phase treats like "off".
 */
export function githubMergeQueueMode(repoOf: (taskId: string) => Promise<string | null>, ask?: (cwd: string, repo: string) => Promise<MergeQueueMode>): (taskId: string) => Promise<MergeQueueMode> {
  return async (taskId) => {
    const cwd = await repoOf(taskId).catch(() => null);
    if (!cwd) return "unknown";
    const gh = githubPort();
    const repo = await gh.repo(cwd).catch(() => null);
    const query = ask ?? gh.mergeQueue;
    if (!repo?.ok || !query) return "unknown";
    return query(cwd, repo.value).catch(() => "unknown" as const);
  };
}

/**
 * The queue mode the pre-review gate reads: a fresh answer only (`freshMergeQueueOn`),
 * never the land's stale fallback. No reader, any failure or an old answer is "unknown" (fail closed).
 */
export function readQueueMode(opts: { mergeQueueMode?: (taskId: string) => Promise<MergeQueueMode>; integrationRepo?: (taskId: string) => Promise<string | null> } | undefined, taskId: string): Promise<MergeQueueMode> {
  const read = opts?.mergeQueueMode ?? (opts?.integrationRepo ? githubMergeQueueMode(opts.integrationRepo, (cwd, repo) => freshMergeQueueOn(cwd, repo)) : undefined);
  return read ? read(taskId).catch(() => "unknown" as const) : Promise.resolve("unknown");
}
