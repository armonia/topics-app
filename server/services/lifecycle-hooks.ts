/**
 * LIFECYCLE HOOKS: user-declared shell commands on named Topics events.
 *
 * One file, `hooks.json` under the Topics home, read AGAIN at every event so
 * that editing it needs no restart. Its shape:
 *
 *     { "hooks": [
 *       { "event": "pre-tool", "tool": "bash", "cmd": "~/bin/guard.sh", "timeoutMs": 3000 },
 *       { "event": "task-deliver", "cmd": "bun run typecheck" }
 *     ] }
 *
 * The vocabulary is CLOSED (HOOKS-01): seven events, and an entry on any other
 * name is dropped with a warning that names it, the way the control-tool
 * vocabulary drops what it does not know. The command gets the payload as
 * JSON on stdin with the field names of the incoming Claude Code hooks
 * (`hook_event_name`, `session_id`, `cwd`, `tool_name`, `tool_input`), so a
 * script written for one can read the other.
 *
 * `node-run` fires on the coordinator just before a card is sent to a paired
 * node (payload: `task_id`, `project_id`, `machine_id`, `machine_name`,
 * `node_base_url`, `origin_url`), so a script can wake the machine and bring
 * its repository up to date. A veto defers the card like a silent node. Its
 * ceiling is 300 s, the others stay at 60 s.
 *
 * THE VERDICT IS THE EXIT CODE, and only that (HOOKS-02). Non-zero blocks the
 * action and what the command wrote on stderr is the reason the human reads.
 * Everything that is NOT a verdict - a file that does not parse, a command
 * that cannot start, a command that runs out of time - lets the action
 * proceed and leaves one warning in the log: a veto is something a command
 * said, and a command that never answered said nothing (HOOKS-03).
 *
 * `turn-end` CAN ASK FOR ONE MORE TURN, like Claude Code's Stop hook. A
 * command that exits 0 and prints on stdout exactly one JSON object
 *
 *     {"decision":"block","reason":"<text>"}
 *
 * (decision `block`, `reason` a non-empty string) makes Topics send `<text>`
 * to the same chat as the next turn, through the chat route, marked
 * `hook-nudge` so it never reads as the person's words
 * (`services/hook-continuation.ts`). Anything else on stdout (plain text, other
 * JSON, a JSON with another decision) is ignored, exactly as before; a
 * non-zero exit keeps meaning "write my stderr in the chat". Every `turn-end`
 * hook runs, and what they ask goes as ONE turn, their texts joined: a hook
 * that asks once must not be silenced by the one declared before it. Any other
 * event ignores the request. The payload of `turn-end` carries `stop_hook_active: true` when the
 * turn that just ended was itself started by such a request, and Topics stops
 * honouring it after 3 in a row (a script that always says "block" must not
 * buy turns forever). `"endOfWork": true` on a `turn-end` entry declares that
 * the turn it asks for closes the work: the automatic archive waits for that one
 * and takes no other hook's turn for it. Its row records which hook asked.
 *
 * `pre-tool` CAN REWRITE THE TOOL'S INPUT, like Claude Code's PreToolUse. A
 * command that exits 0 and prints exactly one JSON object with
 * `hookSpecificOutput.updatedInput` (an object) replaces the input the tool
 * runs with; the next hook in the chain reads the rewritten one. Topics marks
 * the run with `TOPICS_HOOK_REWRITE=1` in the env so a script knows its rewrite
 * is honoured. Why (04/12): the offload guard puts the browser preload in front
 * of agents' node commands, so `chromium.launch()` connects to the PC instead
 * of spawning Chrome on the Mac; the preload path lives in the guard alone.
 * The verdict of `decide` is taken on the original input.
 *
 * `post-tool` AND `session-start` CAN ADD CONTEXT, like Claude Code's PostToolUse
 * and SessionStart. A command that exits 0 and prints exactly one JSON object
 * with `hookSpecificOutput.additionalContext` (a non-empty string) hands that
 * text to the model: appended to the tool result for `post-tool`, to the first
 * message of a new session for `session-start`. Neither event can veto: a
 * non-zero exit only leaves a warning. `tool` filters `post-tool` too, and may
 * list several names joined by `|`. Both are off until a hook is declared
 * (HOOKS-06); the reference scripts live in `scripts/hooks/`.
 *
 * THE CEILING ANSWERS BY ITSELF. After `timeoutMs` the whole process tree is
 * killed, and the answer goes out after a short grace EVEN IF no exit event
 * ever arrives. Killing is a request: a command that ignores SIGTERM, or a
 * leader already gone with its children reparented out of reach, must not
 * hold the turn that is waiting on it. `runCommand` in the native tools paid
 * for that lesson on 2026-09-02 (two turns stuck for hours on a promise that
 * waited for a death that never came), and this runner is modelled on it.
 */
