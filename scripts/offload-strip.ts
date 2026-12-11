/**
 * CLI filter over `shellExecText` (server/lib/shell-exec-text.ts): prints only the text a
 * shell EXECUTES, so offload guards outside the server reuse the same analyzer.
 * `echo "cmd" | bun scripts/offload-strip.ts`.
 */
import { shellExecText } from "../server/lib/shell-exec-text";

if (import.meta.main) {
  process.stdout.write(shellExecText(await Bun.stdin.text()));
}
