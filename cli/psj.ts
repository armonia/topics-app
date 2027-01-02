import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { basename } from "node:path";

export const PSJ_USAGE = `usage: topics psj [-a] [-n] [-x]
  (none)  user processes with readable names
  -a      include system processes
  -n      only processes listening on a port
  -x      only LAN exposures (0.0.0.0 / *)`;

export interface Proc { pid: number; user: string; cpu: number; mem: number; etime: string; cmd: string }
type Ports = Map<number, Map<string, boolean>>;

const SYSTEM_PREFIXES = ["/System/", "/usr/lib", "/usr/libexec", "/usr/sbin", "/sbin/", "/Library/Apple/", "/usr/bin/"];
const RUNTIMES = /(^|\/)(python[\d.]*|Python|node|bun|deno|ruby|perl|tsx|php|java|sh|bash|zsh)$/;

// lsof lives in /usr/sbin, which a non-interactive PATH (hooks, launchd, agents) lacks.
// Without it the table would be silently empty: a blind tool reporting "nothing exposed".
function sh(cmd: string, args: string[]): string {
  const env = { ...process.env, PATH: `${process.env.PATH ?? ""}:/usr/sbin:/sbin:/usr/bin:/bin` };
  const r = spawnSync(cmd, args, { encoding: "utf8", env, timeout: 20000 });
  return r.stdout ?? "";
}

export function parsePs(raw: string): Proc[] {
  const out: Proc[] = [];
  for (const line of raw.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f.length < 7) continue;
    const [pid, , user, cpu, rss, etime] = f;
    const cmd = line.trim().split(/\s+/).slice(6).join(" ");
    out.push({ pid: Number(pid), user, cpu: Number(cpu), mem: Number(rss) / 1024, etime, cmd });
  }
  return out;
}

/** pid -> port -> exposed to LAN. A dual-stack listener appears twice: one row per port, exposed if either is. */
export function parseListen(raw: string): Ports {
  const out: Ports = new Map();
  for (const line of raw.split("\n").slice(1)) {
    const f = line.split(/\s+/);
    if (f.length < 9) continue;
    const pid = Number(f[1]);
    if (!Number.isInteger(pid)) continue;
    const addr = f[f.length - 1] === "(LISTEN)" ? f[f.length - 2] : f[f.length - 1];
    const i = addr.lastIndexOf(":");
    if (i < 0) continue;
    const host = addr.slice(0, i);
    const port = addr.slice(i + 1);
    const lan = !(host.startsWith("127.0.0.1") || host.startsWith("[::1]"));
    const m = out.get(pid) ?? new Map<string, boolean>();
    m.set(port, (m.get(port) ?? false) || lan);
    out.set(pid, m);
  }
  return out;
}

function projectOf(path: string): string | null {
  const m = /Projects\/([^/\s]+)/.exec(path);
  return m ? m[1] : null;
}

/**
 * The executable: `ps` joins path and arguments with spaces, and
 * `Library/Application Support/` has one of its own, so the cut is the first
 * space after that folder.
 */
function executableOf(cmd: string): string {
  return /^\S*\/Library\/Application Support\/\S+/.exec(cmd)?.[0] ?? cmd.split(/\s+/)[0] ?? cmd;
}

/** Human name for a process: script > launchd label > app bundle > argv0. */
export function nameFor(pr: Proc, cwd: string, label?: string): { name: string; project: string } {
  const home = homedir();
  const exe = executableOf(pr.cmd);
  const argv = [exe, ...pr.cmd.slice(exe.length).trim().split(/\s+/).filter(Boolean)];
  const base = basename(exe);
  const am = /\/([^/]+)\.app\/Contents\/(?:MacOS|Resources)\//.exec(pr.cmd);
  let app = am ? am[1] : null;
  if (app && (app.includes(" Helper") || app.endsWith("Helper"))) app = `${app.split(" Helper")[0]} helper`;
  if (!RUNTIMES.test(base)) {
    const proj = projectOf(pr.cmd) ?? projectOf(cwd) ?? "";
    if (app) {
      const t = /--type=(\S+)/.exec(pr.cmd);
      return { name: app + (t ? ` [${t[1].split(".").pop()}]` : ""), project: proj };
    }
    return { name: base, project: proj };
  }
  let script: string | null = argv.slice(1).find((a) => !a.startsWith("-") && /\.(py|js|mjs|cjs|ts|tsx|sh|pl|rb)$/.test(a)) ?? null;
  if (!script) {
    const m = /-m\s+(\S+)/.exec(pr.cmd);
    if (m) script = `-m ${m[1]}`;
  }
  if (!script && argv.length > 1) script = argv[1];
  let proj = projectOf(script ?? "") ?? projectOf(cwd) ?? projectOf(pr.cmd);
  if (!proj && cwd && cwd !== "/" && cwd !== home) proj = basename(cwd.replace(/\/$/, ""));
  const short = label ? label.replace(/^com\.[a-z0-9-]+\./, "") : null;
  const b = base.toLowerCase();
  let name: string;
  if (short && script && /http\.server|^-m /.test(script)) name = `${b}:${short}`;
  else if (script) name = `${b}:${script.startsWith("-m") ? script : basename(script)}`;
  else if (short) name = `${b}:${short}`;
  else name = b;
  return { name, project: proj ?? "" };
}

