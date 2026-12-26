/**
 * The watchdog of the primary (track T14 of `openspec/changes/nodo-principale-a-mano`, MACHINE-18).
 *
 * Two independent halves:
 *
 * - inside the server: `WATCHDOG=1` to systemd from a timer of the event loop, so a loop that stops
 *   turning is restarted (`deploy/primary/`);
 * - outside it: a check run by a systemd timer (`scripts/primary-watchdog.ts`) that asks the server
 *   for a real database read, looks at the expected units and raises an alert. A frozen server
 *   cannot alert about itself.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";

/** Window while the server is down or booting: builds and migrations take far more than the running one. */
export const WIDE_WATCHDOG_MICROS = 900_000_000;

export type Notify = (state: string) => boolean;

const AF_UNIX = 1;
const SOCKET_DATAGRAM = 2;
const SUN_PATH_MAX = 108;

/** `struct sockaddr_un` for a path, or for an abstract name written `@name` as systemd does. */
export function unixAddress(socketPath: string): { bytes: Uint8Array; length: number } | null {
  const name = new TextEncoder().encode(socketPath);
  const abstract = socketPath.startsWith("@");
  if (name.length === 0 || name.length >= SUN_PATH_MAX) return null;
  const bytes = new Uint8Array(2 + SUN_PATH_MAX);
  new DataView(bytes.buffer).setUint16(0, AF_UNIX, true);
  bytes.set(name, 2);
  if (abstract) bytes[2] = 0;
  return { bytes, length: 2 + name.length + (abstract ? 0 : 1) };
}

/**
 * `sd_notify` through the C library: Bun has no unix datagram socket, and spawning `systemd-notify` would need a
 * process per ping. Linux only; null elsewhere or without a usable address.
 */
