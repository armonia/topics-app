/**
 * What a card weighs at rest, what N cards weigh in parallel, and what the
 * card resource sampler costs, measured on THIS machine.
 *
 *   bun bench/card-rest-weight.ts [--cards 4] [--samples 20] [--json <file>]
 *
 * 1. REST. A card at rest on the native runtime holds one process: its turn
 *    host (`server/providers/native/turn-host.ts`), a `bun` spawned by the AI
 *    broker with the worktree as cwd, alive for the whole turn (it survives a
 *    server restart, which is why it is a process of its own). Measured: a bare
 *    `bun` idling, and a `bun` that loaded the turn host's module graph and idles.
 *    The difference is the graph, not the turn.
 * 2. PARALLEL. 1..N such hosts at once, each in a worktree of its own: the
 *    machine's memory before and with them, and the sum of their trees.
 * 3. SAMPLER. The real sampler (`services/card-resources.ts`) over those
 *    worktrees, on the real kernel and the shared `ps` table: wall time per
 *    sample, processes read, and the share of one core at a 10 s interval.
 * 4. A CHECK. `ps` of one card before and during a heavy command (a process
 *    holding ~400 MB), and what the sampler reads for the card meanwhile.
 *
 * Nothing here touches a database, a network or the server.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { freemem } from "node:os";
import { join } from "node:path";
import { createCardResourceSampler } from "../server/services/card-resources";
import { processTableSnapshot } from "../server/lib/process-tree";
import { procReader, readNetCounters } from "../server/lib/proc-resources";

const argv = process.argv.slice(2);
const opt = (name: string, dflt: number) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? Number(argv[i + 1]) : dflt;
};
const CARDS = opt("cards", 4);
const SAMPLES = opt("samples", 20);
const jsonAt = argv.indexOf("--json");
const jsonOut = jsonAt >= 0 ? argv[jsonAt + 1] : null;

const root = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "card-rest-weight-"));
const hostGraph = join(import.meta.dir, "..", "server", "providers", "native", "turn-host.ts");
const idleScript = join(root, "idle.ts");
const hostScript = join(root, "host.ts");
writeFileSync(idleScript, "setInterval(() => {}, 1 << 30);\n");
writeFileSync(hostScript, `await import(${JSON.stringify(hostGraph)});\nBun.gc(true);\nsetInterval(() => {}, 1 << 30);\n`);
const hogScript = join(root, "hog.ts");
writeFileSync(hogScript, "const keep = []; for (let i = 0; i < 400; i++) keep.push(new Uint8Array(1 << 20).fill(1)); setInterval(() => keep.length, 1 << 30);\n");

const reader = procReader();
const memMB = (pid: number) => Math.round(((reader.read(pid).memKB ?? 0) / 1024) * 10) / 10;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const children: { kill: () => void }[] = [];
const spawnIn = (cwd: string, script: string) => {
  const p = Bun.spawn([process.execPath, script], { cwd, stdout: "ignore", stderr: "ignore" });
  children.push(p);
  return p;
};
const ps = (pids: number[]) => {
  const out = Bun.spawnSync(["ps", "-o", "pid=,ppid=,rss=,comm=", "-p", pids.join(",")]).stdout.toString().trim();
  return out.split("\n").map((l) => l.trim()).filter(Boolean);
};

async function main() {
  const result: Record<string, unknown> = { platform: process.platform, reader: reader.platform, bun: Bun.version };

  // 1. Rest.
  const bare = spawnIn(root, idleScript);
  const one = spawnIn(root, hostScript);
  await sleep(5000);
  result.rest = { bareBunMB: memMB(bare.pid), turnHostGraphMB: memMB(one.pid) };
  bare.kill(); one.kill();
  await sleep(500);

  // 2. Parallel, each in its own worktree.
  const worktrees = Array.from({ length: CARDS }, (_, i) => {
    const dir = join(root, `wt-${i}`);
    Bun.spawnSync(["mkdir", "-p", dir]);
    return { absPath: dir, taskId: `card-${i}` };
  });
  const freeBeforeMB = Math.round(freemem() / 1e6);
  const hosts = [];
  const parallel: { cards: number; sumMB: number; freeDropMB: number }[] = [];
  for (const wt of worktrees) {
    hosts.push(spawnIn(wt.absPath, hostScript));
    await sleep(4000);
    parallel.push({ cards: hosts.length, sumMB: Math.round(hosts.reduce((s, h) => s + memMB(h.pid), 0)), freeDropMB: freeBeforeMB - Math.round(freemem() / 1e6) });
  }
  result.parallel = parallel;

  // 3. The sampler on the real kernel.
  const sampler = createCardResourceSampler({ table: processTableSnapshot, reader, worktrees: () => worktrees, net: readNetCounters, selfPid: process.pid });
  let last = await sampler.sample();
  for (let i = 1; i < SAMPLES; i++) { await sleep(250); last = await sampler.sample(); }
  result.sampler = { ...last.cost, cardsSeen: last.cards.length, perCardMB: last.cards.map((c) => c.memMB) };

  // 4. A heavy command in card-0: ps before and during.
  const card0 = worktrees[0]!;
  const before = ps([hosts[0]!.pid]);
  const hog = spawnIn(card0.absPath, hogScript);
  await sleep(3000);
  const during = ps([hosts[0]!.pid, hog.pid]);
  await sleep(1000);
  const reading = (await sampler.sample()).cards.find((c) => c.taskId === card0.taskId) ?? null;
  result.check = { psBefore: before, psDuring: during, samplerDuring: reading };
  return result;
}

try {
  const r = await main();
  console.log(JSON.stringify(r, null, 2));
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify(r, null, 2) + "\n");
} finally {
  for (const c of children) { try { c.kill(); } catch { /* already gone */ } }
  rmSync(root, { recursive: true, force: true });
}
