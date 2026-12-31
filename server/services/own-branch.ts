/**
 * The branch a worktree has checked out, when it carries commits of its own.
 *
 * Read before a card's slot is freed (`branchToKeep`): the worktree may be gone
 * by the time the card runs again, and without the branch recorded the next run
 * starts from main without the work already committed. Asynchronous: on a busy
 * machine three git reads take seconds, and the whole server would wait for them.
 */
import { runGit } from "../../scripts/lib/git/run-git";

async function git(cwd: string, args: string[]): Promise<string | null> {
  const r = await runGit(cwd, args, { timeoutMs: 5000, env: { GIT_TERMINAL_PROMPT: "0" } });
  return r.code === 0 ? r.stdout.trim() : null;
}

/** `null` = detached, on the main line itself, nothing ahead of it, or git could not tell. */
export async function branchAheadOfMain(root: string): Promise<string | null> {
  const branch = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch || branch === "HEAD" || branch === "main" || branch === "master") return null;
  const base = await git(root, ["rev-parse", "--verify", "--quiet", "origin/main^{commit}"]) ? "origin/main" : "main";
  const ahead = await git(root, ["rev-list", "--count", `${base}..${branch}`]);
  return ahead && Number(ahead) > 0 ? branch : null;
}
