/**
 * Pure logic of the offload broker: how many just-in-time CI runners to start on a machine,
 * which leftover ones to drop, and the ssh / tunnel argument lists. The machine's own settings
 * come from the `offload_config` column of the machines table; no host, user or port is named here.
 */
export interface OffloadConfig {
  ssh: { host: string; user?: string; port?: number };
  /** Upper bound of runners alive at once on this machine. */
  runnerSlots: number;
  tunnel?: { localPort: number; remoteHost: string; remotePort: number };
  /**
   * Remote commands, run through ssh on the machine. `list` prints a JSON array of
   * `{id, busy}`; `start` launches one runner; `drop` removes the runner whose id is
   * appended as the last argument. Without them the broker only plans.
   */
  commands?: { list: string; start: string; drop: string };
  /** Local shell command that prints the number of CI jobs waiting for a runner (e.g. a forge API query piped to a counter). */
  queueCommand?: string;
}

const isPort = (n: unknown): n is number => Number.isInteger(n) && (n as number) > 0 && (n as number) < 65536;

/** Parse the JSON stored in machines.offload_config. null = invalid or absent: the machine takes no offload. */
export function parseOffloadConfig(raw: string | null | undefined): OffloadConfig | null {
  if (!raw) return null;
  let v: any;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v?.ssh?.host !== "string" || !v.ssh.host || v.ssh.host.startsWith("-")) return null;
  if (v.ssh.user !== undefined && (typeof v.ssh.user !== "string" || v.ssh.user.startsWith("-"))) return null;
  if (v.ssh.port !== undefined && !isPort(v.ssh.port)) return null;
  if (!Number.isInteger(v.runnerSlots) || v.runnerSlots < 1) return null;
  const t = v.tunnel;
  if (t !== undefined && !(isPort(t?.localPort) && isPort(t?.remotePort) && typeof t?.remoteHost === "string" && t.remoteHost && !t.remoteHost.startsWith("-"))) {
    return null;
  }
  const c = v.commands;
  if (c !== undefined && !(["list", "start", "drop"] as const).every((k) => typeof c?.[k] === "string" && c[k])) return null;
  if (v.queueCommand !== undefined && (typeof v.queueCommand !== "string" || !v.queueCommand)) return null;
  return v as OffloadConfig;
}

/** Parse the output of the `list` command; anything malformed is an error, never "no runners". */
export function parseRunnerList(out: string): { id: number; busy: boolean }[] {
  const v = JSON.parse(out);
  if (!Array.isArray(v) || !v.every((r) => Number.isInteger(r?.id) && typeof r?.busy === "boolean")) throw new Error("runner list is not [{id, busy}]");
  return v;
}

/** Runners to start now: one per waiting job, never above the free slots of the machine. */
export function runnersToLaunch(waitingJobs: number, onlineRunners: number, cfg: OffloadConfig): number {
  const free = Math.max(0, cfg.runnerSlots - onlineRunners);
  return Math.max(0, Math.min(waitingJobs, free));
}

/** Runners left online with no job once the run is over: they get removed from the forge. */
export function runnersToDrop(runners: { id: number; busy: boolean }[], runStillActive: boolean): number[] {
  return runStillActive ? [] : runners.filter((r) => !r.busy).map((r) => r.id);
}

function target(cfg: OffloadConfig): string[] {
  const dest = cfg.ssh.user ? `${cfg.ssh.user}@${cfg.ssh.host}` : cfg.ssh.host;
  return [...(cfg.ssh.port ? ["-p", String(cfg.ssh.port)] : []), dest];
}

/** argv for running one command on the machine; a single string for the remote shell, no local shell. */
export function sshArgs(cfg: OffloadConfig, remoteCommand: string): string[] {
  return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...target(cfg), remoteCommand];
}

/** argv for the standing tunnel; ssh exits when the forward fails, so a supervisor can restart it. */
export function tunnelArgs(cfg: OffloadConfig): string[] | null {
  if (!cfg.tunnel) return null;
  const { localPort, remoteHost, remotePort } = cfg.tunnel;
  return [
    "ssh", "-N", "-L", `127.0.0.1:${localPort}:${remoteHost}:${remotePort}`,
    "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    "-o", "BatchMode=yes", ...target(cfg),
  ];
}

/** Parse the output of `queueCommand`: a non-negative integer, anything else is an error, never "0 waiting". */
export function parseQueueCount(out: string): number {
  const n = Number(out.trim());
  if (!Number.isInteger(n) || n < 0) throw new Error("queue command did not print a count");
  return n;
}

/** Seconds to wait before restarting a tunnel that exited: doubles per quick failure, capped; a long-lived run resets it. */
export function tunnelBackoff(previousDelaySec: number, ranForSec: number): number {
  if (ranForSec >= 60) return 1;
  return Math.min(60, Math.max(1, previousDelaySec * 2));
}
