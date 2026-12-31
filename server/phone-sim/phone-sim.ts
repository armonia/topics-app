/**
 * "Try it on a phone" for agents (card 6fb9b4dd). One entry point, a backend
 * picked by the system and always named in the outcome:
 *  - ios-simulator: Xcode's iOS Simulator, headless (no Simulator.app window). Real iOS Safari.
 *  - android-emulator: a running Android emulator or device reachable through adb.
 *  - webkit-playwright: Playwright WebKit with an iPhone profile. Same engine family, NOT Safari on iOS.
 *  - cloud: real devices through a vendor API. Not wired yet: reported as unavailable, never faked.
 * Every non-real backend states what it cannot measure (fps, heat, memory of a real phone).
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { createRequire } from "module";
import { homedir, loadavg, tmpdir } from "os";
import { join } from "path";
import { machineCores } from "../../scripts/lib/usage/machine-cores";
import { turnCeilingDefaults } from "../services/turn-ceiling";
import { captureConsole, findInspectorSocket, type ConsoleCapture } from "./ios-inspector";

export type PhoneBackend = "ios-simulator" | "android-emulator" | "webkit-playwright" | "cloud";
export type PhoneAction = "open" | "screenshot" | "record_start" | "record_stop" | "console" | "close" | "status";

export interface RunResult { code: number; stdout: string; stderr: string }
export type Runner = (cmd: string[], opts?: { timeoutMs?: number; stdoutFile?: string }) => Promise<RunResult>;
/** Spawns a long-lived process and returns its pid (video recording). */
export type Spawner = (cmd: string[], maxSeconds: number) => number;

export interface PhoneEnv {
  platform: NodeJS.Platform;
  run: Runner;
  spawn: Spawner;
  /** Where screenshots and videos are written (served to the chat). */
  mediaDir: string;
  /** State files (recording pid). */
  stateDir: string;
  hasPlaywrightWebkit: () => Promise<boolean>;
  /** Absolute path of the playwright module the server resolves, so a script run from the temp dir can load it. */
  playwrightModule: () => string | null;
  /** Page console of the iOS Simulator through its Web Inspector (macOS only). Absent = system log only. */
  inspectConsole?: (udid: string, opts: { url?: string; seconds: number; reload: boolean }) => Promise<ConsoleCapture>;
  sleep: (seconds: number) => Promise<void>;
  /** 1-minute load divided by the cores, or null when not measured. */
  loadPerCore: () => number | null;
  now: () => number;
}

export const DEVICE_NAME = "topics-phone-iphone";
export const MAX_RECORD_SECONDS = 120;

const LIMIT_NOTE =
  "Limit: this backend does not measure fps, heat or memory of a real iPhone. Use it for crashes, correctness and WebKit/Safari behaviour.";

export const BACKEND_NOTES: Record<PhoneBackend, string> = {
  "ios-simulator": `Backend ios-simulator: real iOS Safari engine on the simulator. JavaScriptCore memory limits (Gigacage) are NOT verified to match a phone. ${LIMIT_NOTE}`,
  "android-emulator": `Backend android-emulator: Chrome on Android, not Safari. ${LIMIT_NOTE}`,
  "webkit-playwright": `Backend webkit-playwright: WebKit with an iPhone profile (viewport, user agent, touch). It is NOT Safari on iOS (different memory configuration and iOS-only features). ${LIMIT_NOTE}`,
  cloud: "Backend cloud: real devices, the only one that measures fps and heat. Paid, needs an account.",
};

export interface PhoneResult { backend: PhoneBackend; text: string; media?: string }

const stamp = (env: PhoneEnv) => String(env.now());
const ok = (r: RunResult) => r.code === 0;

