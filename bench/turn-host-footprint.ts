/**
 * Bun host against Rust host, N text-only agents alive at once (card 735db2e7).
 *
 *   cargo build --release --manifest-path native/turn-host/Cargo.toml
 *   bun bench/turn-host-footprint.ts [agents=200] [tools]
 *
 * With `tools` each agent first runs a tool round (a `write_file`, which the
 * Rust host runs for real) and only then streams its long answer, so the host
 * has loaded the tool loop before it is sampled.
 *
 * Same broker, same pool share (`TOPICS_NATIVE_HOST_POOL_MAX`), same scripted
 * API and the same turns; only the host binary changes (none found = Bun). Sums the memory of
 * the distinct host processes (Linux: PSS from /proc, shared pages counted once;
 * macOS: phys_footprint from `footprint -p`, RSS only if that fails, and then
 * the output says so; elsewhere RSS from `ps`) and
 * their CPU time (utime+stime from /proc on Linux, `ps -o time` elsewhere).
 */
import { mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const N = Number(process.argv[2]) || 200;
const WITH_TOOLS = process.argv.includes("tools");
const dataDir = mkdtempSync(join(tmpdir(), "host-pool-bench-data-"));
const home = mkdtempSync(join(tmpdir(), "host-pool-bench-home-"));
process.env.TOPICS_AI_BRIDGE_SOCKET = join(tmpdir(), `host-pool-bench-${process.pid}.sock`);
process.env.TOPICS_DATA_DIR = dataDir;
process.env.TOPICS_AI_BRIDGE = "1";
process.env.HOME = home;
// `topicsHome` falls back to `os.homedir()`, which ignores HOME on macOS: a
// machine's own `hooks.json` there would keep every turn on the Bun host.
process.env.TOPICS_HOME = join(home, ".topics");
process.env.TOPICS_CREDENTIALS_KEYCHAIN = "0";
delete process.env.ANTHROPIC_BASE_URL;

const { startFakeAnthropic, installFakeAnthropic } = await import("../tests/e2e/helpers/fake-anthropic-api");
const { runDetachedTurn, brokerIdFor } = await import("../server/providers/native/detached-turn");
const { getAiBridgeClient, __resetAiBridgeClientForTests } = await import("../server/lib/ai-bridge-client");
const { stopOwnAiBridges } = await import("../scripts/stray-ai-bridges");

/** Parses the headline of `footprint -p <pid>`: "name [pid]: 64-bit    Footprint: 1824 KB (...)". Returns KB or null. */
export function parseFootprintKb(out: string): number | null {
  const m = /Footprint:\s+([\d.,]+)\s*(bytes|B|KB|MB|GB)\b/.exec(out);
  if (!m) return null;
  const v = Number(m[1].replace(",", "."));
  const unit = { bytes: 1 / 1024, B: 1 / 1024, KB: 1, MB: 1024, GB: 1024 * 1024 }[m[2] as "KB"];
  return Number.isFinite(v) ? v * unit : null;
}

/** What the memory column means, printed with the result so nobody reads RSS as footprint. */
let memoryLabel = "RSS";
let footprintWarned = false;

function memoryKb(pid: number): number {
  try {
    const m = /Pss:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"));
    if (m) { memoryLabel = "PSS"; return Number(m[1]); }
  } catch { /* not Linux */ }
  if (process.platform === "darwin") {
    try {
      const kb = parseFootprintKb(execFileSync("/usr/bin/footprint", ["-p", String(pid)], { stdio: ["ignore", "pipe", "ignore"] }).toString());
      if (kb !== null) { memoryLabel = "phys_footprint"; return kb; }
      if (!footprintWarned) { footprintWarned = true; console.log("WARNING: `footprint` output not parsable, falling back to RSS (NOT phys_footprint)"); }
    } catch {
      if (!footprintWarned) { footprintWarned = true; console.log("WARNING: `footprint` missing or failed, falling back to RSS (NOT phys_footprint)"); }
    }
  }
  return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)]).toString().trim()) || 0;
}

const { CODING_TOOLS } = await import("../server/providers/native/tools");
const fileTools = CODING_TOOLS.filter((t) => ["read_file", "write_file", "edit_file"].includes(t.name));
const workspace = mkdtempSync(join(tmpdir(), "host-pool-bench-ws-"));
const fake = await startFakeAnthropic({
  long: [{ textPieces: 40, pieceMs: 500 }],
  longtools: [
    { text: "writing", tools: [{ name: "write_file", input: { path: "bench.txt", content: "bench" } }] },
    { textPieces: 40, pieceMs: 500 },
  ],
});
const undo = installFakeAnthropic(home, fake.baseUrl);

