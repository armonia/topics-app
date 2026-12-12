/**
 * jcode `turn_end` hook command. In jcode `turn_end` is an observer: the exit code changes nothing and
 * the payload comes in the environment, not on stdin (`JCODE_HOOK_LAST_ASSISTANT_TEXT` is the final text,
 * `JCODE_HOOK_PAYLOAD` the JSON event). So this does not block: when the final report says "you can close it"
 * while naming something still open, it prints a warning to stdout/stderr (shown at the end of the turn)
 * and appends a line to the file named by `CLOSE_CLAIM_LOG` (default: none), so the contradiction is seen.
 * Wire it in `~/.jcode/config.toml`: `[hooks]` entry for `turn_end` running `bun scripts/close-claim-guard-hook.ts`.
 * Anything that goes wrong exits 0 silently.
 */
import { appendFileSync } from "node:fs";
import { closeClaimConflicts } from "../server/lib/close-claim";

/** Final assistant text from the real jcode environment; the JSON payload is the fallback. */
export function finalTextFromEnv(env: Record<string, string | undefined>): string {
  if (env.JCODE_HOOK_LAST_ASSISTANT_TEXT) return env.JCODE_HOOK_LAST_ASSISTANT_TEXT;
  if (!env.JCODE_HOOK_PAYLOAD) return "";
  try {
    const payload = JSON.parse(env.JCODE_HOOK_PAYLOAD) as Record<string, unknown>;
    for (const key of ["last_assistant_text", "last_assistant_message", "final_text", "text"]) {
      if (typeof payload[key] === "string" && payload[key]) return payload[key] as string;
    }
  } catch {
    // Not JSON: nothing to check.
  }
  return "";
}

function main(): void {
  try {
    const items = closeClaimConflicts(finalTextFromEnv(process.env));
    if (!items.length) return;
    const warning =
      `WARNING: the report says "you can close it" but names open things (${items.join(", ")}). ` +
      `Correct it now: do what you can, then say "do not close it: <what it waits for>".`;
    process.stdout.write(`${warning}\n`);
    process.stderr.write(`${warning}\n`);
    const log = process.env.CLOSE_CLAIM_LOG;
    if (log) appendFileSync(log, `${new Date().toISOString()} ${items.join(", ")}\n`);
  } catch {
    // An observer never breaks the turn.
  }
}

if (import.meta.main) main();
