/** Talks to the Rust driver (`src/bin/processes_driver.rs`), for `processes.test.ts`. */
import { join } from "node:path";

export function startDriver(env: Record<string, string | undefined> = process.env) {
  const bin = join(import.meta.dir, "../target/release/processes_driver");
  const child = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: env as Record<string, string> });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async ask(fn: string, args: unknown[]): Promise<unknown> {
      child.stdin.write(`${JSON.stringify({ fn, args })}\n`);
      await child.stdin.flush();
      let end: number;
      while ((end = buffered.indexOf("\n")) < 0) {
        const next = await reader.read();
        if (next.done) throw new Error(`driver closed on ${fn}`);
        buffered += decoder.decode(next.value, { stream: true });
      }
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      return JSON.parse(line);
    },
    async stop() {
      child.stdin.end();
      await child.exited;
    },
  };
}
