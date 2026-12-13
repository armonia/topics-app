import { githubPort } from "./ci-evidence";

export type MergeQueueMode = "on" | "off" | "unknown";

/**
 * LAND-16: asks GitHub whether the merge queue is on for the repo behind a card, through the repo's origin.
 * Any failure to find out is "unknown", which the CI phase treats like "off".
 */
export function githubMergeQueueMode(repoOf: (taskId: string) => Promise<string | null>): (taskId: string) => Promise<MergeQueueMode> {
  return async (taskId) => {
    const cwd = await repoOf(taskId).catch(() => null);
    if (!cwd) return "unknown";
    const gh = githubPort();
    const repo = await gh.repo(cwd).catch(() => null);
    if (!repo?.ok || !gh.mergeQueue) return "unknown";
    return gh.mergeQueue(cwd, repo.value).catch(() => "unknown" as const);
  };
}
