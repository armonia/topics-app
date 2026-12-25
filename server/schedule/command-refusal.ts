/**
 * The fixed refusals of a shell, on the command a scheduled job is about to start. A job has no chat and no
 * reviewer, so it gets the strict set, and a leased push (left to a reviewer elsewhere) is refused too.
 */
import { inlineScripts, plainLine } from "../lib/inline-scripts";
import { RUN_COMMAND_TOOL, fixedRefusal } from "../lib/permission-reviewer";


/** The argv as one line, the scripts it carries inline and what it reads on stdin. */
function shellLines(argv: readonly string[], stdin: string | null): string[] {
  const lines = [plainLine(argv), ...inlineScripts(argv)];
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
