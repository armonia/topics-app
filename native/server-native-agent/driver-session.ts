/** Talks to `src/bin/driver_session.rs` for the parity test. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_SESSION_DRIVER ?? join(import.meta.dir, "target/debug/driver_session");

/** A function the Rust provider asks for, because it lives outside it. */
export type Outside = Record<string, (...args: any[]) => unknown>;

export function startDriver(outside: Outside, env: Record<string, string>) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-native-agent/Cargo.toml --bin driver_session`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...env } });
  let logs = "";
  child.stderr!.on("data", (d) => { logs += d; });
  const events: Array<[string, unknown[]]> = [];
  const wrote: string[] = [];
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let nextId = 0;
  const send = (m: unknown) => child.stdin!.write(`${JSON.stringify(m)}\n`);
  let partial = "";
  // Split on `\n` alone: `readline` also splits on U+2028, which JSON leaves unescaped.
  child.stdout!.setEncoding("utf8").on("data", (data: string) => {
    const lines = (partial + data).split("\n");
    partial = lines.pop()!;
    for (const line of lines) {
      if (!line.startsWith("{")) continue;
      const m = JSON.parse(line);
      if ("event" in m) events.push([m.event, m.args]);
      else if (m.note === "wrote") wrote.push(m.line);
      else if ("call" in m) {
        const fn = outside[m.call];
        // Every question is synchronous on this side: the answer never overtakes another.
        try {
          if (!fn) throw new Error(`the driver asked for ${m.call}, which this test does not answer`);
          send({ ret: fn(...m.args) ?? null });
        } catch (e) {
          child.kill();
          for (const p of pending.values()) p.reject(e as Error);
        }
      } else if ("done" in m) {
        pending.get(m.id)?.resolve(m.done);
        pending.delete(m.id);
      }
    }
  });
  child.on("exit", (code) => { for (const p of pending.values()) p.reject(new Error(`driver exited ${code}: ${logs.slice(-3000)}`)); });

  return {
    events,
    /** Every line written to a turn's process. */
    wrote,
    logs: () => logs,
    run(op: string, args: unknown): Promise<any> {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ op, args, id });
      });
    },
    stop: () => { child.stdin!.end(); child.kill(); },
  };
}