/** Picks the backend: explicit choice wins, else the best one this system has. */
export async function pickBackend(env: PhoneEnv, wanted: string | undefined, device: string | undefined): Promise<PhoneBackend | { error: string }> {
  if (wanted === "cloud") return "cloud";
  if (device === "android" || wanted === "android-emulator") {
    const devices = await env.run(["adb", "devices"]).catch(() => null);
    const live = devices && ok(devices) && /\tdevice$/m.test(devices.stdout);
    return live ? "android-emulator" : { error: "No Android emulator or device is running (adb devices is empty). Start one from the Android SDK, then retry." };
  }
  if (wanted === "webkit-playwright") return (await env.hasPlaywrightWebkit()) ? "webkit-playwright" : { error: webkitMissing() };
  if (env.platform === "darwin" && wanted !== "webkit-playwright") {
    const rt = await env.run(["xcrun", "simctl", "list", "runtimes", "available"]).catch(() => null);
    if (rt && ok(rt) && /iOS/.test(rt.stdout)) return "ios-simulator";
    if (wanted === "ios-simulator") return { error: "Xcode iOS Simulator is not available (xcrun simctl lists no iOS runtime)." };
  } else if (wanted === "ios-simulator") {
    return { error: "The iOS Simulator exists only on macOS. Use webkit-playwright (not real Safari) or cloud." };
  }
  if (await env.hasPlaywrightWebkit()) return "webkit-playwright";
  return { error: webkitMissing() };
}

function webkitMissing(): string {
  return "No phone backend available: Playwright WebKit is not installed here. Install it once with `bunx playwright install webkit`, or use backend cloud.";
}

// ---------- Machine load ----------

/** The load over which self-started turns wait: a whole iPhone booting waits for the same room. */
const BUSY_LOAD_PER_CORE = turnCeilingDefaults(1).loadCeilingPct / 100;
/** How long a simulator asked by name waits for the load to drop. */
export const MAX_LOAD_WAIT_SECONDS = 120;
const LOAD_POLL_SECONDS = 5;

const isBusy = (env: PhoneEnv) => (env.loadPerCore() ?? 0) > BUSY_LOAD_PER_CORE;

/** Actions that boot the simulator when it is off. */
const BOOTING_ACTIONS: PhoneAction[] = ["open", "screenshot", "console", "record_start"];

/**
 * Booting the simulator took a loaded Mac from 100 to 487 of load. So on a busy
 * machine `auto` answers with WebKit, and a simulator asked by name (or with no
 * WebKit to fall back on) waits for room, up to a cap.
 */
async function makeRoom(env: PhoneEnv, action: PhoneAction, wanted: string | undefined): Promise<{ backend: PhoneBackend; note: string } | { error: string }> {
  const go = { backend: "ios-simulator" as const, note: "" };
  if (!BOOTING_ACTIONS.includes(action) || !isBusy(env) || (await findDevice(env))?.state === "Booted") return go;
  const load = () => `load ${(env.loadPerCore() ?? 0).toFixed(1)} per core, limit ${BUSY_LOAD_PER_CORE}`;
  if ((!wanted || wanted === "auto") && (await env.hasPlaywrightWebkit())) {
    return { backend: "webkit-playwright", note: `The Mac is busy (${load()}): the iOS Simulator was not started, WebKit was used instead. Ask backend ios-simulator to wait for it.\n` };
  }
  for (let waited = 0; waited < MAX_LOAD_WAIT_SECONDS; waited += LOAD_POLL_SECONDS) {
    await env.sleep(LOAD_POLL_SECONDS);
    if (!isBusy(env)) return go;
  }
  return { error: `the Mac is still busy after ${MAX_LOAD_WAIT_SECONDS}s (${load()}), so the iOS Simulator was not started. Retry later, or use backend webkit-playwright.` };
}

// ---------- iOS Simulator ----------

async function findDevice(env: PhoneEnv): Promise<{ udid: string; state: string } | null> {
  const r = await env.run(["xcrun", "simctl", "list", "devices", "-j"]);
  if (!ok(r)) return null;
  const all = JSON.parse(r.stdout).devices as Record<string, { name: string; udid: string; state: string }[]>;
  for (const list of Object.values(all)) {
    const d = list.find((x) => x.name === DEVICE_NAME);
    if (d) return { udid: d.udid, state: d.state };
  }
  return null;
}