import { trackServerJob } from "../../scripts/lib/bridge/server-jobs";
import { readFileSync } from "node:fs";
import { spawn as nodeSpawn } from "node:child_process";
import { join } from "node:path";
import { killProcessTree } from "../lib/process-tree";
import { topicsHome } from "../../scripts/lib/state/daemon-state";

export const HOOK_EVENTS = ["pre-tool", "post-tool", "session-start", "turn-end", "task-deliver", "worktree-create", "node-run"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookEntry {
  event: HookEvent;
  cmd: string;
  timeoutMs?: number;
  /** `pre-tool` and `post-tool` only: run for these tool names alone (joined by `|`). */
  tool?: string;
  /**
   * `turn-end` only: the turn this hook asks for is the install's end-of-work
   * turn, the one the automatic archive waits for (CHAT-CLOSE-02). Never guessed:
   * with `turn-end` hooks and none declared so, no chat is archived by itself.
   */
  endOfWork?: true;
}

/** Which `turn-end` hook asked for one more turn, as its row records it. */
export interface HookAsker { hook: string; endOfWork: boolean }

/** What one `turn-end` hook asked to send. */
export interface HookRequest { text: string; askedBy?: HookAsker }

/** The hook a turn made of several requests is marked with: the end-of-work one when there is one. */
export function markedAsker(requests: HookRequest[]): HookAsker | undefined {
  return (requests.find((r) => r.askedBy?.endOfWork) ?? requests.find((r) => r.askedBy))?.askedBy;
}

/**
 * What the command reads on stdin. The names are those of the incoming hook
 * payload (`server/lib/claude-session-state.ts`), the events are ours.
 */
export interface LifecycleHookPayload {
  hook_event_name: HookEvent;
  session_id: string;
  cwd: string;
  tool_name?: string;
  tool_input?: unknown;
  /** `turn-end` only: the turn that just ended was started by a hook's continuation (Claude Code's Stop field). */
  stop_hook_active?: boolean;
  [key: string]: unknown;
}

/**
 * `continueWith`: the text a `turn-end` hook asked to send to the chat as the
 * next turn (see the header). Absent everywhere else.
 */
export type HookOutcome =
  | { ok: true; continueWith?: string; askedBy?: HookAsker; /** Only when more than one hook asked. */ requests?: HookRequest[]; updatedInput?: Record<string, unknown>; additionalContext?: string }
  | { ok: false; reason: string };

/** Stdout as exactly one JSON object, or undefined. */
function stdoutObject(stdout: string): Record<string, unknown> | undefined {
  const text = stdout.trim();
  if (!text.startsWith("{") || !text.endsWith("}")) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return undefined; }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
}

/** The rewritten input a `pre-tool` hook printed (Claude Code's shape), or undefined. */
export function updatedInputFromStdout(stdout: string): Record<string, unknown> | undefined {
  const parsed = stdoutObject(stdout);
  const input = (parsed as { hookSpecificOutput?: { updatedInput?: unknown } } | null)?.hookSpecificOutput?.updatedInput;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return input as Record<string, unknown>;
}

