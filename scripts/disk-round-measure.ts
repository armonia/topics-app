/**
 * Times a whole round of the disk map and says what it cost (card 1321e62e).
 *
 *   bun scripts/disk-round-measure.ts --base http://127.0.0.1:3000 --data <app data dir>
 *   bun scripts/disk-round-measure.ts --bin <topics-server-rs>
 *
 * With `--base` it asks a server that is already running: nothing else is
 * started. With `--bin` it starts that binary on empty data folders and the real
 * home. Options: `--limit <minutes>` (default 1440), `--rounds <n>` (default 2:
 * the whole one and the one after), `--busy <processes>` that spin meanwhile,
 * `--label <text>`.
 *
 * Measuring removes nothing. A round left running at the limit is stopped.
 */
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { cpus, homedir, tmpdir, totalmem } from "node:os";
import { join, resolve } from "node:path";
import type { DiskFolder, DiskMap } from "../shared/disk-map";

const args = process.argv.slice(2);
const option = (name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  return at < 0 ? undefined : args[at + 1];
};
const label = option("label") ?? "round";
const limitMs = Number(option("limit") ?? 1440) * 60_000;
const rounds = Number(option("rounds") ?? 2);
const busy = Number(option("busy") ?? 0);
const bin = option("bin");

let base = option("base");
let dataDir = option("data");
let server: ChildProcess | undefined;

if (bin) {
  const root = mkdtempSync(join(tmpdir(), "disk-measure-"));
  dataDir = join(root, "app-data");
  for (const dir of ["app-data", "data", "public", "topics-home"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "public/index.html"), "<!doctype html><title>measure</title>\n");
  const port = 20_000 + Math.floor(Math.random() * 10_000);
  base = `http://127.0.0.1:${port}`;
  server = spawn(resolve(bin), [], {
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      HOME: homedir(),
      APP_DATA_DIR: dataDir,
      DATA_DIR: join(root, "data"),
      TOPICS_HOME: join(root, "topics-home"),
      TOPICS_PUBLIC_DIR: join(root, "public"),
      PORT: String(port),
      BUN_PORT: String(port),
      SERVER_HOST: "127.0.0.1",
      NO_TLS: "1",
      TOPICS_RUST_SOLO: "1",
      TOPICS_AUTOMATION_GATE: "off",
      TOPICS_PTY_SOCKET: join(root, "pty.sock"),
      TOPICS_AI_BRIDGE_SOCKET: join(root, "ai.sock"),
      TOPICS_TMUX_SOCKET: join(root, "tmux.sock"),
    },
  });
}
if (!base) throw new Error("give --base <url> or --bin <binary>");

async function api<T>(path: string, method = "GET"): Promise<T> {
  const answer = await fetch(base + path, { method, signal: AbortSignal.timeout(60_000) });
  if (!answer.ok) throw new Error(`${method} ${path}: ${answer.status} ${await answer.text()}`);
  return (await answer.json()) as T;
}

