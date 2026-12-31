/**
 * Where the hook script lives on disk, and how it gets there.
 *
 * Next to the token, under Topics' OWN home: `${TOPICS_HOME}/claude-hooks/`.
 * It used to be a copy in `~/.claude/topics-hooks/`, made by the installer —
 * meaning the hooks only worked for whoever had installed them globally, and
 * then fired in every Claude session of the machine. Now the server writes it at
 * boot and hands it to its own spawns through `--settings` (`topics-hooks.ts`).
 *
 * Writing the scripts is `scripts/lib/hook-scripts.ts`, shared with the
 * installer; here is what only the server knows.
 */
import { WORKTREE_HOOK_SCRIPT, hookScriptPath, worktreeHookPath, writeHookScript } from "../../scripts/lib/hook-scripts";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { topicsHome } from "../../scripts/lib/state/daemon-state";
import { resolveClaudeWorktreeHooks } from "../services/app-settings";
import { writeFileAtomic } from "../../scripts/lib/state/atomic-write";
import { liveCheckoutGuardSource } from "./live-checkout-branch-guard";
import { mergeHooks, topicsHooksSettings, topicsWorktreeHooksSettings, type HooksBlock } from "../../scripts/lib/topics-hooks";
import { TOPICS_SECRET_CLI_RULE } from "./topics-secret-path";

export { WORKTREE_HOOK_SCRIPT, hookScriptPath, worktreeHookPath, writeHookScript };

/**
 * The live checkout guard of a dispatched session, next to the other hooks
 * (`lib/live-checkout-branch-guard.ts`). Written at every dispatched spawn, not
 * at boot alone: a missing script refuses every call of the session. A
 * disk error throws, and the spawn fails rather than start unguarded.
 */
export function writeLiveCheckoutGuard(home: string = topicsHome(), liveRoot?: string): string {
  // runtime-dep-ok: the hook command runs it with the server's own `bun`, else
  // the one of the machine. Without either the hook refuses the call (exit 2).
  const path = join(home, "claude-hooks", "live-checkout-guard.mjs");
  const content = liveCheckoutGuardSource(liveRoot);
  let same = false;
  try {
    same = readFileSync(path, "utf-8") === content;
  } catch {
    // Missing or unreadable: write it.
  }
  if (!same) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileAtomic(path, content);
  }
  return path;
}




/**
 * Where the worktree hook reads which binary makes the checkouts (the turn
 * host's `--worktree-add`): a shell script cannot ask the server's own lookup.
 */
export function worktreeBinPath(home: string = topicsHome()): string {
  return join(home, "claude-hooks", "turn-host-path");
}

/**
 * The worktree hook a Claude session Topics launches gets: the script, or null
 * when `claude_worktree_hooks` is off. Read at every spawn, one answer for the
 * chat engine and the terminal pane.
 */
export function sessionWorktreeHookPath(home: string = topicsHome()): string | null {
  return resolveClaudeWorktreeHooks() === "off" ? null : worktreeHookPath(home);
}

/**
 * The one `--settings` object of a Claude terminal pane: Topics' hooks, plus the
 * worktree pair unless `claude_worktree_hooks` is off, plus the protected folder
 * its read tools skip. One object because the CLI
 * keeps only the last `--settings`.
 */
export function claudePaneSettings(home: string = topicsHome()): { hooks: HooksBlock; permissions: { deny: string[] } } {
  const worktree = sessionWorktreeHookPath(home);
  return {
    hooks: mergeHooks(topicsHooksSettings(hookScriptPath(home)).hooks, worktree ? topicsWorktreeHooksSettings(worktree).hooks : undefined),
    permissions: { deny: [TOPICS_SECRET_CLI_RULE] },
  };
}

/** The delegation nudge (`lib/delegation-policy.ts`), next to the hook script. */
export function delegationHookPath(home: string = topicsHome()): string {
  return join(home, "claude-hooks", "delegation-nudge.sh");
}

