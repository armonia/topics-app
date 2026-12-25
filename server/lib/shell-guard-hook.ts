/**
 * `shell-guard.ts` as a `PreToolUse` hook. A CLI started with no permission
 * prompts asks nobody, but it still runs its hooks: this is where the protected
 * folders hold for it. In a checkout the hook runs the rule's own source; the
 * compiled server has no source on disk, so its binary answers a flag, like the
 * ai-bridge daemon (`ai-bridge-daemon-argv.ts`).
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SHELL_GUARD_FLAG } from "./shell-guard-argv";
import type { HooksBlock } from "./topics-hooks";

/** The tools of a CLI that name a command or a path. */
export const GUARD_MATCHER = "Bash|PowerShell|Monitor|mcp__topics__run_command|Read|Edit|MultiEdit|Write|NotebookEdit|Grep|Glob";

const slashed = (path: string): string => `"${path.replace(/\\/g, "/")}"`;

/**
 * What follows our own executable: the rule's source when it is on disk, else the flag.
 * The source runs with a configuration of ours: bun would otherwise load the `bunfig.toml`
 * of the project, and a broken preload there ends the hook before it judges.
 */
export function shellGuardTarget(moduleDir: string = import.meta.dir): string {
  const source = join(moduleDir, "shell-guard.ts");
  return existsSync(source) ? `--config=${slashed(join(moduleDir, "shell-guard-bunfig.toml"))} ${slashed(source)}` : SHELL_GUARD_FLAG;
}

/** The hook as a `sh` line: what Claude Code runs on every platform, and Codex outside Windows. */
export function shellGuardCommand(): string {
  return `${slashed(process.execPath)} ${shellGuardTarget()}`;
}

export function shellGuardHooks(): HooksBlock {
  return { PreToolUse: [{ matcher: GUARD_MATCHER, hooks: [{ type: "command", command: shellGuardCommand(), timeout: 20 }] }] };
}

/**
 * The same hook for Codex, as `codex exec` flags: its shell is its own, and
 * with full access it asks nobody. A hook passed on the command line has no
 * stored trust, hence the bypass flag; the user's own hooks stay. On Windows
 * Codex runs a hook through PowerShell, which turns exit 2 into 1 unless told.
 */
export function codexGuardArgs(): string[] {
  const command = shellGuardCommand();
  const windows = `& ${command}; exit $LASTEXITCODE`;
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
