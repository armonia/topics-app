/**
 * WHAT ONE CARD AT REST WEIGHS IN ITS OWN PROCESS, and what the alternatives would.
 *
 * The ~50 MB per card measured on the Mac (46-58 MB, three cards, 17/12) is the
 * native turn host (`server/providers/native/turn-host.ts`): a whole Bun
 * runtime spawned per turn by the AI broker, with the card's worktree as cwd,
 * holding the agent loop's module graph while it waits on the model. This bench
 * measures, on this machine, the resident memory of:
 *  A. a bare Bun process (the runtime alone);
 *  B. the real turn host, waiting for its spec on stdin (the resting card);
 *  C. N turn hosts as Workers inside ONE Bun process: the marginal cost per card;
 *  D. one process importing the agent loop once (what an in-process host pays once).
 * RSS from /proc (Linux) or `ps` (macOS); the Mac's footprint differs, the ratios hold.
 *
 *   bun run bench/turn-host-rest-rss.ts [workers=4]
 */
import { join } from "node:path";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const N = Number(process.argv[2] ?? 4);
const ROOT = join(import.meta.dir, "..");
const HOST = join(ROOT, "server/providers/native/turn-host.ts");

async function rssMB(pid: number): Promise<number> {
  const p = Bun.spawn(["ps", "-o", "rss=", "-p", String(pid)], { stdout: "pipe" });
  const kb = Number((await new Response(p.stdout).text()).trim());
  await p.exited;
  return +(kb / 1024).toFixed(1);
}

async function measure(argv: string[], settleMs = 4000): Promise<number> {
  const p = Bun.spawn(argv, { cwd: ROOT, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
  await Bun.sleep(settleMs);
  const mb = await rssMB(p.pid);
  p.kill("SIGKILL");
  await p.exited;
  return mb;
}

const dir = mkdtempSync(join(tmpdir(), "turn-host-bench-"));
const bare = join(dir, "bare.ts");
writeFileSync(bare, "setInterval(() => {}, 1e9);\n");
const importOnce = join(dir, "import-once.ts");
writeFileSync(importOnce, `await import(${JSON.stringify(join(ROOT, "server/providers/native/agent-loop.ts"))});\nsetInterval(() => {}, 1e9);\n`);
const worker = join(dir, "worker.ts");
writeFileSync(worker, `await import(${JSON.stringify(join(ROOT, "server/providers/native/agent-loop.ts"))});\nsetInterval(() => {}, 1e9);\n`);
const workers = join(dir, "workers.ts");
writeFileSync(workers, `const n = Number(process.env.N);\nfor (let i = 0; i < n; i++) new Worker(${JSON.stringify(worker)});\nsetInterval(() => {}, 1e9);\n`);

const A = await measure(["bun", bare]);
const B = await measure(["bun", HOST]);
const D = await measure(["bun", importOnce]);
const C0 = await measure(["bun", workers], 6000); // N=undefined → 0 workers is NaN: guard below
const results: Record<string, number> = { bareBunMB: A, turnHostAtRestMB: B, agentLoopImportedOnceMB: D };
const withN: number[] = [];
for (const n of [1, N]) {
  const p = Bun.spawn(["bun", workers], { cwd: ROOT, env: { ...process.env, N: String(n) }, stdout: "ignore", stderr: "ignore" });
  await Bun.sleep(6000 + n * 500);
  withN.push(await rssMB(p.pid));
  p.kill("SIGKILL"); await p.exited;
}
void C0;
results[`workers1MB`] = withN[0]!;
results[`workers${N}MB`] = withN[1]!;
results.marginalPerWorkerMB = +((withN[1]! - withN[0]!) / (N - 1)).toFixed(1);
console.log(JSON.stringify({ platform: process.platform, bun: Bun.version, ...results }, null, 2));
