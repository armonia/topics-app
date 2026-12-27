/**
 * Talks to `src/bin/driver_auto_merge.rs`. The Rust code asks this side for
 * everything it does not own (its ports), while it runs.
 *
 * Two channels: stdin and stdout for the calls that are promises in Bun, and a
 * pair of named pipes, read and written with blocking calls, for the ones that
 * are synchronous there and must stay so. All the messages of a call travel on
 * the channel it was made on.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { closeSync, constants, existsSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { messageOf, within, type Entry } from "./auto_merge-recording";

export const DRIVER = process.env.TOPICS_AUTO_MERGE_DRIVER ?? join(import.meta.dir, "../target/release/driver_auto_merge");

/** Runs a closure that lives in Rust, for the ports that are given one. */
export type Callback = (name: string, ...args: unknown[]) => Promise<unknown>;
export type Port = (args: unknown[], callback: Callback) => unknown;
export type Ports = Record<string, Port>;

/** The arguments of a port have the types its Rust trait gives them. */
export const port = <A extends unknown[]>(answer: (args: A, callback: Callback) => unknown): Port => answer as unknown as Port;

interface PortCall { call: number; instance: number; op: number | null; port: string; args: unknown[] }
interface Outcome { value?: unknown; result?: unknown; threw?: string }
type FromDriver = (PortCall | { id: number } | { callbackDone: number }) & Outcome;

interface Context { entry?: Entry; ports: Ports }
interface Waiter { done: (value: unknown) => void; failed: (e: unknown) => void }

/** The ports of an instance, for what it asks outside any call (its timers). */
export const instances = new Map<number, Ports>();
const ops = new Map<number, Context>();
const waiting = new Map<number, Waiter>();
const callbacks = new Map<number, Waiter>();
const thrown = new Map<string, unknown>();
let ids = 0;

/** Rust keeps the message of an exception: the object itself, with its class, is given back. */
export const rebuilt = (message: string): unknown => thrown.get(message) ?? new Error(message);
function message(e: unknown): string {
  const text = messageOf(e);
  thrown.set(text, e);
  return text;
}

/** JSON as Rust reads it: half of a surrogate pair is no text there, and becomes what a process would be given. */
const wire = (value: unknown): string =>
  `${JSON.stringify(value).replace(/(\\\\)|\\ud[89a-f][0-9a-f]{2}/g, (_all, slashes?: string) => slashes ?? "\ufffd")}\n`;

function portOf(call: PortCall): { answer: Port; entry?: Entry } {
  const context = call.op === null ? undefined : ops.get(call.op);
  const answer = context?.ports[call.port] ?? instances.get(call.instance)?.[call.port];
  if (!answer) throw new Error(`parity harness: nobody answers the port ${call.port}`);
  return { answer, entry: context?.entry };
}

interface Driver { child: ChildProcess; toSync: number; fromSync: number; pipes: string; left: Buffer }
let driver: Driver | undefined;