async function ensureBooted(env: PhoneEnv): Promise<string> {
  let dev = await findDevice(env);
  if (!dev) {
    const runtimes = JSON.parse((await env.run(["xcrun", "simctl", "list", "runtimes", "available", "-j"])).stdout).runtimes as { identifier: string; name: string; supportedDeviceTypes?: { identifier: string; name: string }[] }[];
    const rt = runtimes.filter((r) => /^iOS/.test(r.name)).pop();
    // Only a device type the runtime supports: the newest one may not be (code 403 "Incompatible device").
    const supported = (rt?.supportedDeviceTypes ?? []).filter((t) => /^iPhone \d+$/.test(t.name));
    const type = supported[0] ?? (rt?.supportedDeviceTypes ?? []).find((t) => /iPhone/.test(t.name));
    if (!type || !rt) throw new Error("no iPhone device type or iOS runtime installed");
    const c = await env.run(["xcrun", "simctl", "create", DEVICE_NAME, type.identifier, rt.identifier]);
    if (!ok(c)) throw new Error(`simctl create failed: ${c.stderr.trim()}`);
    dev = { udid: c.stdout.trim(), state: "Shutdown" };
  }
  if (dev.state !== "Booted") {
    const b = await env.run(["xcrun", "simctl", "boot", dev.udid], { timeoutMs: 120_000 });
    if (!ok(b) && !/current state: Booted/.test(b.stderr)) throw new Error(`simctl boot failed: ${b.stderr.trim()}`);
    await env.run(["xcrun", "simctl", "bootstatus", dev.udid], { timeoutMs: 180_000 });
  }
  return dev.udid;
}

const MAX_SESSION_SECONDS = 1800;

const timerFile = (env: PhoneEnv) => join(env.stateDir, "phone-session-timer.json");

function cancelSessionTimer(env: PhoneEnv): void {
  const f = timerFile(env);
  if (!existsSync(f)) return;
  try { process.kill((JSON.parse(readFileSync(f, "utf-8")) as { pid: number }).pid, "SIGTERM"); } catch { /* already gone */ }
  rmSync(f, { force: true });
}

const recordingFile = (env: PhoneEnv, backend: string) => join(env.stateDir, `phone-rec-${backend}.json`);

async function iosAction(env: PhoneEnv, action: PhoneAction, url: string | undefined, seconds?: number): Promise<Omit<PhoneResult, "backend">> {
  if (action === "status") {
    const d = await findDevice(env);
    return { text: d ? `Simulator ${DEVICE_NAME}: ${d.state}` : "No simulator created yet (the first open creates and boots it)." };
  }
  if (action === "close") {
    const d = await findDevice(env);
    cancelSessionTimer(env);
    if (d) await env.run(["xcrun", "simctl", "shutdown", d.udid]);
    return { text: "Simulator shut down." };
  }
  // Stopping a recording needs no device: never boot one for it.
  if (action === "record_stop") return stopRecording(env, "ios");
  const udid = await ensureBooted(env);
  const shot = async () => {
    const file = join(env.mediaDir, `phone-ios-${stamp(env)}.png`);
    const r = await env.run(["xcrun", "simctl", "io", udid, "screenshot", file]);
    if (!ok(r)) throw new Error(`screenshot failed: ${r.stderr.trim()}`);
    return file;
  };
  if (action === "open") {
    if (!url) throw new Error("open needs a url");
    const r = await env.run(["xcrun", "simctl", "openurl", udid, url]);
    if (!ok(r)) throw new Error(`openurl failed: ${r.stderr.trim()}`);
    const wait = Math.min(seconds ?? 6, 30);
    // The Web Inspector listens during the wait (it needs a reload to see the load-time output), so the wait is not extra time.
    const consoleNote = await captureOpenConsole(env, udid, url, wait);
    const media = await shot();
    // Session cap: the booted simulator heats the machine, so it shuts itself down if nobody calls close.
    // runtime-dep-ok: macOS only (Xcode simulator), reached only after the platform check
    // A newer open replaces the previous timer, so an old one cannot shut down a fresh session.
    cancelSessionTimer(env);
    const timerPid = env.spawn(["sh", "-c", `sleep ${MAX_SESSION_SECONDS} && xcrun simctl shutdown ${udid}`], MAX_SESSION_SECONDS + 30);
    writeFileSync(timerFile(env), JSON.stringify({ pid: timerPid }));
    return { text: `Opened ${url} in Safari on the iOS Simulator. The simulator shuts itself down at most ${MAX_SESSION_SECONDS / 60} minutes after an open (call close earlier to free it).\n${consoleNote}`, media };
  }
  if (action === "screenshot") return { text: "Screenshot taken.", media: await shot() };
  if (action === "console") return { text: await liveConsole(env, udid, seconds) };
  if (action === "record_start") {
    const file = join(env.mediaDir, `phone-ios-${stamp(env)}.mp4`);
    const cap = Math.min(seconds ?? MAX_RECORD_SECONDS, MAX_RECORD_SECONDS);
    // runtime-dep-ok: macOS only (Xcode simulator), reached only after the platform check
    const pid = env.spawn(["xcrun", "simctl", "io", udid, "recordVideo", "--codec=h264", "--force", file], cap);
    writeFileSync(recordingFile(env, "ios"), JSON.stringify({ pid, file }));
    return { text: `Recording started (stops by itself after ${cap}s, cap ${MAX_RECORD_SECONDS}s: a heavy game heats the machine).` };
  }
  throw new Error(`unknown action ${action}`);
}