function cpuTicks(pid: number): number {
  try {
    const f = readFileSync(`/proc/${pid}/stat`, "utf8");
    const rest = f.slice(f.lastIndexOf(")") + 2).split(" ");
    return Number(rest[11]) + Number(rest[12]); // utime + stime, in ticks (100 per second)
  } catch { /* not Linux */ }
  // Elsewhere `ps` gives the cumulative CPU time as [[dd-]hh:]mm:ss[.cc].
  try {
    const t = execFileSync("ps", ["-o", "time=", "-p", String(pid)]).toString().trim();
    const [days, clock] = t.includes("-") ? t.split("-") : ["0", t];
    const secs = clock!.split(":").reduce((acc, part) => acc * 60 + Number(part), 0) + Number(days) * 86_400;
    return Number.isFinite(secs) ? secs * 100 : 0;
  } catch { return 0; }
}

function processName(pid: number): string {
  try { return readlinkSync(`/proc/${pid}/exe`).split("/").pop() ?? "?"; } catch { /* not Linux */ }
  try { return execFileSync("ps", ["-o", "comm=", "-p", String(pid)]).toString().trim().split("/").pop() || "?"; } catch { return "?"; }
}

async function measure(host: "bun" | "rust"): Promise<{ hosts: number; mb: number; cpuS: number; kinds: string; alive: number; served: number }> {
  delete process.env.TOPICS_NATIVE_HOST_POOL;
  // Bun runs a turn only when no Rust binary is found: point at one that does not exist.
  process.env.TOPICS_NATIVE_HOST_BIN = host === "bun" ? join(tmpdir(), "no-turn-host-binary") : "";
  const keys = Array.from({ length: N }, (_, i) => `topic:bench${host}${String(i).padStart(3, "0")}`);
  const noop = { onTextDelta() {}, onToolStart() {}, onToolResult() {}, onDone() {}, onError() {}, onAborted() {} };
  let settled = 0;
  const requestsBefore = fake.requests.length;
  const runs = keys.map((k) => runDetachedTurn({
    v: 1, sessionKey: k, model: "claude-sonnet-5-5", history: [{ role: "user", content: `SCEN:${WITH_TOOLS ? "longtools" : "long"}` }],
    tools: WITH_TOOLS ? fileTools : [], mcpTools: [], workspace: WITH_TOOLS ? workspace : "", server: { baseUrl: "https://127.0.0.1:1" },
  }, noop, {}).finally(() => { settled++; }));
  await new Promise((r) => setTimeout(r, 15_000)); // every turn is mid-answer, every host has loaded what it loads
  const list = await getAiBridgeClient().list();
  const pids = new Set(keys.map((k) => list.find((x) => x.id === brokerIdFor(k))?.pid).filter((p): p is number => typeof p === "number"));
  const kb = [...pids].reduce((sum, p) => sum + memoryKb(p), 0);
  const ticks = [...pids].reduce((sum, p) => sum + cpuTicks(p), 0);
  const kinds = new Set([...pids].map(processName));
  if (host === "rust" && ![...kinds].includes("turn-host")) console.log(`WARNING: the rust run is served by ${[...kinds].join(",")}, not turn-host: hostChoice kept it on Bun`);
  const result = { hosts: pids.size, mb: kb / 1024, cpuS: ticks / 100, kinds: [...kinds].join(","), alive: N - settled, served: fake.requests.length - requestsBefore };
  await Promise.allSettled(runs.map((_, i) => import("../server/providers/native/detached-turn").then((m) => m.abortDetachedTurn(keys[i], "user"))));
  await Promise.allSettled(runs);
  return result;
}

try {
  const bun = await measure("bun");
  const rust = await measure("rust");
  console.log(`agents alive: ${N}${WITH_TOOLS ? " (each ran a tool round first)" : ""}`);
  console.log(`bun:  ${bun.hosts} hosts (${bun.kinds}), ${bun.mb.toFixed(1)} MB total [${memoryLabel}], ${(bun.mb / bun.hosts).toFixed(1)} MB each, ${bun.cpuS.toFixed(2)} s CPU, ${bun.alive}/${N} turns still streaming, ${bun.served} API requests`);
  console.log(`rust: ${rust.hosts} hosts (${rust.kinds}), ${rust.mb.toFixed(1)} MB total [${memoryLabel}], ${(rust.mb / rust.hosts).toFixed(1)} MB each, ${rust.cpuS.toFixed(2)} s CPU, ${rust.alive}/${N} turns still streaming, ${rust.served} API requests`);
  console.log(`reduction: ${(100 * (1 - rust.mb / bun.mb)).toFixed(0)}% memory [${memoryLabel}] (${(bun.mb / rust.mb).toFixed(1)}x)`);
} finally {
  undo();
  await fake.close();
  __resetAiBridgeClientForTests();
  await stopOwnAiBridges();
  for (const d of [dataDir, home, workspace]) { try { rmSync(d, { recursive: true, force: true }); } catch { /* gone */ } }
  process.exit(0);
}
