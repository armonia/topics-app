/** Talks to `src/bin/driver.rs`: one request in, the crate's port calls answered here, one reply out. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_TASKS_API_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");

export interface DriverRequest {
  method: string;
  path: string;
  query: [string, string][];
  headers: [string, string][];
  body: string;
  identity?: { role: string; deviceId: string | null };
}

export interface DriverReply { status: number; headers: [string, string][]; body: string }

export type PortHandler = (name: string, args: any[]) => unknown | Promise<unknown>;

export function startDriver(db: string, port: PortHandler) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-tasks-api/Cargo.toml`);
  const child = spawn(DRIVER, [], { stdio: ["pipe", "pipe", "pipe"] });
  const lines: string[] = [];
  let wake: (() => void) | null = null;
  createInterface({ input: child.stdout! }).on("line", (line) => { lines.push(line); wake?.(); });
  let stderr = "";
  child.stderr!.on("data", (chunk) => { stderr += chunk; });
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  const next = async () => {
    while (!lines.length) {
      if (child.exitCode !== null) throw new Error(`the driver died: ${stderr}`);
      await new Promise<void>((done) => { wake = done; setTimeout(done, 50); });
    }
    return JSON.parse(lines.shift()!);
  };
  send({ db });

  return {
    /** `null` when the crate does not answer this request. */
    async request(request: DriverRequest): Promise<DriverReply | null> {
      send({ request });
      for (;;) {
        const message = await next();
        if (!("call" in message)) return message.reply;
        try {
          send({ ok: (await port(message.call, message.args)) ?? null });
        } catch (error) {
          const e = error as { name?: string; message?: string; code?: unknown; status?: unknown };
          // The routes tell errors apart by class.
          const kind = (error as object)?.constructor?.name ?? "Error";
          send({ err: { name: e.name && e.name !== "Error" ? e.name : kind, message: e.message ?? String(error), code: typeof e.code === "string" ? e.code : null, status: typeof e.status === "number" ? e.status : null } });
        }
      }
    },
    stop: () => void child.stdin!.end(),
  };
}
