/**
 * Filter that keeps only the text a shell EXECUTES (see `server/lib/shell-exec-text.ts`).
 * Run as `echo "cmd" | bun scripts/offload-strip.ts`.
 */
import { shellExecText } from "../server/lib/shell-exec-text";

export const stripExecuted = (s: string, depth = 0): string => shellExecText(s, depth);

if (import.meta.main) {
  process.stdout.write(stripExecuted(await Bun.stdin.text()));
}
