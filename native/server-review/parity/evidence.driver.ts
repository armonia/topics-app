/** Talks to `src/bin/driver_evidence.rs`. The driver asks every port back: the test answers it. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const DRIVER = process.env.TOPICS_EVIDENCE_DRIVER
  ?? join(import.meta.dir, "../target/debug", process.platform === "win32" ? "driver_evidence.exe" : "driver_evidence");

/** Each port has arguments of its own: the driver knows them, the types cannot. */
export type Ports = Record<string, (...args: never[]) => unknown>;

export function startDriver() {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --no-default-features --features evidence --manifest-path native/server-review/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: { ...process.env }, stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  return {
    async call(name: string, args: unknown[], ports: Ports): Promise<unknown> {
      send({ call: name, args });
      for (;;) {
        const { value, done } = await lines.next();
        if (done) throw new Error(`the driver stopped during ${name}`);
        const line = JSON.parse(value) as { port?: string; args: unknown[]; result?: unknown; error?: string };
        if (!line.port) {
          if (line.error !== undefined) throw new Error(line.error);
          return line.result;
        }
        try {
          const port = ports[line.port];
          if (!port) throw new Error(`${name} asked for a port the test does not give: ${line.port}`);
          send({ ok: (await port(...(line.args as never[]))) ?? null });
        } catch (error) {
          send({ error: error instanceof Error ? error.message : String(error) });
        }
      }
    },
    stop: () => void child.stdin!.end(),
  };
}
