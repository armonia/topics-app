/**
 * `turn_end` hook command (jcode, or any harness with the same JSON-on-stdin protocol): refuses a final
 * report that says "you can close it" while naming something still open. Exit 2 + reason on stderr.
 * Wire it in `~/.jcode/config.toml` under `[hooks]` for `turn_end`. Anything that goes wrong lets the turn pass.
 */
import { readFileSync } from "node:fs";
import { closeClaimConflicts } from "../server/lib/close-claim";

function finalText(payload: Record<string, any>): string {
  for (const key of ["last_assistant_message", "final_text", "text", "message", "response"]) {
    if (typeof payload[key] === "string" && payload[key]) return payload[key];
  }
  return "";
}

function main(): number {
  try {
    const payload = JSON.parse(readFileSync(0, "utf8")) as Record<string, any>;
    if (payload.stop_hook_active) return 0;
    const items = closeClaimConflicts(finalText(payload));
    if (!items.length) return 0;
    process.stderr.write(
      `The report says "you can close it" but names open things (${items.join(", ")}). ` +
        `Do now what you can; for what remains close with "do not close it: <what it waits for>", or rewrite without the ambiguity.\n`,
    );
    return 2;
  } catch {
    return 0;
  }
}

process.exit(main());
