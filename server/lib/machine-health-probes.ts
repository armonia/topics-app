/**
 * The machine health checks that are not about security but share its verdict
 * (`probeMachineSecurity`): sustained memory pressure, user services in a
 * crash loop, and the backup. Each answers `null` when it does not apply here
 * (feature off, other system): the check is then absent, never a fake `ok`.
 *
 *   pressure  opt-in (`machineHealth.historyDays` > 0), from the memory history file
 *   services  macOS only, when the user has LaunchAgents of their own; read-only
 *   backup    opt-in (`machineHealth.backupCheckCommand`), the user's command with a deadline
 */
// macOS paths are POSIX: posix.join keeps them so when the probe is tested on Windows.
import { posix } from "node:path";
import { homedir } from "node:os";
import type { CheckKey, SecurityCheck } from "../../shared/machine-health";
import { clip, whyNoAnswer, type ProbeEnv, type RunResult } from "./machine-probe-env";
import { coded, WHY_CODE } from "./machine-security-msgs";
import { memoryHistoryPath, parseMemoryHistory, pressureCheck } from "./memory-history";

/** The backup command gets a minute: a remote listing can be slow, a hung one must not hold the round. */
export const BACKUP_TIMEOUT_MS = 60_000;
/** Plists read per round at most: a folder with hundreds of agents must not become hundreds of commands. */
const MAX_AGENTS = 64;
/** Exit by SIGTERM: how launchd records a service it was asked to stop, not a crash. */
const SIGTERM_STATUS = -15;

function unknownCheck(key: CheckKey, what: string, why: string): SecurityCheck {
  return { key, status: "unknown", detail: clip(`${what}: ${why}`), msgs: [{ code: "unknown", params: { why: WHY_CODE[why] ?? "failed" } }] };
}

function succeeded(r: RunResult): boolean {
  return !r.missing && !r.timedOut && r.code === 0;
}

// ───────────────────────────── pressure ─────────────────────────────

export async function pressureProbe(env: ProbeEnv): Promise<SecurityCheck | null> {
  if (!env.machineHealth || env.machineHealth.historyDays <= 0) return null;
  const text = await env.readFile(memoryHistoryPath(env.appDataDir));
  return pressureCheck(text ? parseMemoryHistory(text) : [], Math.floor(env.now() / 1000));
}

// ───────────────────────────── services ─────────────────────────────

export interface LaunchctlRow {
  /** `null` = not running now. */
  pid: number | null;
  /** Last exit status; negative = killed by that signal. */
  status: number | null;
  label: string;
}

/** `launchctl list`: `PID<TAB>Status<TAB>Label`, `-` for none. */
export function parseLaunchctlList(text: string): LaunchctlRow[] {
  const out: LaunchctlRow[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^(-|\d+)\t(-|-?\d+)\t(\S.*)$/);
    if (!m) continue;
    out.push({ pid: m[1] === "-" ? null : Number(m[1]), status: m[2] === "-" ? null : Number(m[2]), label: m[3]!.trim() });
  }
  return out;
}

export interface UserAgent {
  label: string;
  /** The executable the plist names; `null` when it names none. */
  program: string | null;
  /** launchd starts it again when it exits (`KeepAlive` true or a condition). */
  keepAlive: boolean;
}

/** A plist converted to JSON (`plutil -convert json`); `null` when it has no label. */
export function agentFromPlist(json: unknown): UserAgent | null {
  if (typeof json !== "object" || json === null) return null;
  const p = json as Record<string, unknown>;
  if (typeof p.Label !== "string") return null;
  const args = Array.isArray(p.ProgramArguments) ? p.ProgramArguments : [];
  const program = typeof p.Program === "string" ? p.Program : typeof args[0] === "string" ? args[0] : null;
  const keepAlive = p.KeepAlive === true || (typeof p.KeepAlive === "object" && p.KeepAlive !== null);
  return { label: p.Label, program, keepAlive };
}

export interface ServicesFindings {
  /** Loaded, kept alive by launchd, and their last run failed: they keep respawning to fail again. */
  crashLoop: string[];
  /** Loaded, and the executable their plist names does not exist. */
  missing: string[];
  /** The user agents that are loaded. */
  loaded: number;
}

/**
 * How long a restarted agent must have been up before its previous failure stops counting. launchd keeps the
 * status of the LAST exit while the new run is alive, so a service killed once (an upgrade replacing its binary)
 * would otherwise read as looping until the next reboot.
 */
export const SETTLED_UPTIME_S = 600;

/** `ps -o pid=,etime=`: seconds up per pid; `etime` is `[[dd-]hh:]mm:ss`. */
export function parsePsUptimes(text: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\s+(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)\s*$/);
    if (!m) continue;
    const [days, hours, minutes, seconds] = [m[2], m[3], m[4], m[5]].map((v) => Number(v ?? 0));
    out.set(Number(m[1]), ((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!);
  }
  return out;
}

/**
 * What is wrong with the loaded user agents. `exists` answers for absolute program paths only; `uptimes` holds the
 * seconds up of the running pids, and a pid it does not know is judged on its last exit alone.
 */
export function servicesFindings(rows: readonly LaunchctlRow[], agents: readonly UserAgent[], exists: (path: string) => boolean, uptimes: ReadonlyMap<number, number> = new Map()): ServicesFindings {
  const byLabel = new Map(rows.map((r) => [r.label, r]));
  const out: ServicesFindings = { crashLoop: [], missing: [], loaded: 0 };
  for (const a of agents) {
    const row = byLabel.get(a.label);
    if (!row) continue;
    out.loaded++;
    if (a.program?.startsWith("/") && !exists(a.program)) { out.missing.push(a.label); continue; }
    const settled = row.pid !== null && (uptimes.get(row.pid) ?? 0) >= SETTLED_UPTIME_S;
    if (a.keepAlive && !settled && row.status !== null && row.status !== 0 && row.status !== SIGTERM_STATUS) out.crashLoop.push(a.label);
  }
  return out;
}

