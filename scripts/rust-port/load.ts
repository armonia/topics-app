#!/usr/bin/env bun
/**
 * The measured load of the Rust port map: an isolated server with the probe and
 * the CPU profiler on, a synthetic corpus, and the REAL web client in Chromium.
 *
 *   bun run build:client
 *   bun run scripts/rust-port/load.ts [--out openspec/changes/server-on-rust/measured.json] [--no-browser]
 *
 * `--no-browser` leaves out the phases driven by the web client, for a machine
 * that may not launch one: what remains is the server side. The front is the
 * same switch as on a real server (`TOPICS_RUST_FRONT`, `TOPICS_RUST_GATE`,
 * `TOPICS_RUST_SLICES`). A slice answers an `/api` route only with the gate on:
 * with it off the guard sends the request to Bun.
 *
 * Phases, each measured on its own: no client, one idle window, a person moving
 * between chats and the board, file and git reads on this checkout, agent turns streaming (the native runtime against
 * a scripted model API: real server path, fake model), a terminal printing.
 *
 * Linux only (process figures come from /proc). Never point it at a live server:
 * it starts its own, with a home and a database of its own, and removes them.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { chromium, type Page } from "@playwright/test";
import { installFakeAnthropic, startFakeAnthropic, type FakeRound } from "../../tests/e2e/helpers/fake-anthropic-api";

const ROOT = resolve(import.meta.dir, "../..");
const args = process.argv.slice(2);
const outFile = resolve(ROOT, args[args.indexOf("--out") + 1] && args.includes("--out") ? args[args.indexOf("--out") + 1]! : "openspec/changes/server-on-rust/measured.json");
const noBrowser = args.includes("--no-browser");
const IDLE_MS = Number(process.env.RUST_PORT_IDLE_MS ?? 60_000);
const CORPUS = { topics: 60, messagesPerTopic: 20, longChatMessages: 2000, tasks: 500, turns: 4, textPieces: 600, pieceMs: 50 };
const PORT = Number(process.env.RUST_PORT_LOAD_PORT ?? 14600 + (process.pid % 300));
const BASE = `http://127.0.0.1:${PORT}`;
const TICKS_PER_SECOND = 100;

if (!args.includes("--no-browser") && !existsSync(join(ROOT, "public/index.html"))) throw new Error("no built client: run `bun run build:client` first");

const scratch = mkdtempSync(join(tmpdir(), "rust-port-load-"));
const dataDir = join(scratch, "data");
const profileDir = join(scratch, "profile");
const workspace = join(scratch, "workspace");
const probeOut = join(scratch, "probe.json");
for (const dir of [dataDir, profileDir, workspace, join(dataDir, ".home")]) mkdirSync(dir, { recursive: true });
writeFileSync(join(workspace, "notes.txt"), "line of the workspace file\n".repeat(200));

async function api<T = any>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as T;
}

async function inBatches(count: number, size: number, fn: (i: number) => Promise<unknown>): Promise<void> {
  for (let i = 0; i < count; i += size) {
    await Promise.all(Array.from({ length: Math.min(size, count - i) }, (_, j) => fn(i + j)));
  }
}

// --- processes --------------------------------------------------------------

interface Proc { pid: number; ppid: number; cpuS: number; pssMb: number; name: string }

function processes(): Proc[] {
  const out: Proc[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const rollup = readFileSync(`/proc/${entry}/smaps_rollup`, "utf8");
      const cmd = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean);
      out.push({
        pid: Number(entry),
        ppid: Number(fields[1]),
        cpuS: (Number(fields[11]) + Number(fields[12])) / TICKS_PER_SECOND,
        pssMb: Number(/^Pss:\s+(\d+)/m.exec(rollup)?.[1] ?? 0) / 1024,
        name: cmd.slice(0, 4).map((part) => part.split("/").pop()).join(" ").slice(0, 90),
      });
    } catch { /* the process ended while being read */ }
  }
  return out;
}

