/**
 * Universal refusal: nothing may move HEAD of the LIVE checkout off `main`.
 *
 * The bash guards (CLI sessions, native runtime) only see the callers we
 * launched. A card branch checked out in the checkout the server runs from
 * made a restart boot unreviewed code, and the callers were scripts, review
 * tools and other harnesses. Git itself is the one door every caller shares,
 * so the rule lives there: a `reference-transaction` hook that, in the
 * `prepared` state, aborts any update of HEAD whose target is not
 * `refs/heads/main`, but only when the repo is a main working tree
 * (git-dir == common-dir). Linked worktrees share the hooks dir and stay free.
 */
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export const LIVE_HOOK_NAME = "reference-transaction";
const LIVE_HOOK_DIR = "topics-hooks";

export const LIVE_HOOK_SCRIPT = `#!/bin/sh
# topics: live checkout stays on main (managed by the server, rewritten at boot)
[ "$1" = "prepared" ] || exit 0
git_dir="$(git rev-parse --path-format=absolute --git-dir 2>/dev/null)"
[ -n "$git_dir" ] && [ "$git_dir" = "$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" ] || exit 0
# Only a transaction that holds the main HEAD.lock is moving THIS checkout's HEAD;
# \`git worktree add\` writing a new worktree's HEAD locks a file of its own.
[ -e "$git_dir/HEAD.lock" ] || exit 0
while read -r old new ref; do
  [ "$ref" = "HEAD" ] || continue
  [ "$new" = "ref:refs/heads/main" ] && continue
  echo "topics: refused, this checkout is the live server and must stay on main (use a worktree)" >&2
  exit 1
done
exit 0
`;

/** Synchronous `git -C dir ...`; null when git fails. */
export const runGit: Git = (dir, args) => {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : null;
};

type Git = (dir: string, args: string[]) => string | null;

export type InstallResult = "installed" | "unchanged" | "skipped";

/**
 * Installs the hook when `dir` is a main working tree. A repo-local
 * `core.hooksPath` points at our own dir (so a user-wide hooks path does not
 * hide the hook); the hooks that path held before are linked in, so nothing else is lost.
 */
export function installLiveCheckoutHook(dir: string, git: Git): InstallResult {
  const dirs = git(dir, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  if (!dirs) return "skipped";
  const [gitDir, common] = dirs.split(/\r?\n/).map((l) => l.trim());
  if (!gitDir || gitDir !== common) return "skipped";
  const target = join(gitDir, LIVE_HOOK_DIR);
  const previous = git(dir, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"]);
  const file = join(target, LIVE_HOOK_NAME);
  const current = existsSync(file) ? readFileSync(file, "utf8") : null;
  const pointed = git(dir, ["config", "--local", "core.hooksPath"]) === target;
  if (current === LIVE_HOOK_SCRIPT && pointed) return "unchanged";
  mkdirSync(target, { recursive: true });
  if (!pointed && previous && previous !== target && existsSync(previous)) {
    for (const name of readdirSync(previous)) {
      if (name === LIVE_HOOK_NAME || name.endsWith(".sample")) continue;
      const link = join(target, name);
      if (!existsSync(link) && !isLink(link)) symlinkSync(join(previous, name), link);
    }
  }
  writeFileSync(file, LIVE_HOOK_SCRIPT);
  chmodSync(file, 0o755);
  git(dir, ["config", "--local", "core.hooksPath", target]);
  return "installed";
}

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
