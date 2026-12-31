import { defaultRunGit, type GitRunner } from "./own-commits";

/**
 * The branch a repo integrates work on: `git config topics.mainBranch`, then
 * the branch `origin/HEAD` points at, then `main`. Lands, landing verdicts, the
 * published-main check and the base of new worktrees all ask this, so a repo
 * whose trunk is not called `main` is landed on its own trunk.
 */
export async function integrationBranch(repoPath: string, run: GitRunner = defaultRunGit): Promise<string> {
  const read = async (args: string[]): Promise<string> => {
    try {
      const r = await run(repoPath, args);
      return r.code === 0 ? r.stdout.trim() : "";
    } catch { return ""; }
  };
  const configured = await read(["config", "--get", "topics.mainBranch"]);
  if (configured) return configured;
  const remoteHead = await read(["symbolic-ref", "--short", "-q", "refs/remotes/origin/HEAD"]);
  if (remoteHead.startsWith("origin/") && remoteHead.length > "origin/".length) return remoteHead.slice("origin/".length);
  return "main";
}

