/**
 * The setting that puts the Rust server in front (`server-rs/`), and the child
 * process it then is. Off by default; turning it off and restarting is enough to
 * go back to Bun alone.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { HealthReading } from "../../shared/system-health";

/**
 * Does the front also run the access gate (slice S2)? Off by default, and only
 * with a front. `TOPICS_RUST_GATE=1|0` wins over the setting.
 */
export function rustGateEnabled(env: Record<string, string | undefined>, settingsRow: string | null | undefined): boolean {
  return switchedOn(env.TOPICS_RUST_GATE, settingsRow, "rustGateEnabled");
}

/** `TOPICS_RUST_FRONT=1|0` wins over the setting. */
export function rustFrontEnabled(env: Record<string, string | undefined>, settingsRow: string | null | undefined): boolean {
  return switchedOn(env.TOPICS_RUST_FRONT, settingsRow, "rustFrontEnabled");
}

/** What the boot made of the switch in this process. `not-tried`: it was off then. */
export type RustFrontState = "not-tried" | "up" | "not-built" | "failed";

let frontState: RustFrontState = "not-tried";

export function setRustFrontState(state: RustFrontState): void {
  frontState = state;
}

const FRONT_READINGS: Record<RustFrontState, HealthReading> = {
  up: { state: "ok", reason: "front-running" },
  "not-tried": { state: "off", reason: "front-next-start" },
  "not-built": { state: "error", reason: "front-not-built" },
  failed: { state: "error", reason: "front-down" },
};

/** The front's health row, or `null` with the switch off: no row then. */
export function rustFrontHealth(env: Record<string, string | undefined>, settingsRow: string | null | undefined): HealthReading | null {
  return rustFrontEnabled(env, settingsRow) ? FRONT_READINGS[frontState] : null;
}

function switchedOn(override: string | undefined, settingsRow: string | null | undefined, key: string): boolean {
  if (override === "1") return true;
  if (override === "0") return false;
  try {
    return (JSON.parse(settingsRow ?? "{}") as Record<string, unknown> | null)?.[key] === true;
  } catch {
    return false;
  }
}

/** The override, or the checkout's own build. `null` when there is no binary to run. */
export function rustFrontBinary(env: Record<string, string | undefined>, rootDir: string): string | null {
  const path = env.TOPICS_RUST_FRONT_BIN
    || join(rootDir, "server-rs/target/release", process.platform === "win32" ? "topics-server-rs.exe" : "topics-server-rs");
  return existsSync(path) ? path : null;
}

export interface FrontSpawn {
  binary: string;
  env: Record<string, string | undefined>;
  /** Called when the front cannot be kept up: the caller takes the public port back. */
  onGiveUp: () => void;
  log?: (line: string) => void;
}

const READY_TIMEOUT_MS = 10_000;
/** A front that lived this long is not a boot failure. */
const STABLE_MS = 30_000;
const MAX_QUICK_DEATHS = 5;

function startOnce(spec: FrontSpawn): Promise<{ child: ChildProcess; port: number } | null> {
  return new Promise((done) => {
    // The front ends when this pipe closes, however this process dies.
    const child = spawn(spec.binary, [], { env: spec.env as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
    let out = "";
    const settle = (value: { child: ChildProcess; port: number } | null) => {
      clearTimeout(timer);
      if (!value) child.kill("SIGKILL");
      done(value);
    };
    const timer = setTimeout(() => settle(null), READY_TIMEOUT_MS);
    child.on("error", () => settle(null));
    child.on("exit", () => settle(null));
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      const ready = out.match(/^ready (\d+)$/m);
      if (ready) settle({ child, port: Number(ready[1]) });
    });
  });
}

/** Starts the front and restarts it when it dies. `null`: it never came up. */
export async function startRustFront(spec: FrontSpawn): Promise<{ port: number; stop: () => void } | null> {
  const log = spec.log ?? ((line: string) => console.warn(line));
  const first = await startOnce(spec);
  if (!first) return null;
  let child = first.child;
  let stopped = false;
  let quickDeaths = 0;
  // The same public port on every restart, also when the first one was ephemeral.
  const env = { ...spec.env, PORT: String(first.port), BUN_PORT: String(first.port) };
  const watch = (current: ChildProcess, since: number) => {
    current.once("exit", (code, signal) => {
      if (stopped) return;
      quickDeaths = Date.now() - since > STABLE_MS ? 0 : quickDeaths + 1;
      log(`[front] the Rust front ended (${signal ?? code}), restarting it`);
      void (async () => {
        while (!stopped && quickDeaths < MAX_QUICK_DEATHS) {
          const next = await startOnce({ ...spec, env });
          if (next) {
            child = next.child;
            watch(child, Date.now());
            return;
          }
          quickDeaths++;
        }
        if (!stopped) {
          gaveUp = true;
          log("[front] the Rust front does not stay up: Bun takes the port back");
          spec.onGiveUp();
        }
      })();
    });
  };
  watch(child, Date.now());
  return {
    port: first.port,
    stop: () => {
      stopped = true;
      child.stdin?.end();
    },
  };
}

/** A front that came up and was then abandoned, unlike one that never started. */
let gaveUp = false;

/** Who answers on the public port, as the Performance panel words it beside the switch. */
export type RustFrontAnswer = "off" | "serving" | "notBuilt" | "notStarted" | "gaveUp";

const ANSWERS: Record<RustFrontState, RustFrontAnswer> = { "not-tried": "off", up: "serving", "not-built": "notBuilt", failed: "notStarted" };

export const rustFrontAnswer = (): RustFrontAnswer => (gaveUp && frontState === "failed" ? "gaveUp" : ANSWERS[frontState]);