const consoleFile = (env: PhoneEnv) => join(env.stateDir, "phone-ios-console.txt");

const formatLines = (c: ConsoleCapture) => (c.lines.length ? c.lines.join("\n") : "(the page logged nothing)");

/** Console of a fresh open: reloads the page once under the inspector and keeps the lines for later `console` calls. */
async function captureOpenConsole(env: PhoneEnv, udid: string, url: string, wait: number): Promise<string> {
  rmSync(consoleFile(env), { force: true });
  if (!env.inspectConsole) { await env.sleep(wait); return "Console: Web Inspector not available here, call console for the system log."; }
  try {
    const c = await env.inspectConsole(udid, { url, seconds: wait, reload: true });
    const text = `Console of ${c.page || url} from the Web Inspector (the page was reloaded once to capture the load, so scripts ran twice):\n${formatLines(c)}`;
    writeFileSync(consoleFile(env), text);
    return text;
  } catch (e) {
    await env.sleep(wait);
    return `Console: Web Inspector unavailable (${(e as Error).message}), call console for the system log.`;
  }
}

/** The console action: lines saved by the last open, plus a live listen on the current page; system log if the inspector fails. */
async function liveConsole(env: PhoneEnv, udid: string, seconds?: number): Promise<string> {
  const saved = existsSync(consoleFile(env)) ? `${readFileSync(consoleFile(env), "utf-8")}\n\n` : "";
  let why = "Web Inspector not available here";
  if (env.inspectConsole) {
    try {
      const c = await env.inspectConsole(udid, { seconds: Math.min(seconds ?? 3, 30), reload: false });
      return `${saved}Live console of ${c.page} (what the page has logged and what it logs in the next seconds):\n${formatLines(c)}`;
    } catch (e) { why = (e as Error).message; }
  }
  const r = await env.run(["xcrun", "simctl", "spawn", udid, "log", "show", "--last", "2m", "--style", "compact", "--predicate", 'process == "MobileSafari" OR process == "com.apple.WebKit.WebContent"'], { timeoutMs: 60_000 });
  const lines = r.stdout.split("\n").slice(-60).join("\n");
  return `${saved}System log of Safari/WebContent, last 2 minutes (Web Inspector failed: ${why}, so page console.log may be missing):\n${lines}`;
}

async function stopRecording(env: PhoneEnv, backend: string): Promise<Omit<PhoneResult, "backend">> {
  const f = recordingFile(env, backend);
  if (!existsSync(f)) return { text: "No recording in progress." };
  const { pid, file } = JSON.parse(readFileSync(f, "utf-8")) as { pid: number; file: string };
  try { process.kill(pid, "SIGINT"); } catch { /* already finished */ }
  rmSync(f, { force: true });
  await env.sleep(2);
  return { text: "Recording stopped.", media: file };
}

// ---------- Android ----------