function fmtMem(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)}G` : `${mb.toFixed(0)}M`;
}

export async function runPsj(args: string[]): Promise<{ code: number; out: string }> {
  if (args.includes("--help") || args.includes("-h")) return { code: 0, out: PSJ_USAGE };
  const showAll = args.includes("-a");
  const onlyNet = args.includes("-n");
  const onlyExposed = args.includes("-x");
  const procs = parsePs(sh("ps", ["-Ao", "pid=,ppid=,user=,%cpu=,rss=,etime=,command="]));
  const labels = new Map<number, string>();
  for (const line of sh("launchctl", ["list"]).split("\n").slice(1)) {
    const p = line.split("\t");
    if (p.length >= 3 && /^\d+$/.test(p[0])) labels.set(Number(p[0]), p[2]);
  }
  const rawPorts = sh("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"]);
  let warning = "";
  if (!rawPorts.trim()) {
    // Empty output means lsof did not speak, not "no ports open": say so instead of reporting a false all-clear.
    if (onlyNet || onlyExposed) return { code: 2, out: "psj: lsof returned nothing, ports were NOT checked" };
    warning = "psj: lsof returned nothing, ports were NOT checked\n";
  }
  const ports = parseListen(rawPorts);
  const me = process.env.USER ?? "";
  const keep = procs.filter((p) => {
    if (showAll) return true;
    if (p.user !== me && !ports.has(p.pid)) return false;
    if (SYSTEM_PREFIXES.some((s) => p.cmd.startsWith(s))) return false;
    return !(p.cmd.includes("/System/Library/") || p.cmd.includes(".appex/"));
  });
  const cwds = new Map<number, string>();
  if (keep.length) {
    let cur = 0;
    for (const line of sh("lsof", ["-a", "-d", "cwd", "-Fpn", "-p", keep.map((p) => p.pid).join(",")]).split("\n")) {
      if (line.startsWith("p")) cur = Number(line.slice(1));
      else if (line.startsWith("n")) cwds.set(cur, line.slice(1));
    }
  }
  interface Row { pr: Proc; name: string; project: string; ports: string; n: number }
  let rows: Row[] = [];
  for (const pr of keep) {
    const pl = [...(ports.get(pr.pid) ?? new Map<string, boolean>()).entries()].sort((a, b) => a[0].localeCompare(b[0]));
    if (onlyNet && !pl.length) continue;
    if (onlyExposed && !pl.some(([, lan]) => lan)) continue;
    const { name, project } = nameFor(pr, cwds.get(pr.pid) ?? "", labels.get(pr.pid));
    rows.push({ pr, name, project, ports: pl.map(([p, lan]) => (lan ? `${p}!` : p)).join(","), n: 1 });
  }
  if (!showAll) {
    // Same-named processes without a port (browser helpers) collapse into one row with summed CPU and memory.
    const merged = new Map<string, Row>();
    const kept: Row[] = [];
    for (const r of rows) {
      if (r.ports || r.name === "<defunct>") { kept.push(r); continue; }
      const k = `${r.name}\0${r.project}`;
      const g = merged.get(k);
      if (g) { g.n++; g.pr = { ...g.pr, cpu: g.pr.cpu + r.pr.cpu, mem: g.pr.mem + r.pr.mem }; }
      else merged.set(k, { ...r, pr: { ...r.pr } });
    }
    rows = [...kept, ...merged.values()];
  }
  rows.sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
  const label = (r: Row) => r.name + (r.n > 1 ? ` ×${r.n}` : "");
  const wName = Math.max(4, ...rows.map((r) => label(r).length));
  const wProj = Math.max(7, ...rows.map((r) => r.project.length));
  const lines = [`${"PID".padStart(6)}  ${"NAME".padEnd(wName)}  ${"PROJECT".padEnd(wProj)}  ${"PORTS".padEnd(14)} ${"CPU".padStart(5)} ${"RSS".padStart(6)}  UPTIME`];
  for (const r of rows) {
    lines.push(`${String(r.pr.pid).padStart(6)}  ${label(r).padEnd(wName)}  ${r.project.padEnd(wProj)}  ${r.ports.padEnd(14)} ${r.pr.cpu.toFixed(1).padStart(5)} ${fmtMem(r.pr.mem).padStart(6)}  ${r.pr.etime}`);
  }
  const exp = rows.filter((r) => r.ports.includes("!"));
  if (exp.length && !onlyExposed) {
    lines.push("", `! ${exp.length} listening on all interfaces (LAN):`);
    for (const r of exp) {
      lines.push(`    ${String(r.pr.pid).padStart(6)}  ${r.name}  ->  ${r.ports.split(",").filter((p) => p.endsWith("!")).map((p) => p.slice(0, -1)).join(", ")}`);
    }
  }
  return { code: 0, out: warning + lines.join("\n") };
}
