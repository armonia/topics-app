/**
 * Is the checkout this server runs from still on `main`?
 *
 * The branch guard for dispatched sessions only covers sessions the dispatcher
 * launched. Anything else (a review tool, a script, a person) that checks out a
 * card branch inside the live checkout makes the next restart boot unreviewed
 * code. This probe makes that visible to everyone: on `/__daemon/healthz` and in
 * the boot log. A linked worktree (a dev server) has its own HEAD and is not
 * the live checkout, so it is never flagged.
 */
export interface LiveCheckoutState {
  /** false only when a main working tree sits on a branch other than `main`. */
  ok: boolean;
  /** Current branch, or "HEAD" when detached; null when unknown or not applicable. */
  branch: string | null;
  expected: "main";
}

/** Runs `git <args>` in `dir`; null when git fails. */
export type ProbeGit = (dir: string, args: string[]) => Promise<string | null>;

export const bunGit: ProbeGit = async (dir, args) => {
  try {
    const proc = Bun.spawn(["git", "-C", dir, ...args], { stdout: "pipe", stderr: "ignore", timeout: 5000 });
    const out = await new Response(proc.stdout).text();
    return (await proc.exited) === 0 ? out.trim() : null;
  } catch {
    return null;
  }
};

export async function probeLiveCheckout(dir: string, git: ProbeGit = bunGit): Promise<LiveCheckoutState> {
  const unknown: LiveCheckoutState = { ok: true, branch: null, expected: "main" };
  const dirs = await git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  if (!dirs) return unknown;
  const [gitDir, common] = dirs.split(/\r?\n/).map((l) => l.trim());
  if (!gitDir || gitDir !== common) return unknown;
  const branch = await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!branch) return unknown;
  return { ok: branch === "main", branch, expected: "main" };
}
