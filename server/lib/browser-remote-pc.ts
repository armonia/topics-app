/**
 * The agents' headless Chromium runs on the Windows PC, not on the Mac.
 *
 * WHY (04/12): on the Mac it held 11 processes, 1.4 GB and ~17% CPU while the
 * owner was working. `pw-remote` already opens a Playwright run-server on the
 * PC behind an ssh tunnel bound to loopback (the same one e2e tests and the
 * pw-offload preload use), so the server only has to `chromium.connect()` to it.
 *
 * The Mac is the fallback ONLY when the PC cannot be reached, and every such
 * fallback is a line in the offload log, so a silent drift back to local is
 * visible. `TOPICS_BROWSER_ON_PC=off` forces local (tests, offline work).
 *
 * Lifetime: one run-server per launched browser. When the browser disconnects
 * (idle reap, server shutdown, crash) the holder is killed, pw-remote's EXIT
 * trap closes the tunnel and stops the run-server on the PC. Lazy launch plus
 * the idle reaper therefore keep the PC side on-demand too.
 *
 * Gotchas:
 * - Only the listed loopback ports reach the PC browser (exposeNetwork), never
 *   `<loopback>`: the Mac's gateway, API proxy and db must stay unreachable.
 * - No local `--remote-debugging-port`: getTargetId's /json/list fallback and
 *   the desktop webrtc-bridge read nothing; they already degrade to null.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "playwright-core";

// Common dev-server ports an agent opens on localhost. Not the Topics server
// itself (3333: its API would become reachable from the PC).
const DEFAULT_EXPOSE = "3000,3001,3002,3003,3004,3005,4173,4200,4321,5000,5173,5174,5175,6006,8000,8080,8787,8888";

const HOLDER_JS = `
const fs = require('fs');
const [out, owner] = process.argv.slice(2);
fs.writeFileSync(out + '.tmp', JSON.stringify({ ws: process.env.PW_TEST_CONNECT_WS_ENDPOINT, pid: process.pid }));
fs.renameSync(out + '.tmp', out);
setInterval(() => { try { process.kill(Number(owner), 0); } catch { process.exit(0); } }, 1000);
`;

export function remoteBrowserEnabled(env: Record<string, string | undefined> = process.env, platform = process.platform): boolean {
  return platform === "darwin" && env.TOPICS_BROWSER_ON_PC !== "off" && env.NODE_ENV !== "test";
}

export function exposedPorts(env: Record<string, string | undefined> = process.env): string[] {
  return (env.TOPICS_BROWSER_EXPOSE_PORTS ?? DEFAULT_EXPOSE)
    .split(",").map((p) => p.trim()).filter((p) => /^\d{2,5}$/.test(p) && p !== "3333");
}

export function writeBrowserLog(what: string, env: Record<string, string | undefined> = process.env): void {
  const file = env.PW_OFFLOAD_LOG || path.join(os.homedir(), ".cache", "offload", "pw-offload.log");
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${new Date().toISOString()} topics-server ${process.pid} ${what}\n`);
  } catch { /* the log must never break a launch */ }
}

/**
 * Does this URL name a loopback port the PC browser cannot reach? There
 * `127.0.0.1` is the PC itself and only the exposed ports are tunnelled back to
 * this machine, so anything else (the Topics server's own pages and media, an
 * ad-hoc local service) fails with ERR_SOCKS_CONNECTION_FAILED or an SSL error
 * from whatever else answers on that port. Such a page has to open in an engine
 * that runs on this machine.
 */
export function needsLocalEngine(rawUrl: string, env: Record<string, string | undefined> = process.env): boolean {
  let u: URL;
  try { u = new URL(rawUrl); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host !== "localhost" && host !== "::1" && !/^127\.\d+\.\d+\.\d+$/.test(host)) return false;
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return !exposedPorts(env).includes(port);
}

/**
 * Connect to a fresh run-server on the PC. Returns null (after logging why)
 * when the PC is unreachable, so the caller launches on the Mac.
 */
