import os from "os";
import { existsSync, statSync, readFileSync } from "fs";
import { join } from "path";
import net from "net";
import type { AppContext, RouteHandler } from "../types";
import { readAvailableMemoryMbOffLoop } from "../lib/available-memory";
import { buildNodeVersionReport } from "../lib/node-version-report";
import { nodeWorktreeDiskRoots } from "../services/worktree-root";
import { getFleetUsage } from "../../scripts/lib/usage/fleet-usage";
import { machineSharesNow } from "../services/dispatch-capacity";
import { serverSpawnCounts } from "../../scripts/lib/bridge/spawn-metrics";
import { nativeGitStatusSnapshot } from "../lib/native-git-status";
import { nativeFileTreeSnapshot } from "../lib/native-file-tree";
import { unknownPricedModels } from "../../scripts/lib/usage/pricing";
import { getProvider } from "../providers";
import { detectAgents } from "../lib/detect-agents";
import { computePresenceCounts } from "../services/profile-stats";
import { countBusyAgentTerminals, getPtyBridgeRuntimeStatus } from "./terminal";
import { getRustFrontState, rustFrontHealth } from "../lib/rust-front";
import { inspectHealth, ProbeTimeoutError, type HealthProbes, type HealthReading } from "../../shared/system-health";
import { registeredFleetSocketPath } from "../../scripts/lib/usage/fleet-usage";
import { fileWatcherLastError, watchedProjectPaths } from "../file-watcher";
import { browserEngineIsRunning, browserEngineLastLaunchFailure } from "../browser-engine-registry";
import { resolveDataDir } from "../../scripts/lib/state/data-dir";
import { databaseFilePath } from "../../scripts/lib/db/db";
import { claudeLoginSource } from "../providers/native/login-source";
import { createMachineReadoutRoute } from "./machine-readout";
import { createScreenDataRoute, createScreenSessionsRoute } from "./screen";
import { SCREEN_DATA_PATH, SCREEN_SESSIONS_PATH } from "../lib/screen-scope";
import { createCpuBusyReader } from "../lib/cpu-busy";
import { createStaleCache } from "../lib/stale-cache";

/** One reader per process: its delta spans the primary's heartbeat probes. */
const readNodeCpuBusy = createCpuBusyReader();

const SERVER_START_TIME = Date.now();

// Live app version, read FRESH from the root package.json (mtime-cached so we
// don't re-parse on every poll). The client's baked `__APP_VERSION__` is
// frozen at `vite build --watch` start — after a version bump it lies until the
// build-watch is kickstarted. This endpoint is the runtime source of truth: the
// server process re-reads the file whenever it changes on disk, so the version
// chip reflects the current package.json the moment it's bumped.
const PKG_PATH = join(import.meta.dir, "..", "..", "package.json");
let _pkgCache: { mtimeMs: number; version: string } | null = null;

function probeBridgeSocket(socketPath: string): Promise<{ state: "ok"; reason: "socket-ready" }> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(socketPath);
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new ProbeTimeoutError(200));
    }, 200);
    socket.once("connect", () => {
      clearTimeout(timeout);
      socket.destroy();
      resolve({ state: "ok", reason: "socket-ready" });
    });
    socket.once("error", (error) => {
      clearTimeout(timeout);
      socket.destroy();
      reject(new Error(error.message));
    });
  });
}

let ptyBridgeHealthSocketOverride: string | null = null;

export function _setPtyBridgeHealthSocketForTest(socketPath: string | null): void {
  ptyBridgeHealthSocketOverride = socketPath;
}

/**
 * The version BAKED at compile time, for the packaged build.
 *
 * `import.meta.dir` inside a `bun build --compile` binary points at a virtual
 * path, and next to it there is no `package.json` at all: on a machine where the
 * user simply INSTALLED Topics, the read below always threw and this endpoint
 * answered `0.0.0`. That is what the version chip in the sidebar showed —
 * reported 2026-08-26 on the Windows build, and it was never Windows-specific:
 * any installed build, on any system, read the same.
 *
 * The build script passes the real number in (`scripts/build-server-sidecar.sh`);
 * in a checkout the variable is absent and the file on disk stays the source of
 * truth, which is what dev wants — it re-reads on every bump without recompiling.
 */
