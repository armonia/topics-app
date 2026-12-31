/** Asks the Rust driver of area `processes` (`src/bin/parity_processes.rs`). */
import { join } from "node:path";

export type Case = { op: string; args: any };

export async function runRust(cases: Case[]): Promise<any[]> {
  const bin = join(import.meta.dir, "target/debug/parity_processes");
  const proc = Bun.spawn([bin], { stdin: new Blob([JSON.stringify(cases)]), stdout: "pipe", stderr: "pipe", env: { ...process.env } });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  if ((await proc.exited) !== 0) throw new Error(`rust driver failed: ${err}`);
  return JSON.parse(out);
}