export function servicesCheck(f: ServicesFindings): SecurityCheck {
  const names = (l: string[]) => l.join(", ");
  if (f.missing.length > 0) {
    return coded("services", "warn", clip(`Servizi senza eseguibile: ${names(f.missing)}`), { code: "services.missing", params: { n: f.missing.length, names: names(f.missing) } });
  }
  if (f.crashLoop.length > 0) {
    return coded("services", "warn", clip(`Servizi che ripartono e falliscono: ${names(f.crashLoop)}`), { code: "services.crashLoop", params: { n: f.crashLoop.length, names: names(f.crashLoop) } });
  }
  return coded("services", "ok", `${f.loaded} servizi utente regolari`, { code: "services.ok", params: { n: f.loaded } });
}

export async function servicesProbe(env: ProbeEnv): Promise<SecurityCheck | null> {
  if (env.platform !== "darwin") return null;
  const dir = posix.join(env.homeDir ?? homedir(), "Library", "LaunchAgents");
  const files = (await env.listDir(dir))?.filter((f) => f.endsWith(".plist")).slice(0, MAX_AGENTS) ?? [];
  // No user agent: nothing to judge, and an `ok` here would turn a machine nobody could read into a healthy one.
  if (files.length === 0) return null;
  const list = await env.run(["launchctl", "list"]);
  if (!succeeded(list)) return unknownCheck("services", "Servizi", whyNoAnswer(list));
  const agents = (await Promise.all(files.map(async (f) => {
    const r = await env.run(["plutil", "-convert", "json", "-o", "-", posix.join(dir, f)]);
    if (!succeeded(r)) return null;
    try { return agentFromPlist(JSON.parse(r.stdout)); } catch { return null; }
  }))).filter((a): a is UserAgent => a !== null);
  const present = new Map<string, boolean>();
  await Promise.all(agents.map(async (a) => {
    if (a.program?.startsWith("/") && !present.has(a.program)) present.set(a.program, (await env.mtimeMs(a.program)) !== null);
  }));
  const rows = parseLaunchctlList(list.stdout);
  const exists = (p: string) => present.get(p) ?? true;
  // The age of a process is asked only for the agents that would be reported.
  const suspects = new Set(servicesFindings(rows, agents, exists).crashLoop);
  const pids = rows.flatMap((r) => (r.pid !== null && suspects.has(r.label) ? [r.pid] : []));
  const ps = pids.length > 0 ? await env.run(["ps", "-o", "pid=,etime=", "-p", pids.join(",")]) : null;
  return servicesCheck(servicesFindings(rows, agents, exists, ps && succeeded(ps) ? parsePsUptimes(ps.stdout) : undefined));
}

// ───────────────────────────── backup ─────────────────────────────

/** The time a line names: epoch seconds, epoch ms or an ISO date; `null` if it names none. */
export function parseBackupTime(line: string): number | null {
  const t = line.trim();
  if (/^\d{10}(\.\d+)?$/.test(t)) return Math.floor(Number(t) * 1000);
  if (/^\d{13}$/.test(t)) return Number(t);
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The backup check from the command's answer: a failed or hung command is a
 * warning; with a max age, the last line of its output is the time of the last
 * backup, and older than the max age is a warning.
 */
export function backupVerdict(r: RunResult, maxAgeHours: number, nowMs: number): SecurityCheck {
  if (r.timedOut) return coded("backup", "warn", "Controllo del backup senza risposta in tempo", { code: "backup.timeout" });
  if (r.missing || r.code !== 0) {
    return coded("backup", "warn", clip(`Controllo del backup fallito (uscita ${r.code ?? "?"})`), { code: "backup.failed", params: { code: r.code ?? "?" } });
  }
  if (maxAgeHours <= 0) return coded("backup", "ok", "Backup verificato", { code: "backup.ok" });
  const last = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
  const at = parseBackupTime(last);
  if (at === null) return unknownCheck("backup", "Backup", "risposta non riconosciuta");
  const hours = Math.max(0, Math.floor((nowMs - at) / 3600_000));
  const status = nowMs - at > maxAgeHours * 3600_000 ? "warn" : "ok";
  return coded("backup", status, `Ultimo backup di ${hours} ore fa`, { code: "backup.age", params: { hours } });
}

export async function backupProbe(env: ProbeEnv): Promise<SecurityCheck | null> {
  const command = env.machineHealth?.backupCheckCommand ?? "";
  if (!command) return null;
  const argv = env.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", command] : ["/bin/sh", "-c", command];
  return backupVerdict(await env.run(argv, BACKUP_TIMEOUT_MS), env.machineHealth!.backupMaxAgeHours, env.now());
}

/** The optional checks, in a fixed order; a probe that throws becomes an `unknown`, never an exception. */
export async function optionalHealthChecks(env: ProbeEnv): Promise<SecurityCheck[]> {
  const probes: Array<[CheckKey, (e: ProbeEnv) => Promise<SecurityCheck | null>]> = [
    ["pressure", pressureProbe], ["services", servicesProbe], ["backup", backupProbe],
  ];
  const out = await Promise.all(probes.map(async ([key, probe]) => {
    try { return await probe(env); } catch { return unknownCheck(key, "Controllo", "lettura non riuscita"); }
  }));
  return out.filter((c): c is SecurityCheck => c !== null);
}