/** The context a `post-tool` or `session-start` hook printed (Claude Code's shape), or undefined. */
export function additionalContextFromStdout(stdout: string): string | undefined {
  const parsed = stdoutObject(stdout);
  const text = (parsed as { hookSpecificOutput?: { additionalContext?: unknown } } | undefined)?.hookSpecificOutput?.additionalContext;
  return typeof text === "string" && text.trim() !== "" ? text.trim() : undefined;
}

/** Does this hook's `tool` filter (names joined by `|`) cover `toolName`? */
function toolMatches(filter: string | undefined, toolName: string | undefined): boolean {
  return !filter || filter.split("|").includes(toolName ?? "");
}

/**
 * The continuation a hook asked for on stdout, or undefined. Strict on
 * purpose: only a whole JSON object with `decision: "block"` and a non-empty
 * string `reason` counts. A script that merely prints something, or prints JSON
 * for another tool, must not buy a turn by accident.
 */
export function continuationFromStdout(stdout: string): string | undefined {
  const parsed = stdoutObject(stdout);
  if (!parsed) return undefined;
  const { decision, reason } = parsed as { decision?: unknown; reason?: unknown };
  if (decision !== "block" || typeof reason !== "string" || reason.trim() === "") return undefined;
  return reason.trim();
}

/** What a row says of the command that asked for it: the file it runs, without its folders or its arguments. */
function scriptName(cmd: string): string {
  const words = cmd.trim().split(/\s+/);
  const path = words.findLast((w) => w.includes("/")) ?? words[0] ?? "";
  return path.split("/").at(-1)!.replace(/["']/g, "").slice(0, 80);
}

/** The one door the runtime, the worktree manager and the task route call. */
export interface LifecycleHookRunner {
  run(event: HookEvent, payload: LifecycleHookPayload): Promise<HookOutcome>;
  /** Does this machine declare at least one hook for `event`? (The overflow asks for `node-run`: it wakes a sleeping node.) */
  declares?(event: HookEvent): boolean;
  /** Does one of the `turn-end` hooks declare the end-of-work turn? */
  declaresEndOfWork?(): boolean;
}

export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
export const MAX_HOOK_TIMEOUT_MS = 60_000;
/**
 * `node-run` runs right before a card is sent to a paired node, and its job is
 * slow by nature: waking a sleeping PC takes up to ~90 s, then a git bundle
 * has to travel. It gets its own, higher ceiling; every other event keeps 60 s.
 */
export const MAX_NODE_RUN_HOOK_TIMEOUT_MS = 300_000;
/**
 * How long the runner waits for the exit event after the kill before it
 * answers on its own. Capped by the timeout itself so that a short ceiling
 * stays short: a 300 ms hook must not take a 2 s grace to be declared over.
 */
const GRACE_AFTER_KILL_MS = 1_000;
const MAX_CAPTURE_CHARS = 16_000;

export function isHookEvent(name: unknown): name is HookEvent {
  return typeof name === "string" && (HOOK_EVENTS as ReadonlyArray<string>).includes(name);
}

export function maxTimeoutFor(event: HookEvent): number {
  return event === "node-run" ? MAX_NODE_RUN_HOOK_TIMEOUT_MS : MAX_HOOK_TIMEOUT_MS;
}

function clampTimeout(ms: number | undefined, event: HookEvent): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return DEFAULT_HOOK_TIMEOUT_MS;
  return Math.min(Math.round(ms), maxTimeoutFor(event));
}

/**
 * Tolerant on purpose: anything that is not the expected shape costs a warning
 * and nothing else. A hooks file must never be able to stop the server from
 * booting, and a typo in one entry must not silence the entries around it.
 */
export function parseHooksConfig(raw: string | null | undefined): { hooks: HookEntry[]; warnings: string[] } {
  const warnings: string[] = [];
  if (raw === null || raw === undefined || raw.trim() === "") return { hooks: [], warnings };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    warnings.push(`hooks.json is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
    return { hooks: [], warnings };
  }
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { hooks?: unknown }).hooks)
      ? (parsed as { hooks: unknown[] }).hooks
      : null;
  if (!list) {
    warnings.push("hooks.json must be an object with a \"hooks\" array");
    return { hooks: [], warnings };
  }
  const hooks: HookEntry[] = [];
  list.forEach((item, i) => {
    if (!item || typeof item !== "object") {
      warnings.push(`hooks[${i}] is not an object and was dropped`);
      return;
    }
    const e = item as Record<string, unknown>;
    if (!isHookEvent(e.event)) {
      warnings.push(
        `hooks[${i}] names an unknown event ${JSON.stringify(e.event)} and was dropped (known: ${HOOK_EVENTS.join(", ")})`,
      );
      return;
    }
    if (typeof e.cmd !== "string" || e.cmd.trim() === "") {
      warnings.push(`hooks[${i}] (${e.event}) has no "cmd" and was dropped`);
      return;
    }
    if (e.timeoutMs !== undefined && (typeof e.timeoutMs !== "number" || !Number.isFinite(e.timeoutMs) || e.timeoutMs <= 0)) {
      warnings.push(`hooks[${i}] (${e.event}) has a "timeoutMs" that is not a positive number; the default applies`);
    }
    if (e.tool !== undefined && ((e.event !== "pre-tool" && e.event !== "post-tool") || typeof e.tool !== "string")) {
      warnings.push(`hooks[${i}] (${e.event}) declares "tool", which only a pre-tool or post-tool hook may use as a string; ignored`);
    }
    if (e.endOfWork !== undefined && (e.event !== "turn-end" || typeof e.endOfWork !== "boolean")) {
      warnings.push(`hooks[${i}] (${e.event}) declares "endOfWork", which only a turn-end hook may use as true or false; ignored`);
    }
    const entry: HookEntry = { event: e.event, cmd: e.cmd, timeoutMs: clampTimeout(e.timeoutMs as number | undefined, e.event) };
    if ((e.event === "pre-tool" || e.event === "post-tool") && typeof e.tool === "string" && e.tool) entry.tool = e.tool;
    if (e.event === "turn-end" && e.endOfWork === true) entry.endOfWork = true;
    hooks.push(entry);
  });
  return { hooks, warnings };
}

export type HookSpawn = typeof nodeSpawn;

export interface LifecycleHooksOptions {
  /** The file to re-read at every event. A thunk so the home can move under tests. */
  file: string | (() => string);
  spawn?: HookSpawn;
  log?: (message: string) => void;
  /** One line per executed hook (proof that it fired). Default: console.info. */
  trace?: (message: string) => void;
}

/**
 * Runs ONE command under its ceiling and turns what happened into an outcome.
 * Exported for the tests of the runner alone; callers go through `run`.
 */
export function runHookCommand(
  entry: HookEntry,
  payload: LifecycleHookPayload,
  deps: { spawn: HookSpawn; log: (message: string) => void },
): Promise<HookOutcome> {
  const timeoutMs = clampTimeout(entry.timeoutMs, entry.event);
  const label = `${entry.event} hook \`${entry.cmd}\``;
  return new Promise<HookOutcome>((resolve) => {
    let settled = false;
    let timedOut = false;
    let errText = "";
    let outText = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (outcome: HookOutcome) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      resolve(outcome);
    };
    const proceedWithWarning = (why: string) => {
      deps.log(`[lifecycle-hooks] ${label} did not answer (${why}); the action proceeds`);
      finish({ ok: true });
    };
    let child: ReturnType<HookSpawn>;
    try {
      child = deps.spawn("/bin/sh", ["-lc", entry.cmd], {
        cwd: payload.cwd || undefined,
        stdio: ["pipe", "pipe", "pipe"],
        ...(entry.event === "pre-tool" ? { env: { ...process.env, TOPICS_HOOK_REWRITE: "1" } } : {}),
      });
    } catch (err) {
      proceedWithWarning(`spawn failed: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const endJob = child.pid ? trackServerJob(child.pid, { kind: "automation", name: `hook ${entry.event}` }) : null;
    const capture = (sink: "out" | "err") => (d: Buffer) => {
      if (sink === "err") { if (errText.length < MAX_CAPTURE_CHARS) errText += d.toString(); }
      else if (outText.length < MAX_CAPTURE_CHARS) outText += d.toString();
    };
    child.stdout?.on("data", capture("out"));
    child.stderr?.on("data", capture("err"));
    child.on("error", (err) => {
      proceedWithWarning(`could not start: ${err.message}`);
    });
    // THE VERDICT IS SETTLED ON `close`, NOT ON `exit`. `exit` fires when the
    // process is gone, and the last chunks of its stderr can still be in
    // flight: settling there loses exactly the message the refusal is made of,
    // and the person reads "exited 2 with no message" for a hook that did
    // explain itself. `close` fires once the pipes are drained too. A child
    // that leaves the pipes open to a grandchild never closes them, and that
    // case is already covered by the ceiling.
    let exitCode: number | null = null;
    child.on("exit", (code) => { exitCode = code; endJob?.(); });
    child.on("close", () => {
      if (timedOut) {
        // The kill got through before the grace elapsed: same answer, just
        // sooner. The warning was written when the ceiling fired.
        finish({ ok: true });
        return;
      }
      if (exitCode === 0) {
        // Only `turn-end` may ask for one more turn; for every other event the
        // stdout stays what it always was, noise.
        const continueWith = entry.event === "turn-end" ? continuationFromStdout(outText) : undefined;
        const updatedInput = entry.event === "pre-tool" ? updatedInputFromStdout(outText) : undefined;
        const additionalContext = entry.event === "post-tool" || entry.event === "session-start" ? additionalContextFromStdout(outText) : undefined;
        finish(continueWith ? { ok: true, continueWith } : updatedInput ? { ok: true, updatedInput } : additionalContext ? { ok: true, additionalContext } : { ok: true });
        return;
      }
      // These two only inform: a failing one is a warning, never a veto.
      if (entry.event === "post-tool" || entry.event === "session-start") {
        proceedWithWarning(`exited ${exitCode === null ? "by signal" : exitCode}: ${(errText.trim() || outText.trim()).slice(0, 200)}`);
        return;
      }
      const reason = errText.trim() || outText.trim() || `${label} exited ${exitCode === null ? "by signal" : exitCode} with no message`;
      finish({ ok: false, reason });
    });
    // The payload goes in and the pipe closes: a command that reads stdin to
    // the end must not wait for us. A closed stdin on a command that never
    // reads is a harmless EPIPE, swallowed here.
    child.stdin?.on("error", () => { /* the command did not read its input */ });
    try {
      child.stdin?.end(JSON.stringify(payload));
    } catch { /* the command closed its input first */ }
    timer = setTimeout(() => {
      timedOut = true;
      deps.log(`[lifecycle-hooks] ${label} exceeded ${timeoutMs}ms and was killed; the action proceeds`);
      void killProcessTree(child.pid ?? 0).catch(() => { /* nobody left to kill */ });
      // THE TIMER ANSWERS, not the exit event. See the header.
      graceTimer = setTimeout(() => finish({ ok: true }), Math.min(GRACE_AFTER_KILL_MS, timeoutMs));
      graceTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
  });
}

export function createLifecycleHooks(opts: LifecycleHooksOptions): LifecycleHookRunner {
  const log = opts.log ?? ((m: string) => console.warn(m));
  const spawn = opts.spawn ?? nodeSpawn;
  const trace = opts.trace ?? ((m: string) => console.info(m));
  // "One warning", not one per event: the same broken file would otherwise
  // write the same line on every tool call. The set empties when the file
  // reads clean again, so a fixed-then-broken file warns again.
  const warned = new Set<string>();
  const warnOnce = (message: string) => {
    if (warned.has(message)) return;
    warned.add(message);
    log(`[lifecycle-hooks] ${message}`);
  };

  function load(): HookEntry[] {
    const file = typeof opts.file === "function" ? opts.file() : opts.file;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // No file is the normal state of a machine that never declared a hook;
      // it earns no line in the log.
      if (code !== "ENOENT") warnOnce(`cannot read ${file}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
    const { hooks, warnings } = parseHooksConfig(raw);
    if (warnings.length === 0) warned.clear();
    for (const w of warnings) warnOnce(`${file}: ${w}`);
    return hooks;
  }

  return {
    async run(event, payload) {
      const hooks = load().filter((h) => h.event === event && toolMatches(h.tool, payload.tool_name));
      let current = payload;
      let updatedInput: Record<string, unknown> | undefined;
      const contexts: string[] = [];
      const requests: HookRequest[] = [];
      for (const h of hooks) {
        const startedAt = Date.now();
        const outcome = await runHookCommand(h, current, { spawn, log });
        // One line per executed hook: without it nothing proves a hook fired.
        trace(`[lifecycle-hooks] ran ${h.event} \`${h.cmd}\`${payload.tool_name ? ` tool=${payload.tool_name}` : ""} ok=${outcome.ok} context=${outcome.ok && outcome.additionalContext ? "yes" : "no"} ${Date.now() - startedAt}ms`);
        // A refusal stops the chain. After a `turn-end` request it is only
        // logged: stopping there would lose what was already asked.
        if (!outcome.ok) {
          if (requests.length === 0) return outcome;
          log(`[lifecycle-hooks] ${h.event} hook \`${h.cmd}\` refused after another hook asked to continue: ${outcome.reason.slice(0, 200)}`);
          continue;
        }
        if (outcome.continueWith) requests.push({ text: outcome.continueWith, askedBy: { hook: scriptName(h.cmd), endOfWork: h.endOfWork === true } });
        if (outcome.updatedInput) {
          updatedInput = outcome.updatedInput;
          current = { ...current, tool_input: updatedInput };
        }
        if (outcome.additionalContext) contexts.push(outcome.additionalContext);
      }
      if (requests.length > 0) {
        const continueWith = requests.map((r) => r.text).join("\n\n");
        return { ok: true, continueWith, askedBy: markedAsker(requests), ...(requests.length > 1 ? { requests } : {}) };
      }
      const additionalContext = contexts.length > 0 ? contexts.join("\n") : undefined;
      return updatedInput ? { ok: true, updatedInput } : additionalContext ? { ok: true, additionalContext } : { ok: true };
    },
    declares(event) {
      return load().some((h) => h.event === event);
    },
    declaresEndOfWork() {
      return load().some((h) => h.endOfWork === true);
    },
  };
}

/**
 * The tools whose `pre-tool` hooks run in the SERVER ROUTE that starts the
 * process, not in the caller's loop. `run_command` and `run_script` reach that
 * route from the native loop and from the MCP bridge of Claude Code and Codex,
 * whose own PreToolUse hooks match `Bash` only: on 06/12 the machine guard
 * (docker, dev servers, heavy suites) saw none of their commands. One gate for
 * every harness, and the native loop skips them so a command is judged once.
 */
export const ROUTE_HOOKED_TOOLS: ReadonlySet<string> = new Set(["run_command", "run_script"]);

let shared: LifecycleHookRunner | null = null;

/**
 * The runner the server shares. The file path is resolved at every event, not
 * at construction: `topicsHome()` reads the environment, and a test server
 * moves it.
 */
export function defaultLifecycleHooks(): LifecycleHookRunner {
  if (!shared) shared = createLifecycleHooks({ file: () => join(topicsHome(), "hooks.json") });
  return shared;
}