async function androidAction(env0: PhoneEnv, action: PhoneAction, url: string | undefined): Promise<Omit<PhoneResult, "backend">> {
  // Pin one device: an emulator is preferred over a physical phone that happens to be plugged in.
  const listed = await env0.run(["adb", "devices"]);
  const serials = [...listed.stdout.matchAll(/^(\S+)\tdevice$/gm)].map((m) => m[1]);
  const serial = serials.find((x) => x.startsWith("emulator-")) ?? serials[0];
  if (!serial) throw new Error("No Android emulator or device is running.");
  const pin = (cmd: string[]) => (cmd[0] === "adb" ? ["adb", "-s", serial, ...cmd.slice(1)] : cmd);
  const env: PhoneEnv = { ...env0, run: (c, o) => env0.run(pin(c), o), spawn: (c, m) => env0.spawn(pin(c), m) };
  const shot = async () => {
    const file = join(env.mediaDir, `phone-android-${stamp(env)}.png`);
    const r = await env.run(["adb", "exec-out", "screencap", "-p"], { stdoutFile: file });
    if (!ok(r)) throw new Error(`screencap failed: ${r.stderr.trim()}`);
    return file;
  };
  switch (action) {
    case "open": {
      if (!url) throw new Error("open needs a url");
      await env.run(["adb", "shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", url]);
      await env.sleep(3);
      return { text: `Opened ${url} on the Android device.`, media: await shot() };
    }
    case "screenshot": return { text: "Screenshot taken.", media: await shot() };
    case "console": {
      const r = await env.run(["adb", "logcat", "-d", "-t", "80", "chromium:V", "*:S"]);
      return { text: `Chromium log, last lines:\n${r.stdout}` };
    }
    case "close": await env.run(["adb", "shell", "input", "keyevent", "KEYCODE_HOME"]); return { text: "Browser sent to background (the device was not started by this tool, so it is left running)." };
    case "status": return { text: "Android device reachable." };
    case "record_start": {
      // runtime-dep-ok: optional Android SDK tool, reached only when an emulator answered
      const pid = env.spawn(["adb", "shell", "screenrecord", "--time-limit", String(MAX_RECORD_SECONDS), "/sdcard/topics-rec.mp4"], MAX_RECORD_SECONDS);
      writeFileSync(recordingFile(env, "android"), JSON.stringify({ pid, file: "" }));
      return { text: `Recording started (cap ${MAX_RECORD_SECONDS}s).` };
    }
    default: {
      const file = join(env.mediaDir, `phone-android-${stamp(env)}.mp4`);
      const st = await stopRecording(env, "android");
      await env.run(["adb", "pull", "/sdcard/topics-rec.mp4", file]);
      return { text: st.text, media: file };
    }
  }
}

// ---------- WebKit (Playwright) ----------

/** One-shot script: load the page with an iPhone profile, capture console and a screenshot. */
export function webkitScript(url: string, out: string, waitMs: number, playwright: string): string {
  return `const { webkit, devices } = require(${JSON.stringify(playwright)});
(async () => {
  const b = await webkit.launch();
  const c = await b.newContext({ ...devices["iPhone 15"] });
  const p = await c.newPage();
  const logs = [];
  p.on("console", (m) => logs.push("[" + m.type() + "] " + m.text()));
  p.on("pageerror", (e) => logs.push("[pageerror] " + e.message));
  await p.goto(${JSON.stringify(url)}, { waitUntil: "load", timeout: 30000 });
  await p.waitForTimeout(${waitMs});
  await p.screenshot({ path: ${JSON.stringify(out)} });
  console.log(JSON.stringify(logs));
  await b.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
`;
}

async function webkitAction(env: PhoneEnv, action: PhoneAction, url: string | undefined, seconds?: number): Promise<Omit<PhoneResult, "backend">> {
  if (action === "status") return { text: "Playwright WebKit available. Sessions are one-shot: each open loads the page afresh." };
  if (action === "close") return { text: "Nothing to close: webkit-playwright sessions end by themselves." };
  if (action === "record_start" || action === "record_stop") return { text: "Video is not available on webkit-playwright; use screenshots, or the ios-simulator backend on macOS." };
  if (action === "screenshot" || action === "console") return { text: "This backend is one-shot: call open (it returns the screenshot and the console of that load)." };
  if (!url) throw new Error("open needs a url");
  const playwright = env.playwrightModule();
  if (!playwright) throw new Error(webkitMissing());
  const out = join(env.mediaDir, `phone-webkit-${stamp(env)}.png`);
  const script = join(tmpdir(), `phone-webkit-${stamp(env)}.cjs`);
  writeFileSync(script, webkitScript(url, out, Math.min(seconds ?? 3, 30) * 1000, playwright));
  const r = await env.run(["node", script], { timeoutMs: 90_000 });
  rmSync(script, { force: true });
  if (!ok(r)) throw new Error(`webkit run failed: ${r.stderr.trim()}`);
  const logs = JSON.parse(r.stdout.trim().split("\n").pop() || "[]") as string[];
  return { text: `Loaded ${url} in WebKit (iPhone profile).\nConsole (${logs.length}):\n${logs.join("\n")}`, media: out };
}