export async function connectBrowserOnPc(
  pw: { chromium: { connect: (ws: string, o: { exposeNetwork: string; headers: Record<string, string>; timeout: number }) => Promise<Browser> } },
  launchOpts: { headless?: boolean; args?: string[] },
  env: Record<string, string | undefined> = process.env,
): Promise<Browser | null> {
  // runtime-dep-ok: pw-remote exists only on the owner's Mac; missing, the browser launches locally with a LOCALE line
  const pwRemote = env.PW_OFFLOAD_PW_REMOTE || path.join(os.homedir(), "bin", "pw-remote");
  if (!fs.existsSync(pwRemote)) { writeBrowserLog(`LOCALE(browser agenti: ${pwRemote} assente)`, env); return null; }
  let coreDir: string;
  try { coreDir = path.dirname(require.resolve("playwright-core/package.json")); }
  catch { writeBrowserLog("LOCALE(browser agenti: playwright-core non trovato)", env); return null; }

  // pw-remote reads the Playwright version from ./node_modules: an empty dir
  // with `playwright` pointing at our playwright-core pins the exact version.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "topics-browser-pc-"));
  fs.mkdirSync(path.join(dir, "node_modules"));
  fs.symlinkSync(coreDir, path.join(dir, "node_modules", "playwright"));
  // runtime-dep-ok: the holder is written here and run by this server's own runtime (process.execPath)
  const holder = path.join(dir, "holder.cjs");
  fs.writeFileSync(holder, HOLDER_JS);
  const out = path.join(dir, "endpoint.json");
  const ports = exposedPorts(env);
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) childEnv[k] = v;
  childEnv.PW_EXPOSE_PORTS = ports.join(",") || "9";
  delete childEnv.NODE_OPTIONS;
  // The panel lives for hours: it must not hold the shared runs.lock that speed measurements wait on (card f2311940)
  childEnv.PW_REMOTE_NO_RUNLOCK = "1";
  let logFd: number | "ignore" = "ignore";
  try {
    const lf = env.PW_OFFLOAD_LOG || path.join(os.homedir(), ".cache", "offload", "pw-offload.log");
    fs.mkdirSync(path.dirname(lf), { recursive: true });
    logFd = fs.openSync(lf, "a");
  } catch { /* stderr of pw-remote is lost, not fatal */ }

  // runtime-dep-ok: pw-remote and the runtime running this server; missing pw-remote was already handled above
  const child: ChildProcess = spawn(pwRemote, ["--", process.execPath, holder, out, String(process.pid)],
    { cwd: dir, env: childEnv, stdio: ["ignore", logFd, logFd], detached: true });
  if (typeof logFd === "number") fs.closeSync(logFd);
  child.unref();
  let exited: number | null = null;
  child.on("exit", (code) => { exited = code ?? -1; });
  child.on("error", () => { exited = -1; });

  let holderPid = 0;
  const stop = () => {
    // Killing the holder ends pw-remote's command, its EXIT trap stops the
    // run-server on the PC. Killing pw-remote first would wait on the holder.
    if (holderPid) { try { process.kill(holderPid, "SIGTERM"); } catch { /* gone */ } }
    else if (child.pid) { try { process.kill(-child.pid, "SIGTERM"); } catch { /* gone */ } }
    setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 30_000).unref?.();
  };

  const deadline = Date.now() + Number(env.TOPICS_BROWSER_PC_WAIT_S || 200) * 1000;
  let ws = "";
  while (Date.now() < deadline && exited === null) {
    try {
      const r = JSON.parse(fs.readFileSync(out, "utf8"));
      if (r.ws) { ws = r.ws; holderPid = r.pid; break; }
    } catch { /* not written yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  if (!ws) {
    stop();
    writeBrowserLog(`LOCALE(browser agenti: PC irraggiungibile, pw-remote ${exited === null ? "non pronto in tempo" : `uscito ${exited}`})`, env);
    return null;
  }
  try {
    const exposeNetwork = ports.flatMap((p) => [`localhost:${p}`, `127.0.0.1:${p}`]).join(",") || "localhost:9";
    const browser = await pw.chromium.connect(ws, {
      exposeNetwork,
      headers: { "x-playwright-launch-options": JSON.stringify({ headless: launchOpts.headless ?? true, args: launchOpts.args ?? [] }) },
      timeout: 60_000,
    });
    browser.on("disconnected", stop);
    writeBrowserLog("PC(browser agenti)", env);
    return browser;
  } catch (err) {
    stop();
    writeBrowserLog(`LOCALE(browser agenti: connect al PC fallito: ${String(err instanceof Error ? err.message : err).split("\n")[0]})`, env);
    return null;
  }
}