/** The server and what it spawned, plus its detached daemons (they name the scratch folder or the port). */
function serverTree(serverPid: number): Proc[] {
  const all = processes();
  const mine = new Set([serverPid]);
  for (const p of all) {
    try {
      const env = readFileSync(`/proc/${p.pid}/environ`, "utf8");
      if (env.includes(`DATA_DIR=${dataDir}\0`) && p.pid !== process.pid) mine.add(p.pid);
    } catch { /* not readable */ }
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const p of all) if (mine.has(p.ppid) && !mine.has(p.pid)) { mine.add(p.pid); grew = true; }
  }
  return all.filter((p) => mine.has(p.pid));
}

const readProbe = (): any => JSON.parse(readFileSync(probeOut, "utf8"));

function delta(after: Record<string, any>, before: Record<string, any>): Record<string, { n: number; ms: number; bytes: number }> {
  const out: Record<string, { n: number; ms: number; bytes: number }> = {};
  for (const [key, cell] of Object.entries(after)) {
    const was = before[key] ?? { n: 0, ms: 0, bytes: 0 };
    if (cell.n > was.n) out[key] = { n: cell.n - was.n, ms: Math.round((cell.ms - was.ms) * 10) / 10, bytes: cell.bytes - was.bytes };
  }
  return out;
}

// --- run --------------------------------------------------------------------

const script: FakeRound[] = [
  { text: "Reading the file first.", tools: [{ name: "bash", input: { command: "cat notes.txt; sleep 1" } }] },
  { text: "A long answer about the workspace. ".repeat(600), textPieces: CORPUS.textPieces, pieceMs: CORPUS.pieceMs },
];
const fake = await startFakeAnthropic({ load: script });
installFakeAnthropic(join(dataDir, ".home"), fake.baseUrl);

// Hermetic: an ANTHROPIC_BASE_URL or a token in the caller's environment beats
// the settings file, and the "fake" turns would go to the real API.
const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE)/.test(name)));

const server = spawn("bash", [join(ROOT, "scripts/start-test-server.sh")], {
  cwd: ROOT,
  stdio: ["ignore", "pipe", "pipe"],
  env: {
    ...inherited,
    ANTHROPIC_BASE_URL: fake.baseUrl,
    DATA_DIR: dataDir,
    BUN_PORT: String(PORT),
    PORT: String(PORT),
    // The one phase below that reads as a paired device needs a non-loopback door.
    TOPICS_TEST_SERVER_HOST: "0.0.0.0",
    TOPICS_AUTOMATION_GATE: "off",
    TOPICS_PUBLIC_DIR: join(ROOT, "public"),
    TOPICS_PROBE_OUT: probeOut,
    BUN_OPTIONS: `--preload=${join(ROOT, "scripts/rust-port/probe.ts")} --cpu-prof --cpu-prof-dir=${profileDir}`,
  },
});
let log = "";
server.stdout.on("data", (chunk) => { log += chunk; if (process.env.RUST_PORT_LOG) writeFileSync(process.env.RUST_PORT_LOG, log); });
server.stderr.on("data", (chunk) => { log += chunk; });

const phases: any[] = [];
/** Milliseconds per route as the caller sees them: the probe lives in Bun and misses the front. */
const callerMs: Record<string, number[]> = {};
async function timed(label: string, url: string, headers: Record<string, string> = {}): Promise<void> {
  const from = performance.now();
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`GET ${label}: ${res.status}`);
  await res.arrayBuffer();
  (callerMs[label] ??= []).push(performance.now() - from);
}
const percentile = (values: number[], p: number) => [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)]!;
let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
let finished = false;

async function serverPid(): Promise<number> {
  for (let i = 0; i < 240; i++) {
    try {
      if ((await fetch(`${BASE}/api/topics`)).ok && existsSync(probeOut)) return readProbe().pid;
    } catch { /* not listening yet */ }
    await Bun.sleep(500);
  }
  throw new Error(`server did not answer:\n${log.slice(-3000)}`);
}

