/**
 * `shell-guard.ts` as a `PreToolUse` hook. A CLI started with no permission
 * prompts asks nobody, but it still runs its hooks: this is where the protected
 * folders hold for it. The script is the rule's own text, written under the
 * Topics home so the compiled server has it too.
 */
import { join } from "node:path";
import { topicsHome } from "../services/daemon-state";
import { writeFileAtomic } from "./atomic-write";
import { mkdirSync, readFileSync } from "node:fs";
import type { HooksBlock } from "./topics-hooks";
// @ts-expect-error: a text import of a module, the type system sees the module.
import GUARD_SOURCE from "./shell-guard.ts" with { type: "text" };

/** The tools of a CLI that name a command or a path. */
export const GUARD_MATCHER = "Bash|PowerShell|Monitor|mcp__topics__run_command|Read|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob";

/** Writes the script when it differs, and returns where it is. */
function writeGuardScript(home: string): string {
  const path = join(home, "claude-hooks", "shell-guard.ts");
  const source = GUARD_SOURCE as unknown as string;
  let same = false;
  try { same = readFileSync(path, "utf8") === source; } catch { /* not there yet */ }
  if (!same) {
    try {
      mkdirSync(join(home, "claude-hooks"), { recursive: true });
      writeFileAtomic(path, source, { mode: 0o755 });
    } catch (err) {
      console.error("[shell-guard] cannot write the hook script:", err);
    }
  }
  return path;
}

const slashed = (path: string): string => `"${path.replace(/\\/g, "/")}"`;

/** The hook as a `sh` line: what Claude Code runs on every platform, and Codex outside Windows. */
export function shellGuardCommand(home: string = topicsHome()): string {
  // The runtime this server runs on: a compiled server is its own binary, which `BUN_BE_BUN` turns back into bun.
  return `BUN_BE_BUN=1 ${slashed(process.execPath)} ${slashed(writeGuardScript(home))}`;
}

export function shellGuardHooks(home?: string): HooksBlock {
  return { PreToolUse: [{ matcher: GUARD_MATCHER, hooks: [{ type: "command", command: shellGuardCommand(home), timeout: 20 }] }] };
}

/**
 * The same hook for Codex, as `codex exec` flags: its shell is its own, and
 * with full access it asks nobody. A hook passed on the command line has no
 * stored trust, hence the bypass flag; the user's own hooks stay. On Windows
 * Codex runs a hook through PowerShell, which turns exit 2 into 1 unless told.
 */
export function codexGuardArgs(home: string = topicsHome()): string[] {
  const command = shellGuardCommand(home);
  const windows = `$env:BUN_BE_BUN=1; & ${slashed(process.execPath)} ${slashed(join(home, "claude-hooks", "shell-guard.ts"))}; exit $LASTEXITCODE`;
  return [
    "--dangerously-bypass-hook-trust",
    "-c", `hooks.PreToolUse=[{matcher="^Bash$",hooks=[{type="command",command=${JSON.stringify(command)},command_windows=${JSON.stringify(windows)},timeout=20}]}]`,
  ];
}

const takesHooks = new Map<string, boolean>();

/** Does this Codex run hooks passed on its command line? Asked once per binary: an older one rejects the flag. */
export function codexTakesGuard(bin: string): boolean {
  let known = takesHooks.get(bin);
  if (known === undefined) {
    try {
      const help = Bun.spawnSync([bin, "exec", "--help"], { stdin: "ignore", stderr: "ignore", timeout: 5_000 });
      known = help.stdout.toString().includes("--dangerously-bypass-hook-trust");
    } catch {
      known = false;
    }
    if (!known) console.warn(`[shell-guard] ${bin} takes no command line hooks: update Codex to keep its shell out of the protected folders`);
    takesHooks.set(bin, known);
  }
  return known;
}
