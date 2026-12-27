/** Talks to `src/bin/driver.rs`, for the parity test and the measurements. Not a server. */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

export const DRIVER = process.env.TOPICS_FILES_DRIVER
  ?? join(import.meta.dir, "target/release", process.platform === "win32" ? "driver.exe" : "driver");

export interface Reply {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  micros: number;
  spawned: number;
}

export interface Fixed {
  projects: string[];
  backups: string;
  uploads: string;
  appData: string;
  mediaDirs: string[];
}

export function startDriver(fixed: Fixed, env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-files/Cargo.toml`);
  const child = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  createInterface({ input: child.stdout! }).on("line", (line) => waiting.shift()?.(line));
  const send = (message: unknown) => child.stdin!.write(`${JSON.stringify(message)}\n`);
  const ask = (message: unknown) => new Promise<string>((done) => {
    waiting.push(done);
    send(message);
  });
  send(fixed);

  return {
    /** `null` when the library does not answer this route. */
    async request(method: string, url: string, headers: Record<string, string> = {}, body?: string, form?: FormData): Promise<Reply | null> {
      const parsed = new URL(url, "http://driver");
      const entries = form && [...(form as unknown as Iterable<[string, string | File]>)];
      const parts = entries && await Promise.all(entries.map(async ([name, value]) => typeof value === "string"
        ? { name, data: Buffer.from(value).toString("base64") }
        : { name, fileName: value.name, contentType: value.type, data: Buffer.from(await value.arrayBuffer()).toString("base64") }));
      const reply = JSON.parse(await ask({
        method, path: parsed.pathname, query: [...parsed.searchParams.entries()], headers: Object.entries(headers), body, form: parts,
      })) as null | { status: number; headers: [string, string][]; body: string; micros: number; spawned: number };
      return reply && { ...reply, headers: Object.fromEntries(reply.headers), body: Buffer.from(reply.body, "base64") };
    },
    async invalidate(dir: string): Promise<void> {
      await ask({ invalidate: dir });
    },
    stop: () => void child.stdin!.end(),
  };
}
