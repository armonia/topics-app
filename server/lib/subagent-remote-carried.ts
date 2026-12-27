/**
 * Whether the copy of the checkout a node receives holds every file a mandate cites by its
 * absolute path (SUBAGENT-42). An inherit child gets the parent's snapshot (`HEAD` plus what
 * `git add -A` takes, see `subagent-bundle.ts`), an isolated one origin's default branch.
 * Anything git cannot vouch for counts as missing: the child then stays where the file is.
 */
import { existsSync, realpathSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { runGit } from "../services/turn-checkpoints";
import { checkoutMentions } from "./subagent-remote-decision";

/** Whether git puts `rel` (a file, or a folder with something in it) in the node's copy. */
async function inNodeCopy(cwd: string, rel: string, isolatedBase: string | null): Promise<boolean> {
  const tree = isolatedBase ? `refs/remotes/origin/${isolatedBase}` : "HEAD";
  const committed = await runGit(["--literal-pathspecs", "ls-tree", tree, "--", rel], cwd);
  if (isolatedBase) return committed.code === 0 && committed.stdout.trim() !== "";
  if (committed.code === 0 && committed.stdout.trim() !== "") return true;
  // Not committed yet: the snapshot takes it unless git ignores it. A nested repo lists as its
  // folder, never as the file inside it, which the snapshot does not carry.
  const listed = await runGit(["--literal-pathspecs", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", rel], cwd);
  if (listed.code !== 0 || !listed.stdout.split("\0").some((f) => f === rel || f.startsWith(`${rel}/`))) return false;
  // A force-added ignored file is in the parent's index but not in the snapshot's.
  // (`check-ignore` takes paths, and refuses the literal-pathspec switch.)
  return (await runGit(["check-ignore", "--no-index", "-q", "--", rel], cwd)).code === 1;
}

async function carried(cwd: string, path: string, isolatedBase: string | null): Promise<boolean> {
  const rel = posix.normalize(path || ".").replace(/\/+$/, "");
  if (rel === ".") return true;
  if (rel === ".." || rel.startsWith("../") || rel.split("/").includes(".git")) return false;
  if (isolatedBase) return inNodeCopy(cwd, rel, isolatedBase);
  if (!existsSync(join(cwd, rel))) return false;
  // A link is only as good as what it points at.
  const target = relative(realpathSync(cwd), realpathSync(join(cwd, rel))).replaceAll("\\", "/");
  if (target === ".." || target.startsWith("../")) return false;
  if (!(await inNodeCopy(cwd, rel, null))) return false;
  return target === rel || target === "" || inNodeCopy(cwd, target, null);
}

/** The first path of the checkout the mandate cites that the node would not have, as written; null = none. */
export async function uncarriedMention(input: { prompt: string; cwd: string; home: string; isolatedBase: string | null }): Promise<string | null> {
  const mentions = checkoutMentions(input.prompt, input.cwd, input.home);
  if (!mentions.length) return null;
  // The node's checkout is the repo's root: from a subfolder a relative path would point elsewhere.
  const prefix = await runGit(["rev-parse", "--show-prefix"], input.cwd);
  if (prefix.code !== 0 || prefix.stdout.trim()) return mentions[0]!.written;
  for (const { written, candidates } of mentions) {
    let found = false;
    for (const path of candidates) {
      if (await carried(input.cwd, path, input.isolatedBase)) { found = true; break; }
    }
    if (!found) return written;
  }
  return null;
}
