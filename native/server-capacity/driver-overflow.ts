/**
 * Talks to `src/bin/parity-overflow.rs`, for the parity test. Not a server.
 * When the driver asks for a rule of another slice, the function of `shared/`
 * answers, or the test from what it recorded.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  CLAUDE_CODING_PROVIDERS, TaskProviderPendingError, effectiveTopicsRouting, taskModelSelection, taskProviderForModel, topicsRoute,
} from "../../shared/task-coding-models";
import { bunShared } from "../bun-shared";

const { isAgentWorking, readTaskWeight } = bunShared(import.meta.path, "board");

export const OVERFLOW_DRIVER = process.env.TOPICS_OVERFLOW_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "parity-overflow.exe" : "parity-overflow");

/** What a throw looks like on the wire: `{ throw: { message, code?, provider? } }`. */
function thrown(error: unknown) {
  const { message, code, provider } = error as { message: string; code?: string; provider?: string };
  return { throw: { message, code, provider } };
}

function caught(run: () => string) {
  try { return { value: run() }; } catch (error) { return thrown(error); }
}

type Args = [never, never, never, never, never, never];
/** Rules of `shared/`: the real functions. */
const SHARED: Record<string, (...a: Args) => unknown> = {
  selection: (value) => taskModelSelection(value),
  isClaudeProvider: (provider) => CLAUDE_CODING_PROVIDERS.includes(provider),
  effectiveRouting: (stored, value, scope, at) => effectiveTopicsRouting(stored, value, scope, at),
  route: (stored, target, snapshot, scope, value, at) => topicsRoute(stored, target, snapshot, scope, value, at).via,
  providerForModel: (value, snapshot, routing) => caught(() => taskProviderForModel(value, snapshot, routing)),
  pending: (provider) => thrown(new TaskProviderPendingError(provider)).throw,
  isAgentWorking: (state) => isAgentWorking(state),
  weight: (raw) => readTaskWeight(raw),
};

/** How the test answers for another slice: from what it recorded. */
export type Rules = (name: string, args: unknown[]) => unknown;

/** `tz` is the zone of the driver, absent for the one of the machine: the caller sets the same one on its own side. */

export function startOverflowDriver(diskFloorGb: number, tz: string | undefined, rule: Rules) {
  if (!existsSync(OVERFLOW_DRIVER)) {
    throw new Error(`no driver at ${OVERFLOW_DRIVER}: cargo build --release --bin parity-overflow --manifest-path native/server-capacity/Cargo.toml`);
  }
  const child = spawn(OVERFLOW_DRIVER, [], { env: { ...process.env, TZ: tz }, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<{ done: (value: unknown) => void; fail: (error: Error) => void }> = [];
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  const hear = (line: string) => {
    const said = JSON.parse(line) as { ask?: string; args?: Args; answer?: unknown; error?: string };
    if (said.ask) {
      const [name, args] = [said.ask, said.args!];
      return void send((SHARED[name] ? SHARED[name]!(...args) : rule(name, args)) ?? null);
    }
    const next = waiting.shift();
    if (said.error !== undefined) next?.fail(new Error(said.error));
    else next?.done(said.answer);
  };
  // Not `readline`: it also breaks a line at U+2028, which JSON leaves as it is.
  let rest = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    lines.forEach(hear);
  });
  child.on("exit", (code) => waiting.splice(0).forEach((w) => w.fail(new Error(`driver exited ${code}`))));
  send({ diskFloorGb });
  let last: Promise<unknown> = Promise.resolve();
  const ask = (name: string, args: unknown) => new Promise<unknown>((done, fail) => {
    waiting.push({ done, fail });
    send({ call: name, args: args ?? null });
  });
  return {
    /** One question at a time: while Rust works, its input carries the answers of Bun. */
    call: (name: string, args: unknown = null): Promise<unknown> => {
      const answer = last.then(() => ask(name, args));
      last = answer.catch(() => {});
      return answer;
    },
    stop: () => void child.stdin!.end(),
  };
}
