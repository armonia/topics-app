/**
 * The fixed refusals of a shell, on the command a scheduled job is about to start. A job has no chat and no
 * reviewer, so it gets the strict set, and a leased push (left to a reviewer elsewhere) is refused too.
 */
import { basename } from "node:path";
import { RUN_COMMAND_TOOL, fixedRefusal } from "../lib/permission-reviewer";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
/** `-c`, also bundled with other letters (`-lc`). */
const SCRIPT_FLAG = /^-[a-z]*c[a-z]*$/;

const word = (arg: string): string => (/^[A-Za-z0-9_@%+=:,./~-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`);

/**
 * Every line of an argv that a shell would run: the argv as one line, the script after a shell's `-c` (also
 * behind a wrapper) and what a shell reads on stdin.
 */
function shellLines(argv: readonly string[], stdin: string | null): string[] {
  const lines = [argv.map(word).join(" ")];
  const shellAt = argv.findIndex((arg) => SHELLS.has(basename(arg)));
  if (shellAt < 0) return lines;
  for (let i = shellAt + 1; i < argv.length - 1; i++) if (SCRIPT_FLAG.test(argv[i]!)) lines.push(argv[i + 1]!);
  if (stdin) lines.push(stdin);
  return lines;
}

/** Why the command may not start, or null. */
export function scheduledCommandRefusal(run: { argv: readonly string[]; stdin: string | null; cwd: string; productionRoot?: string }): string | null {
  for (const command of shellLines(run.argv, run.stdin)) {
    const refusal = fixedRefusal(
      { toolName: RUN_COMMAND_TOOL, input: { command }, cwd: run.cwd, scope: { productionRoot: run.productionRoot } },
      { free: false, reviewed: false },
    );
    if (refusal) return refusal;
  }
  return null;
}
