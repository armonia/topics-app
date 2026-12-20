/**
 * Footprint of the native turn hosts with N agents alive at once.
 *
 *   bun bench/turn-host-pool.ts [agents=20]
 *
 * Starts the real broker and the real `turn-host.ts` (the model is the e2e
 * fake, streaming slowly so every turn is alive while the processes are
 * measured), once with a process per turn and once pooled, and sums the memory
 * of the distinct host processes. Linux: PSS from /proc (shared pages counted
 * once, the closest thing to macOS's `footprint -p`); elsewhere: RSS from `ps`.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const N = Number(process.argv[2]) || 20;
const dataDir = mkdtempSync(join(tmpdir(), "host-pool-bench-data-"));
const home = mkdtempSync(join(tmpdir(), "host-pool-bench-home-"));
process.env.TOPICS_AI_BRIDGE_SOCKET = join(tmpdir(), `host-pool-bench-${process.pid}.sock`);
process.env.TOPICS_DATA_DIR = dataDir;
process.env.TOPICS_AI_BRIDGE = "1";
process.env.HOME = home;
process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
delete process.env.ANTHROPIC_BASE_URL;

const { startFakeAnthropic, installFakeAnthropic } = await import("../tests/e2e/helpers/fake-anthropic-api");
const { runDetachedTurn, brokerIdFor } = await import("../server/providers/native/detached-turn");
const { getAiBridgeClient, __resetAiBridgeClientForTests } = await import("../server/lib/ai-bridge-client");
const { stopOwnAiBridges } = await import("../scripts/stray-ai-bridges");

function memoryKb(pid: number): number {
  try {
    const m = /Pss:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    if (m) return Number(m[1]);
  } catch { /* not Linux */ }
  return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)]).toString().trim()) || 0;
}

const fake = await startFakeAnthropic({ long: [{ textPieces: 40, pieceMs: 500 }] });
const undo = installFakeAnthropic(home, fake.baseUrl);

async function measure(pooled: boolean): Promise<{ hosts: number; mb: number }> {
  if (pooled) delete process.env.TOPICS_NATIVE_HOST_POOL; else process.env.TOPICS_NATIVE_HOST_POOL = "0";
  const keys = Array.from({ length: N }, (_, i) => `topic:bench${pooled ? "p" : "s"}${String(i).padStart(3, "0")}`);
  const noop = { onTextDelta() {}, onToolStart() {}, onToolResult() {}, onDone() {}, onError() {}, onAborted() {} };
  const runs = keys.map((k) => runDetachedTurn({
    v: 1, sessionKey: k, model: "claude-sonnet-5-5", history: [{ role: "user", content: "SCEN:long" }],
    tools: [], mcpTools: [], workspace: "", server: { baseUrl: "https://127.0.0.1:1" },
  }, noop, {}));
  await new Promise((r) => setTimeout(r, 8_000)); // every turn is mid-answer, every host has loaded the loop
  const list = await getAiBridgeClient().list();
  const pids = new Set(keys.map((k) => list.find((x) => x.id === brokerIdFor(k))?.pid).filter((p): p is number => typeof p === "number"));
  const kb = [...pids].reduce((sum, p) => sum + memoryKb(p), 0);
  await Promise.allSettled(runs.map((_, i) => import("../server/providers/native/detached-turn").then((m) => m.abortDetachedTurn(keys[i], "user"))));
  await Promise.allSettled(runs);
  return { hosts: pids.size, mb: kb / 1024 };
}

try {
  const alone = await measure(false);
  const pooled = await measure(true);
  console.log(`agents alive: ${N}`);
  console.log(`process per turn: ${alone.hosts} hosts, ${alone.mb.toFixed(1)} MB (${(alone.mb / alone.hosts).toFixed(1)} MB each)`);
  console.log(`pooled:           ${pooled.hosts} hosts, ${pooled.mb.toFixed(1)} MB`);
  console.log(`reduction: ${(100 * (1 - pooled.mb / alone.mb)).toFixed(0)}%`);
} finally {
  undo();
  await fake.close();
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  for (const d of [dataDir, home]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } }
  process.exit(0);
}
