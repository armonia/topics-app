/** Talks to `src/bin/driver.rs` for the parity tests. */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export const DRIVER = process.env.TOPICS_PROVIDERS_DRIVER
  ?? join(import.meta.dir, "../target/release", process.platform === "win32" ? "driver.exe" : "driver");

export type Answer = { ok?: unknown; err?: string };

export function startDriver(env: Record<string, string | undefined> = process.env) {
  if (!existsSync(DRIVER)) throw new Error(`no driver at ${DRIVER}: cargo build --release --manifest-path native/server-providers/Cargo.toml`);
  const child: ChildProcess = spawn(DRIVER, [], { env: env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"] });
  const waiting: Array<(line: string) => void> = [];
  // Split on "\n" only: `readline` also splits on U+2028, which a JSON string may carry raw.
  let pending = "";
  child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop()!;
    for (const line of lines) waiting.shift()?.(line);
  });
  return {
    ask: (op: string, input: unknown = null) => new Promise<Answer>((done) => {
      waiting.push((line) => done(JSON.parse(line) as Answer));
      child.stdin!.write(`${JSON.stringify({ op, input })}\n`);
    }),
    stop: () => { child.kill(); },
  };
}

/** The same answer shape for the Bun side: a thrown error is `{ err: message }`. */
export async function bunAnswer(run: () => unknown): Promise<Answer> {
  try {
    const value = await run();
    return { ok: value === undefined ? null : JSON.parse(JSON.stringify(value)) };
  } catch (error) {
    return { err: error instanceof Error ? error.message : String(error) };
  }
}

/** The name of a recorded case: the op and its input, hashed when long. `places` are the run's own folders and ports. */
export function caseKey(op: string, input: unknown, places: Record<string, string> = {}): string {
  let text = JSON.stringify(input) ?? "";
  for (const [name, value] of Object.entries(places)) text = text.replaceAll(value, `{{${name}}}`);
  return `${op} ${text.length <= 100 ? text : `#${Bun.hash(text).toString(36)}`}`;
}
