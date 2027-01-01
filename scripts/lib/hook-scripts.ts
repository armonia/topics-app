/**
 * The hook scripts Topics writes under its home: where they sit and how they are
 * written. The text is EMBEDDED (`with { type: "text" }`), so a compiled binary
 * carries it; `scripts/claude-hooks/*.sh` stay the source.
 */
import { readFileSync, mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { topicsHome } from "./state/daemon-state";
import { writeFileAtomic } from "./state/atomic-write";
import POST_HOOK_SCRIPT from "../claude-hooks/post-hook.sh" with { type: "text" };
import WORKTREE_HOOK_TEXT from "../claude-hooks/worktree-hook.sh" with { type: "text" };

/** The worktree hook's text (`scripts/claude-hooks/worktree-hook.sh`, the source), embedded like the post hook. */
export const WORKTREE_HOOK_SCRIPT: string = WORKTREE_HOOK_TEXT;

export function hookScriptPath(home: string = topicsHome()): string {
  return join(home, "claude-hooks", "post-hook.sh");
}

/**
 * The Claude Code worktree hook (WorktreeCreate / WorktreeRemove), next to the
 * post hook. It is also the library of `scripts/topics-worktree` and of the
 * optional `post-checkout` git hook, which look for it here.
 */
export function worktreeHookPath(home: string = topicsHome()): string {
  return join(home, "claude-hooks", "worktree-hook.sh");
}

/**
 * Write `content` at `path`, mode 0755, only when what is there differs (text
 * or mode). Returns whether it wrote. Throws on a disk error: the caller decides
 * how loud to be.
 */
export function writeHookScript(path: string, content: string = POST_HOOK_SCRIPT): boolean {
  let same = false;
  try {
    same = readFileSync(path, "utf-8") === content && (statSync(path).mode & 0o777) === 0o755;
  } catch {
    // Missing or unreadable: write it.
  }
  if (same) return false;
  mkdirSync(dirname(path), { recursive: true });
  // Temp + rename, mode set on the temp: the live sessions run this file on
  // every hook, and a plain write truncates it first. A hook starting in that
  // window would run an empty or half-written script.
  writeFileAtomic(path, content, { mode: 0o755 });
  return true;
}