// ---------- entry point ----------

export async function phoneTest(env: PhoneEnv, p: { action: PhoneAction; url?: string; device?: string; backend?: string; seconds?: number }): Promise<string> {
  mkdirSync(env.mediaDir, { recursive: true });
  mkdirSync(env.stateDir, { recursive: true });
  let picked = await pickBackend(env, p.backend, p.device);
  if (typeof picked !== "string") return `phone_test: ${picked.error}`;
  let note = "";
  if (picked === "cloud") return `phone_test: ${BACKEND_NOTES.cloud} No cloud provider is configured in this install, so nothing was run.`;
  try {
    if (picked === "ios-simulator") {
      const room = await makeRoom(env, p.action, p.backend);
      if ("error" in room) return `phone_test: ${room.error}`;
      ({ backend: picked, note } = room);
    }
    const r = picked === "ios-simulator" ? await iosAction(env, p.action, p.url, p.seconds)
      : picked === "android-emulator" ? await androidAction(env, p.action, p.url)
      : await webkitAction(env, p.action, p.url, p.seconds);
    const pageFile = join(env.stateDir, "phone-last-url.txt");
    if (p.action === "open" && p.url) writeFileSync(pageFile, p.url);
    // The page the picture shows rides in the result, so the chat can name it on a screenshot or a video too.
    const page = p.action === "open" ? p.url : existsSync(pageFile) ? readFileSync(pageFile, "utf-8") : undefined;
    const media = r.media ? `${page ? `\nPage: ${page}` : ""}\n[media: ${r.media}]` : "";
    return `${note}${r.text}\n${BACKEND_NOTES[picked]}${media}`;
  } catch (e) {
    return `phone_test (${picked}) failed: ${(e as Error).message}`;
  }
}

/** The playwright the server itself depends on, by absolute path (a script in the temp dir has no node_modules around it). */
function playwrightPath(): string | null {
  try { return createRequire(import.meta.url).resolve("playwright-core"); } catch { return null; }
}

/** The real environment: Bun processes, files under the app data dir. */
export function realPhoneEnv(): PhoneEnv {
  const base = process.env.APP_DATA_DIR || join(homedir(), ".topics");
  const realRun: Runner = async (cmd, opts) => {
    const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", timeout: opts?.timeoutMs ?? 30_000 });
    if (opts?.stdoutFile) {
      const [bytes, stderr, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
      if (code === 0) writeFileSync(opts.stdoutFile, new Uint8Array(bytes));
      return { code, stdout: "", stderr };
    }
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  };
  return {
    platform: process.platform,
    mediaDir: join(base, "media", "phone"),
    stateDir: join(base, "phone-sim"),
    now: () => Date.now(),
    // Windows reports a zero load average: not measured there.
    loadPerCore: () => { const l = loadavg()[0] ?? 0; return l > 0 ? l / machineCores() : null; },
    run: realRun,
    sleep: (seconds) => new Promise((resolve) => setTimeout(resolve, seconds * 1000)),
    inspectConsole: async (udid, opts) => {
      const run = async (cmd: string[]) => { const r = await realRun(cmd); return { code: r.code, stdout: r.stdout }; };
      const socket = await findInspectorSocket(run, udid);
      if (!socket) throw new Error("webinspectord socket of the simulator not found");
      return captureConsole(socket, opts);
    },
    playwrightModule: playwrightPath,
    spawn: (cmd, maxSeconds) => {
      // SIGINT at the cap so the recorder can close the video file
      const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore", timeout: (maxSeconds + 5) * 1000, killSignal: "SIGINT" });
      proc.unref();
      return proc.pid;
    },
    hasPlaywrightWebkit: async () => {
      const mod = playwrightPath();
      if (!mod) return false;
      try {
        // runtime-dep-ok: optional probe for the Playwright fallback, a missing node just means the backend is unavailable
        const proc = Bun.spawn(["node", "-e", "const {webkit}=require(process.argv[1]);process.exit(require('fs').existsSync(webkit.executablePath())?0:1)", mod], { stdout: "ignore", stderr: "ignore", timeout: 15_000 });
        return (await proc.exited) === 0;
      } catch { return false; }
    },
  };
}