/** CPU seconds and resident megabytes of every process of a round alive now. */
function roundProcesses(): Array<{ cpu: number; mb: number }> {
  try {
    if (process.platform === "win32") {
      const script = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*--disk-round*' -and $_.ProcessId -ne $PID -and $_.Name -notlike '*powershell*' } | ForEach-Object { \"$($_.KernelModeTime + $_.UserModeTime) $($_.PeakWorkingSetSize)\" }";
      const out = execFileSync("powershell", ["-NoProfile", "-Command", script], { encoding: "utf8" });
      // 100 ns units, and kilobytes.
      return out.split("\n").filter((l) => l.trim()).map((line) => {
        const [time, kb] = line.trim().split(/\s+/).map(Number);
        return { cpu: time! / 1e7, mb: kb! / 1024 };
      });
    }
    const out = execFileSync("ps", ["-axww", "-o", "rss=,time=,command="], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
    return out.split("\n").filter((l) => l.includes("--disk-round") && !l.includes("disk-round-measure")).map((line) => {
      const [kb, time] = line.trim().split(/\s+/);
      // [dd-]hh:mm:ss on Linux, mm:ss.cc on macOS.
      const [days, clock] = time!.includes("-") ? time!.split("-") : ["0", time!];
      const cpu = clock!.split(":").reduce((total, part) => total * 60 + Number(part), 0) + Number(days) * 86_400;
      return { cpu, mb: Number(kb) / 1024 };
    });
  } catch {
    return [];
  }
}

function sizeOf(path: string): number {
  try {
    const found = statSync(path);
    return found.isDirectory() ? readdirSync(path).reduce((sum, name) => sum + sizeOf(join(path, name)), 0) : found.size;
  } catch {
    return 0;
  }
}

const GB = 1e9;
const round1 = (n: number) => Math.round(n * 10) / 10;

/** Folders of the catalog read since `since`, out of all the map holds. */
function progress(map: DiskMap, since: number): { read: number; total: number; gb: number } {
  const folders: DiskFolder[] = map.volumes.flatMap((v) => v.uses.flatMap((u) => u.folders));
  const read = folders.filter((f) => Date.parse(f.measuredAt) >= since);
  return { read: read.length, total: folders.length, gb: round1(read.reduce((sum, f) => sum + (f.bytes ?? 0), 0) / GB) };
}

async function oneRound(index: number) {
  const before = (await api<DiskMap>("/api/disk-space/map")).measuredAt;
  const started = Date.now();
  await api("/api/disk-space/map/measure", "POST");
  let cpu = 0;
  let peakMb = 0;
  let polls = 0;
  let paused = 0;
  let heat = 0;
  let map: DiskMap;
  let said = started;
  for (;;) {
    await Bun.sleep(3000);
    for (const one of roundProcesses()) {
      cpu = Math.max(cpu, one.cpu);
      peakMb = Math.max(peakMb, one.mb);
    }
    map = await api<DiskMap>("/api/disk-space/map");
    polls++;
    if (map.paused) paused++;
    heat = Math.max(heat, (await api<{ level?: number }>("/api/machine/heat").catch(() => ({ level: 0 }))).level ?? 0);
    if (!map.measuring) break;
    if (Date.now() - said >= 60_000) {
      said = Date.now();
      console.log(`[${label}] ${Math.round((said - started) / 1000)} s`, JSON.stringify(progress(map, started)), map.paused ? "paused" : "");
    }
    if (Date.now() - started >= limitMs) {
      await api("/api/disk-space/map/stop", "POST");
      break;
    }
  }
  const finished = map.measuredAt !== null && map.measuredAt !== before && Date.parse(map.measuredAt) >= started;
  return {
    round: index,
    finished,
    measuredAt: map.measuredAt,
    seconds: Math.round((Date.now() - started) / 1000),
    pausedShare: polls ? round1((100 * paused) / polls) : 0,
    maxHeat: heat,
    roundCpuSeconds: round1(cpu),
    roundPeakMb: Math.round(peakMb),
    mapJsonMb: round1(sizeOf(join(dataDir ?? "", "disk-map.json")) / 1e6),
    stateMb: round1(sizeOf(join(dataDir ?? "", "disk-round")) / 1e6),
    folders: progress(map, started),
    volumes: map.volumes.map((v) => {
      const sum = v.uses.reduce((total, u) => total + (u.bytes ?? 0), 0);
      return {
        mount: v.mount,
        usedGb: round1(v.usedBytes / GB),
        usesGb: round1(sum / GB),
        unmeasuredGb: round1(v.unmeasuredBytes / GB),
        gapPct: v.usedBytes ? round1((100 * Math.abs(sum + v.unmeasuredBytes - v.usedBytes)) / v.usedBytes) : 0,
        overcountBytes: v.overcountBytes,
        unreadable: v.uses.flatMap((u) => u.folders).filter((f) => f.bytes === null || f.unreadable > 0).length,
      };
    }),
  };
}

const burners: ChildProcess[] = [];
let failed = false;
try {
  for (let i = 0; ; i++) {
    try {
      await api("/api/disk-space/map");
      break;
    } catch (error) {
      if (i > 120) throw error;
      await Bun.sleep(1000);
    }
  }
  for (let i = 0; i < busy; i++) burners.push(spawn(process.execPath, ["-e", "for(;;){}"], { stdio: "ignore" }));
  // The heat ladder needs a few beats before it sees a load.
  if (busy) await Bun.sleep(30_000);
  const machine = `${process.platform} ${cpus().length} cores ${Math.round(totalmem() / GB)} GB, ${busy} spinning`;
  for (let index = 1; index <= rounds; index++) {
    const result = await oneRound(index);
    const line = JSON.stringify({ label, machine, ...result });
    console.log(line);
    // An annotation is what a CI run lets anyone read without its log.
    if (process.env.GITHUB_ACTIONS) console.log(`::notice title=${label} ${index}::${line}`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`${line}\`\n\n`);
    if (!result.finished) {
      failed = true;
      break;
    }
  }
} finally {
  for (const one of burners) one.kill("SIGKILL");
  server?.kill("SIGKILL");
}
process.exit(failed ? 1 : 0);