try {
  const pid = await serverPid();

  async function phase(name: string, work: () => Promise<unknown>): Promise<void> {
    await Bun.sleep(1500);
    const probe0 = readProbe();
    const tree0 = serverTree(pid);
    const t0 = Date.now();
    let peakMemoryMb = 0;
    const sampler = setInterval(() => { peakMemoryMb = Math.max(peakMemoryMb, serverTree(pid).find((p) => p.pid === pid)?.pssMb ?? 0); }, 1000);
    await work();
    clearInterval(sampler);
    await Bun.sleep(1500);
    const seconds = (Date.now() - t0) / 1000;
    const probe1 = readProbe();
    const tree1 = serverTree(pid);
    phases.push({
      name,
      seconds: Math.round(seconds),
      processes: tree1.map((p) => ({
        name: p.pid === pid ? "server" : p.name,
        pssMb: Math.round(p.pssMb),
        cpuPercent: Math.round(((p.cpuS - (tree0.find((q) => q.pid === p.pid)?.cpuS ?? 0)) / seconds) * 1000) / 10,
      })).sort((a, b) => b.pssMb - a.pssMb),
      serverPeakPssMb: Math.round(peakMemoryMb),
      memory: probe1.memory,
      http: delta(probe1.http, probe0.http),
      wsOut: delta(probe1.wsOut, probe0.wsOut),
      wsIn: delta(probe1.wsIn, probe0.wsIn),
      sql: delta(probe1.sql, probe0.sql),
      timers: delta(probe1.timers, probe0.timers),
    });
    console.log(`phase ${name}: ${Math.round(seconds)} s`);
  }

  // Auto-dispatch off BEFORE any card exists, or the seeded cards would start real agents.
  await api("/api/boards/port-load/settings", { autoDispatch: false, maxAgents: 1 }, "PATCH");
  const topics: Array<{ id: string; name: string; sessionKey: string }> = [];
  await inBatches(CORPUS.topics, 8, async (i) => {
    const name = `Load chat ${String(i).padStart(3, "0")}`;
    const { id } = await api("/api/topics", { name });
    const { topic } = await api(`/api/topics/${id}`);
    topics.push({ id, name, sessionKey: topic.sessionKey });
  });
  topics.sort((a, b) => a.name.localeCompare(b.name));
  const seedMessages = (t: { sessionKey: string }, count: number) => inBatches(count, 16, (i) =>
    api("/api/test/seed-message", { sessionKey: t.sessionKey, role: i % 2 ? "assistant" : "user", content: `Message ${i} of the load. `.repeat(12), sortOrder: i }));
  await seedMessages(topics[0]!, CORPUS.longChatMessages);
  for (const t of topics.slice(1)) await seedMessages(t, CORPUS.messagesPerTopic);
  await inBatches(CORPUS.tasks, 8, (i) =>
    api("/api/boards/port-load/tasks", { text: `Load card ${i}`, description: `Description of card ${i}. `.repeat(60) }));

  await phase("idle, no window", () => Bun.sleep(IDLE_MS));

  let page: Page | null = null;
  if (!noBrowser) {
    browser = await chromium.launch(existsSync("/opt/pw-browsers/chromium") ? { executablePath: "/opt/pw-browsers/chromium" } : {});
    page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await phase("first window load", async () => {
      await page!.goto(BASE, { waitUntil: "load" });
      await page!.waitForTimeout(8000);
      await page!.keyboard.press("Escape");
    });
    await phase("idle, one window", () => Bun.sleep(IDLE_MS));

    await phase("person browsing chats and board", async () => {
      for (let round = 0; round < 3; round++) {
        for (const t of topics.slice(0, 12)) {
          await page!.goto(`${BASE}/?topic=${t.id}`, { waitUntil: "domcontentloaded" }).catch(() => {});
          await page!.waitForTimeout(700);
        }
        for (const path of ["/api/all-boards/tasks", "/api/unread", "/api/topics/previews"]) {
          await page!.evaluate((p) => fetch(p).then((r) => r.text()), path).catch(() => {});
        }
      }
    });
  }

  // From loopback the gate lets the caller through at once: only a paired device
  // on another address makes it read the database. Skipped with no such address.
  const lan = Object.values(networkInterfaces()).flat().find((i) => i?.family === "IPv4" && !i.internal)?.address;
  if (lan) {
    const other = `http://${lan}:${PORT}`;
    const asked = (await (await fetch(`${other}/api/auth/pair/request`, { method: "POST" })).json()) as { requestId: string; claim: string };
    await api("/api/auth/pair/approve", { requestId: asked.requestId });
    const status = await fetch(`${other}/api/auth/pair/status?requestId=${asked.requestId}&claim=${asked.claim}`);
    const cookie = status.headers.getSetCookie()[0]!.split(";")[0]!;
    await phase("paired device reading", async () => {
      for (let round = 0; round < 400; round++) {
        for (const path of ["/api/auth/session", "/api/version", `/api/topics/${topics[0]!.id}`]) {
          await timed(`paired ${path.replace(topics[0]!.id, ":id")}`, other + path, { cookie });
        }
      }
    });
  }

  // A clone of this checkout as the project: a real repository and a real tree, inside the folders the server may read.
  const clone = join(dataDir, ".home/projects/repo");
  execFileSync("git", ["clone", "--quiet", "--local", ROOT, clone]);
  appendFileSync(join(clone, "package.json"), "\n");
  await api("/api/projects", { name: "load repo", path: clone });
  await phase("files and git", async () => {
    const repo = encodeURIComponent(clone);
    for (let round = 0; round < 20; round++) {
      for (const path of [`/api/files?path=${repo}&depth=1`, `/api/git/status?path=${repo}`, `/api/git/branches?path=${repo}`, `/api/git/log?path=${repo}`, `/api/git/diff?path=${repo}&file=package.json`]) {
        await timed(path.split("?")[0]!, BASE + path);
      }
      await Bun.sleep(1000);
    }
  });

  await phase("agent turns streaming", async () => {
    await api("/api/test/native-runtime", { on: true, workspace });
    const streaming = topics.slice(1, 1 + CORPUS.turns);
    for (const t of streaming) await api(`/api/topics/${t.id}`, { provider: "topics" }, "PATCH");
    await page?.goto(`${BASE}/?topic=${streaming[0]!.id}`, { waitUntil: "domcontentloaded" });
    await page?.waitForTimeout(2000);
    await Promise.all(streaming.map(async (t) => {
      const res = await fetch(`${BASE}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionKey: t.sessionKey, messages: [{ role: "user", content: "SCEN:load go" }] }),
      });
      if (!res.ok) throw new Error(`chat: ${res.status} ${await res.text()}`);
      const sse = await res.text();
      // A turn that did not stream its whole answer would measure an idle server.
      if (!sse.includes(`«${CORPUS.textPieces}»`)) throw new Error(`the turn did not stream to the end:\n${sse.slice(-1500)}`);
    }));
    await api("/api/test/native-runtime", { on: false });
  });

  await phase("terminal printing", async () => {
    const created = await api("/api/terminal/sessions", { cwd: workspace, cols: 120, rows: 30 });
    const id = created.id ?? created.session?.id;
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/ws/terminal/${id}`);
    await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
    socket.send("for i in $(seq 1 600); do echo line $i $(head -c 160 /dev/zero | tr '\\0' x); sleep 0.05; done\r");
    await Bun.sleep(35_000);
    socket.close();
  });
  finished = true;
} finally {
  await browser?.close().catch(() => {});
  const tree = serverTree(server.pid!);
  server.kill("SIGTERM");
  await new Promise((done) => { server.once("exit", done); setTimeout(done, 20_000); });
  for (const p of tree) { try { process.kill(p.pid, "SIGKILL"); } catch { /* already gone */ } }
  await fake.close();
}

// --- CPU profile: time per source file --------------------------------------

/** Native work (SQLite, JSON, gzip) is charged to the source file that asked for it, and also listed by name. */
const cpuByFile: Record<string, number> = {};
const cpuByNative: Record<string, number> = {};
let sampledMs = 0;
for (const file of readdirSync(profileDir).filter((f) => f.endsWith(".cpuprofile"))) {
  const profile = JSON.parse(readFileSync(join(profileDir, file), "utf8"));
  // Only the server's profile: children that inherited BUN_OPTIONS have no `server.ts` frame.
  if (!profile.nodes.some((n: any) => n.callFrame.url.endsWith("/server.ts"))) continue;
  const nodes = new Map<number, any>(profile.nodes.map((n: any) => [n.id, n]));
  const parents = new Map<number, number>();
  for (const n of profile.nodes) for (const child of n.children ?? []) parents.set(child, n.id);
  const sourceOf = (id: number): string | null => {
    const path = nodes.get(id).callFrame.url.replace(/^file:\/\//, "");
    return path.startsWith(ROOT) ? relative(ROOT, path).replace(/^node_modules\/((@[^/]+\/)?[^/]+).*/, "node_modules/$1") : null;
  };
  profile.samples.forEach((id: number, i: number) => {
    const { functionName } = nodes.get(id).callFrame;
    if (functionName === "(idle)" || functionName === "(program)") return;
    // Bun writes an idle stretch as one huge delta on the next sample: a sample is worth at most two intervals.
    const ms = Math.min(profile.timeDeltas[i] ?? 0, 2000) / 1000;
    let at: number | undefined = id;
    while (at !== undefined && !sourceOf(at)) at = parents.get(at);
    const key = at === undefined ? "(no source frame)" : sourceOf(at)!;
    if (key.startsWith("scripts/rust-port/")) return;
    if (!sourceOf(id)) {
      const native = functionName || "(anonymous native)";
      cpuByNative[native] = (cpuByNative[native] ?? 0) + ms;
    }
    cpuByFile[key] = (cpuByFile[key] ?? 0) + ms;
    sampledMs += ms;
  });
}
const byWeight = (table: Record<string, number>) =>
  Object.fromEntries(Object.entries(table).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, Math.round(v * 10) / 10]));

if (!finished) {
  console.error(log.slice(-4000));
  process.exit(1);
}
mkdirSync(join(outFile, ".."), { recursive: true });
writeFileSync(outFile, `${JSON.stringify({
  measuredAt: new Date().toISOString(),
  runtime: `bun ${Bun.version} on ${process.platform}/${process.arch}`,
  corpus: CORPUS,
  idleSeconds: IDLE_MS / 1000,
  front: { rustFront: process.env.TOPICS_RUST_FRONT === "1", rustGate: process.env.TOPICS_RUST_GATE === "1", rustSlices: process.env.TOPICS_RUST_SLICES ?? null },
  browser: !noBrowser,
  callerMs: Object.fromEntries(Object.entries(callerMs).map(([route, v]) => [route, { n: v.length, p50: Math.round(percentile(v, 0.5) * 100) / 100, p95: Math.round(percentile(v, 0.95) * 100) / 100 }])),
  phases,
  cpuProfile: {
    sampledBusyMs: Math.round(sampledMs),
    byFile: byWeight(cpuByFile),
    byNativeFunction: byWeight(cpuByNative),
  },
}, null, 1)}\n`);
rmSync(scratch, { recursive: true, force: true });
console.log(`written ${relative(ROOT, outFile)}`);
process.exit(0);
