/**
 * jcode hook for the close-claim guard. jcode has no blocking hook at turn end, so this runs on two events
 * and the warning travels through a small file:
 * - `turn_end` (observer, final text in `JCODE_HOOK_LAST_ASSISTANT_TEXT`, JSON in `JCODE_HOOK_PAYLOAD`):
 *   when the report says "you can close it" while naming something still open, it stores a pending
 *   warning for that session and notifies the person (`CLOSE_CLAIM_NOTIFY_COMMAND`, optional, gets the
 *   warning as its last argument).
 * - `post_tool_feedback` (stdout is appended to the next tool result the model sees): prints the pending
 *   warning once, so the model corrects the claim on its next step.
 * The same `turn_end` also enforces "decide yourself": a report that ends with a question that touches no
 * money, public audience, irreversible step, real people or login is answered with a new message injected
 * into the same session ("decide and say so"), once per question, so the turn goes back to the agent.
 * Wire both in `~/.jcode/config.toml`: `[hooks]` `turn_end` and `post_tool_feedback` running
 * `bun scripts/close-claim-guard-hook.ts`. Anything that goes wrong exits 0 silently.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeClaimConflicts } from "../server/lib/close-claim";
import { decideYourselfQuestion } from "../server/lib/decide-yourself";

type Env = Record<string, string | undefined>;

/** Final assistant text from the real jcode environment; the JSON payload is the fallback. */
export function finalTextFromEnv(env: Env): string {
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

function pendingFile(env: Env): string | null {
  const session = (env.JCODE_HOOK_SESSION_ID ?? "").replace(/[^\w.-]/g, "");
  if (!session) return null;
  const dir = env.CLOSE_CLAIM_STATE_DIR || join(tmpdir(), "topics-close-claim");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${session}.txt`);
}

function warningFor(items: string[]): string {
  return (
    `[close-claim] Your last report said "you can close it" but names open things (${items.join(", ")}). ` +
    `Correct it now: do what you can, then say "do not close it: <what it waits for>".`
  );
}

function decideMessage(question: string): string {
  return (
    `[decide-yourself] Your last report ends by asking the person: "${question}". It touches no spend, public ` +
    `audience, irreversible step, real people or login, so it is your call: decide, do it, and say what you chose.`
  );
}

/**
 * Sends the message to the same session as its next turn: jcode cannot block a turn end, so the
 * report is answered by a new message injected right after it (the same way the retrospective is
 * requested). Detached and delayed: the session must have left the turn before it receives it.
 * `DECIDE_YOURSELF_SEND_COMMAND` overrides the command; the session id and the message are appended.
 */
function sendToSession(env: Env, session: string, message: string): void {
  const base = env.DECIDE_YOURSELF_SEND_COMMAND
    ? env.DECIDE_YOURSELF_SEND_COMMAND.split(/\s+/)
    : ["jcode", "transcript", "--mode", "send", "-S"];
  const delay = env.DECIDE_YOURSELF_SEND_DELAY ?? "3";
  const proc = Bun.spawn(["sh", "-c", 'sleep "$0"; exec "$@"', delay, ...base, session, message], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  proc.unref();
}

/** Pure entry used by the tests and by `main`: returns what to print on stdout. */
export function runHook(env: Env): string {
  const file = pendingFile(env);
  if (!file) return "";
  if (env.JCODE_HOOK_EVENT === "post_tool_feedback") {
    if (!existsSync(file)) return "";
    const warning = readFileSync(file, "utf8");
    rmSync(file, { force: true });
    return warning;
  }
  if (env.JCODE_HOOK_EVENT !== "turn_end") return "";
  const text = finalTextFromEnv(env);
  const items = closeClaimConflicts(text);
  const question = env.JCODE_HOOK_STATUS && env.JCODE_HOOK_STATUS !== "ok" ? null : decideYourselfQuestion(text);
  // One resend per question: when the agent answers with another question, it reaches the person.
  const resent = file.replace(/\.txt$/, ".decided");
  if (question && !existsSync(resent)) {
    writeFileSync(resent, "");
    sendToSession(env, env.JCODE_HOOK_SESSION_ID ?? "", decideMessage(question));
  } else if (!question) {
    rmSync(resent, { force: true });
  }
  if (!items.length) {
    rmSync(file, { force: true });
    return "";
  }
  const warning = warningFor(items);
  writeFileSync(file, warning);
  if (env.CLOSE_CLAIM_LOG) appendFileSync(env.CLOSE_CLAIM_LOG, `${new Date().toISOString()} ${items.join(", ")}\n`);
  if (env.CLOSE_CLAIM_NOTIFY_COMMAND) {
    const [cmd, ...args] = env.CLOSE_CLAIM_NOTIFY_COMMAND.split(/\s+/);
    Bun.spawnSync([cmd, ...args, warning], { stdout: "ignore", stderr: "ignore" });
  }
  return "";
}

if (import.meta.main) {
  try {
    const out = runHook(process.env);
    if (out) process.stdout.write(`${out}\n`);
  } catch {
    // A hook never breaks the turn.
  }
}
