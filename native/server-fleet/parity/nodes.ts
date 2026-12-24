/** The Rust side of the `nodes` parity test: one request at a time to `nodes_driver`. */
import { join } from "node:path";

export function startDriver() {
  const exe = join(import.meta.dir, "../target/debug", process.platform === "win32" ? "nodes_driver.exe" : "nodes_driver");
  const child = Bun.spawn([exe], { stdin: "pipe", stdout: "pipe", stderr: "inherit", env: { ...process.env, NO_PROXY: "127.0.0.1,localhost" } });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  return {
    async request(op: Record<string, unknown>): Promise<any> {
      child.stdin.write(JSON.stringify(op) + "\n");
      await child.stdin.flush();
      while (!buffered.includes("\n")) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the driver exited");
        buffered += decoder.decode(value, { stream: true });
      }
      const at = buffered.indexOf("\n");
      const line = buffered.slice(0, at);
      buffered = buffered.slice(at + 1);
      const reply = JSON.parse(line);
      if (reply && reply.driverError) throw new Error(reply.driverError);
      return reply;
    },
    async stop() {
      child.stdin.end();
      await child.exited;
    },
  };
}