export function systemdNotifier(socketPath: string): Notify | null {
  if (process.platform !== "linux") return null;
  const address = unixAddress(socketPath);
  if (!address) return null;
  try {
    const cLibrary = dlopen("libc.so.6", {
      socket: { args: [FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      sendto: { args: [FFIType.i32, FFIType.ptr, FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i64 },
      close: { args: [FFIType.i32], returns: FFIType.i32 },
    });
    return (state) => {
      const fd = cLibrary.symbols.socket(AF_UNIX, SOCKET_DATAGRAM, 0);
      if (fd < 0) return false;
      const payload = new TextEncoder().encode(state);
      const sent = cLibrary.symbols.sendto(fd, ptr(payload), BigInt(payload.length), 0, ptr(address.bytes), address.length);
      cLibrary.symbols.close(fd);
      return Number(sent) === payload.length;
    };
  } catch {
    return null;
  }
}

export interface ServiceWatchdog {
  /** The server is up: narrow the window to the unit's own and start the pings. */
  arm(): void;
  /** The server is leaving: stop the pings and widen the window for the next boot. */
  disarm(): void;
}

const NONE: ServiceWatchdog = { arm: () => {}, disarm: () => {} };

export interface ServiceWatchdogDeps {
  notifier?: (socketPath: string) => Notify | null;
  every?: (fn: () => void, ms: number) => { stop(): void };
  log?: (line: string) => void;
}

/**
 * Reads the watchdog variables and takes them out of `env`. A no-op outside a systemd unit with `WatchdogSec`.
 *
 * The removal does NOT shield the children: `Bun.spawn` without `env` passes on the environment this
 * process was started with, `NOTIFY_SOCKET` and `WATCHDOG_USEC` included. Only a spawn given
 * `env: process.env` (or a copy of it) goes without them.
 */
export function serviceWatchdog(env: Record<string, string | undefined>, deps: ServiceWatchdogDeps = {}): ServiceWatchdog {
  const socket = env.NOTIFY_SOCKET;
  const micros = Number(env.WATCHDOG_USEC);
  delete env.NOTIFY_SOCKET;
  delete env.WATCHDOG_USEC;
  delete env.WATCHDOG_PID;
  if (!socket || !Number.isFinite(micros) || micros <= 0) return NONE;
  const notify = (deps.notifier ?? systemdNotifier)(socket);
  const log = deps.log ?? ((line: string) => console.warn(line));
  if (!notify) {
    log("[Watchdog] NOTIFY_SOCKET is set but cannot be written: systemd will restart this server");
    return NONE;
  }
  const every = deps.every ?? ((fn: () => void, ms: number) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
  });
  let timer: { stop(): void } | null = null;
  return {
    arm() {
      if (timer) return;
      notify(`WATCHDOG_USEC=${micros}`);
      notify("WATCHDOG=1");
      timer = every(() => { notify("WATCHDOG=1"); }, Math.floor(micros / 3000));
    },
    disarm() {
      timer?.stop();
      timer = null;
      notify(`WATCHDOG_USEC=${WIDE_WATCHDOG_MICROS}`);
    },
  };
}

export interface WatchdogConfig {
  /** Real read of the server: `/__daemon/healthz?query=1`. */
  url: string;
  /** `daemon-state.json`, for the token of `url`. */
  stateFile: string;
  /** Units that SHALL be active. */
  units: string[];
  /** Command that reaches the primary's channel; the message is added as the last argument. */
  alert: string[];
}

export function parseWatchdogConfig(raw: unknown): WatchdogConfig {
  const c = (raw ?? {}) as Record<string, unknown>;
  const list = (v: unknown) => Array.isArray(v) && v.every((s) => typeof s === "string" && s.length > 0);
  if (typeof c.url !== "string" || !c.url) throw new Error("watchdog config: `url` is missing");
  if (typeof c.stateFile !== "string" || !c.stateFile) throw new Error("watchdog config: `stateFile` is missing");
  if (!list(c.units)) throw new Error("watchdog config: `units` must be a list of unit names");
  if (!list(c.alert) || (c.alert as string[]).length === 0) throw new Error("watchdog config: `alert` must be a command");
  return { url: c.url, stateFile: c.stateFile, units: c.units as string[], alert: c.alert as string[] };
}

export interface CheckDeps {
  /** HTTP status and body of the query; throws on timeout or refused connection. */
  query(): Promise<{ status: number; body: unknown }>;
  unitActive(unit: string): Promise<boolean>;
}

/** What is wrong right now, one line per problem; empty when all is well. */
export async function checkPrimary(units: string[], deps: CheckDeps): Promise<string[]> {
  const problems: string[] = [];
  try {
    const { status, body } = await deps.query();
    const db = (body as { db?: unknown } | null)?.db;
    if (status !== 200 || db !== "ok") problems.push(`the server answered ${status} without a database read`);
  } catch (err) {
    problems.push(`the server does not answer: ${err instanceof Error ? err.message : String(err)}`);
  }
  for (const unit of units) {
    if (!(await deps.unitActive(unit))) problems.push(`unit ${unit} is not active`);
  }
  return problems;
}

export interface AlertMemory {
  /** The problems of the last alert, joined; empty when none is open. */
  signature: string;
  sentAt: number;
  /** Failed rounds in a row, up to now. */
  failedRounds: number;
}

/** One failed round is what a restart for an update looks like: the alert waits for the next one. */
export const ALERT_AFTER_FAILED_ROUNDS = 2;

/** How often an unchanged problem is said again. */
export const ALERT_REPEAT_MS = 60 * 60_000;

/**
 * The message to send this round, if any: a problem that lasted two rounds, a different one while an alert
 * is open, the same one after an hour, or the recovery from an alert.
 */
export function alertFor(problems: string[], memory: AlertMemory | null, now: number): { message: string | null; memory: AlertMemory } {
  const signature = problems.join("; ");
  if (!signature) {
    const message = memory?.signature ? "Primary is healthy again" : null;
    return { message, memory: { signature: "", sentAt: now, failedRounds: 0 } };
  }
  const failedRounds = (memory?.failedRounds ?? 0) + 1;
  const open = memory?.signature ?? "";
  const quiet: AlertMemory = { signature: open, sentAt: memory?.sentAt ?? now, failedRounds };
  if (!open && failedRounds < ALERT_AFTER_FAILED_ROUNDS) return { message: null, memory: quiet };
  if (open === signature && now - quiet.sentAt < ALERT_REPEAT_MS) return { message: null, memory: quiet };
  return { message: `Primary: ${signature}`, memory: { signature, sentAt: now, failedRounds } };
}
