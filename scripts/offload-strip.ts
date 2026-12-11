/**
 * Keep only the text a shell EXECUTES (heredoc bodies, quoted strings and comments dropped;
 * `bash -c`, `eval`, shell-fed heredocs and substitutions kept), so offload guards do not
 * take `echo "run pytest later"` for a heavy suite. Run as a filter:
 * `echo "cmd" | bun scripts/offload-strip.ts`.
 *
 * The tokenizer itself lives in server/lib/shell-exec-text.ts: the server's offload guard and
 * this filter landed the same night as two copies of it (#2936, #2988), and check-bloat caught
 * the 24-line clone. One tokenizer, two doors.
 */
import { shellExecText } from "../server/lib/shell-exec-text";

export const stripExecuted = shellExecText;

if (import.meta.main) {
  process.stdout.write(stripExecuted(await Bun.stdin.text()));
}