const BAKED_VERSION = (process.env.TOPICS_APP_VERSION || "").trim();

/** Fixed number for screenshot tests (see client/vite.config.ts); unset in production. */
const PINNED_VERSION = (process.env.TOPICS_PINNED_APP_VERSION || "").trim();

function readAppVersion(): string {
  if (PINNED_VERSION) return PINNED_VERSION;
  try {
    const mtimeMs = statSync(PKG_PATH).mtimeMs;
    if (_pkgCache && _pkgCache.mtimeMs === mtimeMs) return _pkgCache.version;
    const version = (JSON.parse(readFileSync(PKG_PATH, "utf8")).version as string) || "0.0.0";
    _pkgCache = { mtimeMs, version };
    return version;
  } catch {
    // The file is unreadable: in a packaged build it is not there at all. The
    // baked number is the answer, and `0.0.0` only when there is genuinely
    // nothing to say — never as the shrug it used to be.
    return _pkgCache?.version ?? (BAKED_VERSION || "0.0.0");
  }
}

type GatewayStatus = "online" | "offline" | "timeout" | "connection_refused" | "server_error" | "auth_error";

interface GatewayHealthResult {
  status: GatewayStatus;
  online: boolean;
  latencyMs: number;
  httpStatus?: number;
}

interface CronJobsStatus {
  enabled: number;
  disabled: number;
  total: number;
  nextRun?: string;
}

interface SessionsStatus {
  total: number;
  byType: Record<string, number>;
}

