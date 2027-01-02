/**
 * An agent that plays a script, for the wire the friendly fixture never writes:
 * noise, cut characters, answers and updates in one write, silence, sudden death.
 *
 * `ACP_SCRIPT` maps a method to its calls, and a call to its steps; the last
 * call repeats. `ACP_LOG` receives what the client sent, one line each.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, writeSync } from "node:fs";

export type Step =
  /** Messages (or raw lines) in ONE write. `$id`, `$prompt` and `$sid` are filled in. */
  | { send: unknown[] }
  | { base64: string }
  | { stderr: string }
  | { sleep: number }
  | { exit: number }
  | { signal: NodeJS.Signals }
  | { logEnv: true };
export type Script = Record<string, Step[][]>;

/** `node:readline` also breaks lines on U+2028, which JSON does not escape. */
export function onLines(input: NodeJS.ReadableStream, each: (line: string) => void): void {
  let buffer = "";
  input.setEncoding("utf8");
  input.on("data", (chunk: string) => {
    const lines = (buffer + chunk).split("\n");
    buffer = lines.pop()!;
    lines.forEach(each);
  });
}

/**
 * Linux copies the memory of a process killed by SIGSEGV before telling its parent: with a
 * handler in `core_pattern` (apport, WSL) that took 12 to 86 seconds here, and the case
 * measures who hears of the death, not the copy. A handler ignores a limit of 0; the kernel
 * skips the copy only at a limit of exactly one byte (core(5), `RLIMIT_CORE`).
 */
function noCoreDump(): void {
  if (process.platform !== "linux") return;
  const set = spawnSync("prlimit", ["--pid", String(process.pid), "--core=1:"]);
  if (set.status !== 0) console.error(`core dump not turned off: ${set.error?.message ?? set.stderr}`);
}

if (import.meta.main) {
  const script = JSON.parse(process.env.ACP_SCRIPT ?? "{}") as Script;
  const calls = new Map<string, number>();
  let sessions = 0;
  let lastPrompt: unknown = null;
  const log = (entry: unknown) => { if (process.env.ACP_LOG) appendFileSync(process.env.ACP_LOG, `${JSON.stringify(entry)}\n`); };
  log({ started: true });

  const standard: Script = {
    initialize: [[{ send: [{ id: "$id", result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }] }]],
    "session/new": [[{ send: [{ id: "$id", result: { sessionId: "$new" } }] }]],
    "session/load": [[{ send: [{ id: "$id", result: {} }] }]],
    "session/prompt": [[{ send: [{ id: "$id", result: { stopReason: "end_turn" } }] }]],
  };

  async function play(message: { id?: unknown; method: string; params?: { sessionId?: string } }) {
    const plays = script[message.method] ?? standard[message.method]
      ?? (message.id === undefined ? [[]] : [[{ send: [{ id: "$id", error: { code: -32601, message: `no ${message.method}` } }] }]]);
    const call = calls.get(message.method) ?? 0;
    calls.set(message.method, call + 1);
    if (message.method === "session/prompt") lastPrompt = message.id;
    const born = message.method === "session/new" ? `sess-${++sessions}` : "";
    const fill = (_: string, value: unknown) =>
      value === "$id" ? message.id : value === "$prompt" ? lastPrompt : value === "$sid" ? message.params?.sessionId : value === "$new" ? born : value;
    for (const step of plays[Math.min(call, plays.length - 1)]!) {
      if ("send" in step) {
        writeSync(1, step.send.map((m) => typeof m === "string" ? `${m}\n` : `${JSON.stringify({ jsonrpc: "2.0", ...m as object }, fill)}\n`).join(""));
      } else if ("base64" in step) writeSync(1, Buffer.from(step.base64, "base64"));
      else if ("stderr" in step) writeSync(2, step.stderr);
      else if ("sleep" in step) await Bun.sleep(step.sleep);
      else if ("exit" in step) process.exit(step.exit);
      else if ("signal" in step) { noCoreDump(); process.kill(process.pid, step.signal); await Bun.sleep(5_000); }
      else log({ env: Object.keys(process.env).map((k) => k.toUpperCase()).sort(), cwd: process.cwd() });
    }
  }

  process.stdin.on("end", () => process.exit(0));
  onLines(process.stdin, (line) => {
    const message = JSON.parse(line);
    log(message);
    if (typeof message.method === "string") void play(message);
  });
}
