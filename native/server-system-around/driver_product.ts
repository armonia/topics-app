/** Talks to `src/bin/parity_product.rs`; answers its port calls with the given functions. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const BINARY = process.platform === "win32" ? "parity_product.exe" : "parity_product";
export const DRIVER = process.env.TOPICS_PRODUCT_DRIVER ?? join(import.meta.dir, "target/debug", BINARY);

export type Ports = Record<string, (...args: any[]) => unknown>;
export interface Reply { out?: any; err?: string }

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --manifest-path native/server-system-around/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  let ports: Ports = {};
  let done: ((reply: Reply) => void) | null = null;
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  // Split on \n alone: a line reader would also cut at U+2028 inside a JSON string.
  const onLine = (line: string) => {
    const message = JSON.parse(line);
    if (!message.call) return done?.(message);
    const port = ports[message.call];
    if (!port) throw new Error(`no fake port ${message.call}`);
    send({ ret: port(...message.args) ?? null });
  };
  let pending = "";
  child.stdout!.setEncoding("utf8").on("data", (data: string) => {
    const lines = (pending + data).split("\n");
    pending = lines.pop()!;
    lines.forEach(onLine);
  });
  child.on("exit", (code) => done?.({ err: `driver exited with ${code}` }));
  return {
    ask(op: string, input: unknown = {}, fakes: Ports = {}): Promise<Reply> {
      ports = fakes;
      return new Promise((resolve) => {
        done = resolve;
        send({ op, input });
      });
    },
    async out(op: string, input: unknown = {}, fakes: Ports = {}): Promise<any> {
      const reply = await this.ask(op, input, fakes);
      if (reply.err !== undefined) throw new Error(reply.err);
      return reply.out;
    },
    stop: () => child.kill(),
  };
}