export function createStatusRouter(ctx: AppContext): RouteHandler {
  const { json, wsClients, activeStreams, db } = ctx;
  // The summary is polled every few seconds: a 2 s old count is still the present.
  const presence = createStaleCache({
    ttlMs: 2_000, timeoutMs: 10_000, firstWaitMs: 1_500,
    load: () => computePresenceCounts(
      db,
      activeStreams.size + countBusyAgentTerminals(),
      ctx.externalSessionsCount?.() ?? 0,
      ctx.externalSessionsWorking?.() ?? 0,
    ),
  });
  const machineReadout = createMachineReadoutRoute(ctx);
  const screenData = createScreenDataRoute(machineReadout);
  const screenSessions = createScreenSessionsRoute(ctx, machineReadout);

  // Topic counts come straight from indexed COUNT(*) queries — this endpoint is
  // polled by the status bar, so it must not pay a full loadTopics() table-scan
  // + 5 relation joins just to report two numbers.
  const topicCountStmt = db.prepare(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN archived = 1 THEN 0 ELSE 1 END) AS active FROM topics`
  );

  // Cached state
  let lastGatewayCheck: (GatewayHealthResult & { checkedAt: string }) | null = null;
  // Read when someone asks and at most every 10 minutes: one `security` call
  // (attributes only, ~30 ms) per reader, never a timer with nobody reading it.
  let claudeLogin: { source: "keychain" | "file" | null; expiresAt: number } = { source: null, expiresAt: 0 };
  const currentClaudeLogin = () => {
    if (claudeLogin.expiresAt <= Date.now()) claudeLogin = { source: claudeLoginSource(), expiresAt: Date.now() + 10 * 60_000 };
    return claudeLogin.source;
  };

  const healthProbes: HealthProbes = {
    server: () => ({ state: "ok", reason: "ready", params: { seconds: Math.floor((Date.now() - SERVER_START_TIME) / 1000) } }),
    "pty-bridge": () => {
      const socket = ptyBridgeHealthSocketOverride ?? registeredFleetSocketPath("pty-bridge");
      // A missing socket is a known state with its own words and remedy, not a probe that broke.
      if (!socket || !existsSync(socket)) return { state: "error", reason: "socket-missing", params: { path: socket ?? "" } };
      return probeBridgeSocket(socket);
    },
    "ai-bridge": () => {
      const socket = registeredFleetSocketPath("ai-bridge");
      if (!socket) return { state: "off", reason: "not-configured" };
      if (!existsSync(socket)) return { state: "error", reason: "socket-missing", params: { path: socket } };
      return probeBridgeSocket(socket);
    },
    "browser-engines": () => {
      const failure = browserEngineLastLaunchFailure();
      if (failure) return { state: "error", reason: "browser-launch-failed", params: failure, lastError: failure };
      if (!browserEngineIsRunning()) return { state: "off", reason: "browser-never-started" };
      return { state: "ok", reason: "browser-running" };
    },
    relay: () => {
      const config = ctx.relayConfig?.();
      if (!config?.baseUrl) return { state: "off", reason: "not-configured" };
      if (!ctx.relayConnected?.()) return { state: "warn", reason: "not-connected" };
      return { state: "ok", reason: "connected" };
    },
    watcher: (): HealthReading => {
      const lastError = fileWatcherLastError();
      if (lastError) return { state: "error", reason: "watcher-failed", params: { project: lastError.projectPath, message: lastError.message }, lastError };
      return { state: "ok", reason: "watching", params: { projects: watchedProjectPaths().length } };
    },
    "claude-cli": () => {
      const claude = detectAgents().find((agent) => agent.id === "claude-code");
      if (!claude?.installed) return { state: "off", reason: "not-installed" };
      const source = currentClaudeLogin();
      if (!source) return { state: "error", reason: "login-missing" };
      return { state: "ok", reason: source === "keychain" ? "login-found-keychain" : "login-found-file" };
    },
    database: () => {
      const path = databaseFilePath(resolveDataDir(ctx.STATE_DIR));
      const size = statSync(path).size;
      return { state: "ok", reason: "database-readable", params: { sizeKb: Math.ceil(size / 1024) } };
    },
  };

  // The default provider's state: it answers «connected» and nothing more, there is
  // no HTTP gateway left to probe.
  async function checkGatewayHealth(): Promise<GatewayHealthResult> {
    const provider = getProvider();
    return {
      status: provider.connected ? "online" : "offline",
      online: provider.connected,
      latencyMs: 0,
    };
  }

  // Periodic background checks (every 30s)
  async function runBackgroundChecks() {
    try {
      const health = await checkGatewayHealth();
      lastGatewayCheck = { ...health, checkedAt: new Date().toISOString() };
    } catch {
      // Update checkedAt even on failure so the status bar shows freshness
      lastGatewayCheck = { status: "offline", online: false, latencyMs: 0, checkedAt: new Date().toISOString() };
    }
  }

  // Capture the interval id and unref it so the timer never keeps the
  // process alive on its own (avoids a leaked timer that polls forever,
  // whatever the provider).
  const backgroundCheckTimer = setInterval(runBackgroundChecks, 30000);
  if (typeof backgroundCheckTimer.unref === "function") backgroundCheckTimer.unref();
  runBackgroundChecks();

  const probesNow = (): HealthProbes => {
    const row = db.prepare("SELECT value FROM ui_state WHERE key = ?").get("settings") as { value?: string } | null;
    const front = rustFrontHealth(process.env, row?.value);
    return front ? { ...healthProbes, "rust-front": () => front } : healthProbes;
  };

  return async function statusRouter(_req: Request, _url: URL, pathname: string, method: string): Promise<Response | null> {

    if (method === "GET" && pathname === "/api/system/health") {
      return json({ checkedAt: new Date().toISOString(), subsystems: await inspectHealth(probesNow()) });
    }

    // Runtime app version — read fresh from package.json (mtime-cached). The
    // version chip fetches this so a post-bump build no longer needs the
    // build-watch kickstart to stop showing the old number. no-store so no
    // layer (WKWebView HTTP cache included) serves a stale version.
    // `worktreeStandard: 1` tells a primary this server speaks the worktree routes
    // (`routes/nodes-worktrees.ts`); a node without it is skipped, never asked.
    if (method === "GET" && pathname === "/api/version") {
      // The body and why its disk figure is the worktree volume: `lib/node-version-report.ts`.
      const report = buildNodeVersionReport({
        version: readAppVersion(),
        hostname: os.hostname(),
        freeMemoryMb: await readAvailableMemoryMbOffLoop(),
        cpuBusyPercent: await readNodeCpuBusy(),
        diskRoots: nodeWorktreeDiskRoots(ctx),
      });
      return new Response(JSON.stringify(report), {
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }

    /**
     * IL RIEPILOGO, in quattro numeri e niente altro.
     *
     * Perché non è un campo di `/api/system/status`: quella rotta, per
     * rispondere, fa una scansione `ps` dell'intera flotta e interroga le porte
     * in ascolto, quindi la barra la interroga ogni 60 secondi. Un riepilogo
     * che dice «3 al lavoro» un minuto dopo che hanno finito non è un
     * riepilogo. Qui ci sono tre COUNT indicizzati e una lettura di due mappe
     * in memoria: si può chiedere ogni pochi secondi senza pagare niente.
     *
     * These are the SAME numbers the Discord profile gets
     * (`computePresenceCounts`, one call for both surfaces). The user card
     * takes the open chats, the tasks and the project from here; its number
     * at work is its badge's, counted from the agent rows its menu lists
     * (BGVIS-03), because this `workingSessions` leaves a chat waiting on
     * background work out by construction.
     */
    if (method === "GET" && pathname === "/api/system/presence") {
      // Served from the last count and refreshed behind (median 940 ms measured when computed inline).
      const r = await presence.get("all");
      return json({ ...r.value, ...(r.stale ? { stale: true, ageMs: r.ageMs } : {}) });
    }

    // The load screen's process list and sleep countdown, of this machine or of a paired node.
    if (method === "GET" && pathname === "/api/system/machine-readout") {
      return machineReadout(_url);
    }

    // What the load screen draws: the slow data and the live sessions, the only routes a device paired as a screen may read.
    if (method === "GET" && pathname === SCREEN_DATA_PATH) {
      return screenData(_url);
    }
    if (method === "GET" && pathname === SCREEN_SESSIONS_PATH) {
      return screenSessions(_url);
    }

    /**
     * WHICH AGENTS ARE ACTUALLY INSTALLED on this machine.
     *
     * Topics runs the CLIs the user already has. Nothing asked this before
     * trying, so a missing agent produced a tab that opened and stayed empty —
     * on Windows without even a "command not found" to read, because the process
     * never started (reported 2026-08-26: "it opens Claude Code as a tab, but
     * nothing actually opens").
     *
     * Read-only and cheap: `Bun.which` plus a handful of `existsSync` on known
     * install locations. No spawn, no install, nothing touched.
     */
    if (method === "GET" && pathname === "/api/system/agents") {
      return json({ agents: detectAgents() });
    }

    if (method === "GET" && pathname === "/api/system/status") {
      const gateway = lastGatewayCheck || { status: "offline" as GatewayStatus, online: false, latencyMs: 0, checkedAt: null };

      const uptimeMs = Date.now() - SERVER_START_TIME;
      const memUsage = process.memoryUsage();

      // PC-level CPU pressure. loadavg() is the OS run-queue length averaged
      // over 1/5/15 min; dividing by core count gives a rough "how busy is the
      // whole machine" percent. This is the signal that distinguishes "the PC
      // is saturated (everything is slow)" from "Topics' renderer is the
      // bottleneck" (which the Electron per-process metrics answer instead).
      // On Windows loadavg() is always [0,0,0] — we surface that as null so the
      // client hides the row rather than showing a fake 0%.
      const cores = os.cpus().length || 1;
      const [load1, load5, load15] = os.loadavg();
      const loadSupported = load1 > 0 || load5 > 0 || load15 > 0;

      const topicCounts = topicCountStmt.get() as { total: number; active: number | null };
      const totalTopicsCount = topicCounts.total ?? 0;
      const activeTopicsCount = topicCounts.active ?? 0;

      const streamKeys = Array.from(activeStreams.keys());
      const browserWs = ctx.browserWsCounts?.() ?? { contexts: 0, sockets: 0 };

      // Everything the SERVER side really costs: this process plus the detached
      // sidecars and their trees (the `claude` CLIs, MCP servers and headless
      // Chromes under the pty-bridge). `memoryMB` above is this process alone,
      // and it is NOT small: measured 2026-09-07 on a server up for hours under
      // a working fleet, 564 MB of `phys_footprint` with 384 MB of it already
      // compressed by the kernel, against ~5 GB for the fleet it drives. The
      // "~87 MB" this comment claimed until then was off by 6x and made the
      // server look like a rounding error next to its own sidecars, which is
      // exactly the reading that kept a memory question from being asked.
      let fleet: Awaited<ReturnType<typeof getFleetUsage>> | null = null;
      try {
        fleet = await getFleetUsage();
      } catch { /* fleet usage is optional: memory falls back to process RSS (see fleet?.supported below) */ }

      // How busy the whole Mac is, as the two percentages the one number on
      // the status dot is made of (`machineBusyPct` on the client). The same
      // probes as the board's capacity reading, so the dot and the board
      // cannot tell two different stories about the same machine.
      let machine: ReturnType<typeof machineSharesNow> = { machineCpuPct: null, machineMemPct: null };
      try { machine = machineSharesNow(); } catch { /* not measured, never zero */ }

      return json({
        timestamp: new Date().toISOString(),
        machine,
        gateway: {
          online: gateway.online,
          status: gateway.status,
          latencyMs: gateway.latencyMs,
          httpStatus: "httpStatus" in gateway ? gateway.httpStatus : undefined,
          lastCheckedAt: gateway.checkedAt,
        },
        server: {
          uptimeMs,
          startedAt: new Date(SERVER_START_TIME).toISOString(),
          // Use phys_footprint for the server process when fleet data is available
          // (fleet.roots contains a 'server' root measured with proc_pid_rusage).
          // Fall back to process.memoryUsage().rss only when fleet is absent.
          // This aligns the metric with the shell side (both use phys_footprint).
          memoryMB: fleet?.supported
            ? (fleet.roots.find(r => r.kind === "server")?.memoryMB ?? Math.round(memUsage.rss / 1024 / 1024))
            : Math.round(memUsage.rss / 1024 / 1024),
          heapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024),
          heapTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
          // The whole server-side fleet (this process + sidecar trees), summed
          // using phys_footprint (same metric as the shell side). Absent where
          // ps is not usable (Windows). scriptsMB is the third axis: agent-
          // launched work excluded from the server total, shown separately.
          fleet: fleet && fleet.supported ? fleet : undefined,
          // Dev bundle hot-delivery is ON (topics-dev.json in STATE_DIR): open
          // windows self-reload on each rebuild. Drives the quiet "auto-update"
          // status-bar badge — works in the prod-minified bundle (unlike the
          // Vite-only `import.meta.env.DEV` badge). See startDevBundleReload.
          devReload: existsSync(join(ctx.STATE_DIR, "topics-dev.json")),
          // I modelli visti girare e NON presenti nella tabella prezzi. I loro
          // turni vengono contati a costo zero, che e' indistinguibile da «non
          // e' costato niente»: e' lo stesso guasto che teneva ogni Opus
          // tariffato al triplo senza che nessuno se ne accorgesse, e l'unico
          // modo perche' si veda e' che qualcosa lo DICA. Vuoto = tutto
          // tariffato.
          unpricedModels: unknownPricedModels(),
          ptyBridge: getPtyBridgeRuntimeStatus(),
          rustFront: getRustFrontState(),
        },
        cpu: {
          cores,
          loadAvg1: Math.round(load1 * 100) / 100,
          loadAvg5: Math.round(load5 * 100) / 100,
          loadAvg15: Math.round(load15 * 100) / 100,
          loadPercent: loadSupported ? Math.round((load1 / cores) * 100) : null,
        },
        connections: {
          wsClients: wsClients.size,
          // The `/ws/browser/:contextId` registry, which `wsClients` does not
          // contain (browser sockets are kept out of it on purpose). Absent in
          // a reduced context: 0, not a made-up number.
          browserWsContexts: browserWs.contexts,
          browserWsSockets: browserWs.sockets,
          activeStreams: activeStreams.size,
          streamKeys,
        },
        topics: {
          activeCount: activeTopicsCount,
          totalCount: totalTopicsCount,
        },
        // Scheduled jobs live in the Automations panel (`/api/cron`):
        // here they stay zero for the response shape.
        cronJobs: { enabled: 0, disabled: 0, total: 0 } satisfies CronJobsStatus,
        sessions: { total: 0, byType: {} } satisfies SessionsStatus,
        processSpawns: serverSpawnCounts(),
        nativeGit: nativeGitStatusSnapshot(),
        nativeFileTree: nativeFileTreeSnapshot(),
      });
    }

    return null;
  };
}
