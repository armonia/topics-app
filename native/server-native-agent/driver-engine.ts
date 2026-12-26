/** Talks to `src/bin/driver_engine.rs` for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_ENGINE_DRIVER ?? join(import.meta.dir, "target/debug/driver_engine");

/** A function the Rust engine asks for, because it lives outside it. */
export type Outside = Record<string, (...args: any[]) => unknown>;
export interface Answer { done: any; events: Array<[string, unknown[]]> }

export function startDriver(outside: Outside) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-native-agent/Cargo.toml --bin driver_engine`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "pipe"] });
  let logs = "";
  child.stderr!.on("data", (d) => { logs += d; });
  let events: Array<[string, unknown[]]> = [];
  let settle: { resolve: (a: Answer) => void; reject: (e: Error) => void } | null = null;
  const send = (m: unknown) => child.stdin!.write(`${JSON.stringify(m)}\n`);
  // One at a time, in the order asked: an answer must never overtake another.
  let queue = Promise.resolve();
  // Split on `\n` alone: `readline` also splits on U+2028, which JSON leaves unescaped.
  const onLine = (line: string) => {
    if (!line.startsWith("{")) return;
    queue = queue.then(async () => {
      const m = JSON.parse(line);
      if ("event" in m) events.push([m.event, m.args]);
      else if ("call" in m) {
        const fn = outside[m.call];
        if (!fn) throw new Error(`the driver asked for ${m.call}, which this test does not answer`);
        send({ ret: (await fn(...m.args)) ?? null });
      } else settle?.resolve({ done: m.done, events });
    }).catch((e) => { settle?.reject(e); child.kill(); });
  };
  let partial = "";
  child.stdout!.setEncoding("utf8").on("data", (data: string) => {
    const lines = (partial + data).split("\n");
    partial = lines.pop()!;
    lines.forEach(onLine);
  });
  child.on("exit", (code) => settle?.reject(new Error(`driver exited ${code}: ${logs.slice(-2000)}`)));

  return {
    run(op: string, args: unknown): Promise<Answer> {
      events = [];
      return new Promise((resolve, reject) => {
        settle = { resolve, reject };
        send({ op, args });
      });
    },
    stop: () => { settle = null; child.stdin!.end(); },
  };
}