function start(): Driver {
  if (driver) return driver;
  if (!existsSync(DRIVER)) {
    throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-landing/Cargo.toml --bin driver_auto_merge (or set TOPICS_AUTO_MERGE_DRIVER)`);
  }
  const pipes = mkdtempSync(join(tmpdir(), "auto-merge-pipes-"));
  const [asks, answers] = [join(pipes, "asks"), join(pipes, "answers")];
  execFileSync("mkfifo", [asks, answers]);
  // `env` in full: Bun does not hand a child what was added to `process.env` at runtime.
  const env = { ...process.env, TOPICS_PARITY_SYNC_IN: asks, TOPICS_PARITY_SYNC_OUT: answers };
  const child = spawn(DRIVER, [], { env, stdio: ["pipe", "pipe", "inherit"] });
  // Without a driver, opening the pipe it should write to would wait for ever.
  if (child.pid === undefined) throw new Error(`${DRIVER} does not start here: was it built on another machine?`);
  child.on("exit", (code, signal) => {
    driver = undefined;
    const gone = new Error(`the driver ended (${code ?? signal})`);
    for (const waiter of [...waiting.values(), ...callbacks.values()]) waiter.failed(gone);
    waiting.clear();
    callbacks.clear();
  });
  let left = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (left + chunk).split("\n");
    left = lines.pop()!;
    for (const line of lines) receive(JSON.parse(line) as FromDriver);
  });
  // Reading and writing: opening does not wait for the driver. The answers are
  // opened for reading only, so that a driver that dies is an end of file.
  const toSync = openSync(asks, constants.O_RDWR);
  const fromSync = openSync(answers, constants.O_RDONLY);
  driver = { child, toSync, fromSync, pipes, left: Buffer.alloc(0) };
  return driver;
}

export function stopDriver(): void {
  if (!driver) return;
  const { child, toSync, fromSync, pipes } = driver;
  child.removeAllListeners("exit");
  child.stdin!.end();
  child.kill();
  closeSync(toSync);
  closeSync(fromSync);
  rmSync(pipes, { recursive: true, force: true });
  driver = undefined;
}

const send = (value: unknown): void => void start().child.stdin!.write(wire(value));

function settle(waiters: Map<number, Waiter>, id: number, outcome: Outcome, value: unknown): void {
  const waiter = waiters.get(id);
  waiters.delete(id);
  if (outcome.threw !== undefined) waiter?.failed(rebuilt(outcome.threw));
  else waiter?.done(value);
}

function receive(line: FromDriver): void {
  if ("callbackDone" in line) return settle(callbacks, line.callbackDone, line, line.value);
  if ("id" in line) return settle(waiting, line.id, line, line.result);
  const callback: Callback = (name, ...args) => new Promise((done, failed) => {
    const id = ++ids;
    callbacks.set(id, { done, failed });
    send({ callback: { call: line.call, id, name, args } });
  });
  void (async () => {
    try {
      const { answer, entry } = portOf(line);
      const value = await within(entry, () => answer(line.args, callback));
      send({ reply: line.call, value: value ?? null });
    } catch (e) {
      send({ reply: line.call, threw: message(e) });
    }
  })();
}

/** A call that is a promise in Bun. `ports`: the ones this call answers by itself. */
export function callAsync(entry: Entry | undefined, instance: number, op: string, args: unknown[], ports: Ports = {}): Promise<unknown> {
  const id = ++ids;
  ops.set(id, { entry, ports });
  return new Promise<unknown>((done, failed) => {
    waiting.set(id, { done, failed });
    send({ id, op, instance, args });
  }).finally(() => ops.delete(id));
}

function writeAll(fd: number, text: string): void {
  let bytes = Buffer.from(text);
  while (bytes.length > 0) bytes = bytes.subarray(writeSync(fd, bytes));
}

const chunk = Buffer.alloc(64 * 1024);
function readLine(from: Driver): string {
  for (;;) {
    const end = from.left.indexOf(10);
    if (end >= 0) {
      const line = from.left.subarray(0, end).toString("utf8");
      from.left = from.left.subarray(end + 1);
      return line;
    }
    const read = readSync(from.fromSync, chunk, 0, chunk.length, null);
    if (read === 0) throw new Error("the driver ended during a synchronous call");
    from.left = Buffer.concat([from.left, chunk.subarray(0, read)]);
  }
}

const noCallback: Callback = () => Promise.reject(new Error("a synchronous call has no callbacks"));

/** A call that is synchronous in Bun: this thread serves its ports until it answers. */
export function callSync(entry: Entry | undefined, instance: number, op: string, args: unknown[], ports: Ports = {}): unknown {
  const at = start();
  const id = ++ids;
  ops.set(id, { entry, ports });
  try {
    writeAll(at.toSync, wire({ id, op, instance, args }));
    for (;;) {
      const line = JSON.parse(readLine(at)) as FromDriver;
      if ("id" in line) {
        if (line.id !== id) throw new Error(`parity harness: the answer of call ${line.id} arrived during call ${id}`);
        if (line.threw !== undefined) throw rebuilt(line.threw);
        return line.result;
      }
      if (!("port" in line)) throw new Error("parity harness: unexpected line on the synchronous channel");
      let reply: Outcome & { reply: number };
      try {
        const { answer, entry: asker } = portOf(line);
        const value = within(asker, () => answer(line.args, noCallback));
        if (value instanceof Promise) throw new Error(`parity harness: ${line.port} answered a promise to a synchronous call`);
        reply = { reply: line.call, value: value ?? null };
      } catch (e) {
        reply = { reply: line.call, threw: message(e) };
      }
      writeAll(at.toSync, wire(reply));
    }
  } finally {
    ops.delete(id);
  }
}
