/**
 * The binary every native turn runs in (`native/turn-host`, Rust): where it is,
 * and the check at boot that it is there and runs.
 *
 * There is no other host to fall back on, so a missing or broken binary has to
 * be said twice: once at boot, in the server's error log, and in the chat of
 * every turn that needed it (`TurnHostStartError`).
 *
 * HOW IT GETS THERE.
 *  - An installed app ships it beside `topics-server` (`externalBin`,
 *    `scripts/build-turn-host-sidecar.sh`).
 *  - A release folder builds it at `bun install` (`scripts/release-turn-host.ts`);
 *    a build that fails fails the release.
 *  - A checkout builds it with `scripts/ensure-turn-host.sh`: `start-prod.sh`
 *    runs it before every launch, and `bootTurnHost` here runs it again. The
 *    second call is not redundant: a supervisor started from an older
 *    `start-prod.sh` keeps its old loop in memory and relaunches the new server
 *    without that step, and a development server has no supervisor at all.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

const TREE = join(import.meta.dir, "../../..");
/** In a checkout or a release the sources are there to build from; an installed app has none, and its own copy came with it. */
const howToFix = (tree: string) => (existsSync(join(tree, "scripts/ensure-turn-host.sh")) ? BUILD_HINT : INSTALL_HINT);
const INSTALL_HINT = "install Topics again: this file is part of the app";
const BUILD_HINT = "build it with `bash scripts/ensure-turn-host.sh` in the Topics checkout (it needs Rust, https://rustup.rs), or point TOPICS_NATIVE_HOST_BIN at one";

/** What `turnHostBinary` reads from the machine, injected by the tests. */
export interface TurnHostLookup {
  /** The running executable: the compiled `topics-server` in an install, Bun in a checkout. */
  execPath?: string;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
}

/**
 * In order: `TOPICS_NATIVE_HOST_BIN`; `turn-host` beside the running executable
 * (an install); the release build next to the sources. Windows names carry `.exe`.
 */
export function turnHostBinary(env: Record<string, string | undefined> = process.env, lookup: TurnHostLookup = {}): string {
  if (env.TOPICS_NATIVE_HOST_BIN) return env.TOPICS_NATIVE_HOST_BIN;
  const name = (lookup.platform ?? process.platform) === "win32" ? "turn-host.exe" : "turn-host";
  const beside = join(dirname(lookup.execPath ?? process.execPath), name);
  // An install has no sources to look in: a missing file is named where it should be.
  if ((lookup.exists ?? existsSync)(beside) || !existsSync(join(TREE, "scripts/ensure-turn-host.sh"))) return beside;
  return join(TREE, "native/turn-host/target/release", name);
}

/** The turn's process could not start: the turn fails in the chat with this message. */
export class TurnHostStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TurnHostStartError";
  }
}

export const BROKER_OFF_MESSAGE = "The turn could not start: this server runs with TOPICS_AI_BRIDGE=0, which turns off the process that hosts the turns. Remove it and restart the server.";

export function missingHostMessage(bin: string, tree = TREE): string {
  return `The turn could not start: the turn host binary is missing at ${bin}. To fix it, ${howToFix(tree)}.`;
}

export function hostSpawnFailedMessage(bin: string, detail: string): string {
  return `The turn could not start: the turn host at ${bin} did not run (${detail}). To fix it, ${howToFix(TREE)}.`;
}

/** The build `bootTurnHost` is running, if any: a turn that finds no binary waits for it. */
let building: Promise<void> | null = null;

/** The binary to start a turn with; throws `TurnHostStartError` when there is none. */
export async function requireTurnHost(env: Record<string, string | undefined>, signal?: AbortSignal): Promise<string> {
  const bin = turnHostBinary(env);
  if (!existsSync(bin) && building) {
    const stopped = new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.race([building, stopped]);
  }
  if (!existsSync(bin)) throw new TurnHostStartError(missingHostMessage(bin));
  return bin;
}

/**
 * The reason `bin` does not work, or null when it does: started as the broker
 * starts it, with its stdin closed at once, a working host exits 0.
 */
export function probeTurnHost(bin: string, timeoutMs = 15_000): Promise<string | null> {
  return new Promise((resolve) => {
    let said = "";
    const started = Date.now();
    const child = spawn(bin, ["--pool"], { stdio: ["pipe", "ignore", "pipe"], timeout: timeoutMs, killSignal: "SIGKILL" });
    child.on("error", (err) => resolve(err.message));
    child.stdin.on("error", () => { /* it died before reading: its exit says so */ });
    child.stderr.on("data", (d: Buffer) => { said = (said + d.toString()).slice(-300); });
    child.on("close", (code, sig) => {
      if (code === 0) return resolve(null);
      if (sig === "SIGKILL" && Date.now() - started >= timeoutMs) return resolve(`it did not exit within ${timeoutMs / 1000} s`);
      resolve(`it exited ${code ?? sig}${said.trim() ? `: ${said.trim()}` : ""}`);
    });
    child.stdin.end();
  });
}

/** A first build on a loaded Mac took 322 s. Past this the turns waiting for it fail instead. */
const BUILD_DEADLINE_MS = 20 * 60_000;

function runEnsureScript(script: string, tree: string): Promise<void> {
  return new Promise((resolve) => {
    // runtime-dep-ok: only in a source checkout, where the script exists (existsSync in bootTurnHost); an install has none.
    const child = spawn("/bin/bash", [script, tree], { stdio: ["ignore", "pipe", "inherit"], timeout: BUILD_DEADLINE_MS });
    child.stdout.on("data", (d: Buffer) => process.stdout.write(d));
    child.on("error", (err) => { console.error(`[turn-host] ${script} did not run: ${err.message}`); resolve(); });
    child.on("close", () => resolve());
  });
}

/**
 * At boot: builds the binary when this tree's is missing or older than its
 * sources, then checks that it runs. True when native turns can start.
 */
export async function bootTurnHost(opts: { env?: Record<string, string | undefined>; tree?: string } = {}): Promise<boolean> {
  const tree = opts.tree ?? TREE;
  const env = opts.env ?? process.env;
  const own = join(tree, "native/turn-host/target/release/turn-host");
  const bin = opts.tree && !env.TOPICS_NATIVE_HOST_BIN ? own : turnHostBinary(env);
  const script = join(tree, "scripts/ensure-turn-host.sh");
  if (bin === own && process.platform !== "win32" && existsSync(script)) {
    if (!existsSync(bin)) console.error(`[turn-host] the binary is missing at ${bin}: building it now, native turns wait for it`);
    building = runEnsureScript(script, tree);
    await building;
    building = null;
  }
  const why = existsSync(bin) ? await probeTurnHost(bin) : null;
  if (!existsSync(bin) || why) {
    console.error(`[turn-host] NATIVE TURNS CANNOT START, every one will fail in its chat. ${why ? hostSpawnFailedMessage(bin, why) : missingHostMessage(bin)}`);
    return false;
  }
  console.log(`[turn-host] ready: ${bin}`);
  return true;
}
