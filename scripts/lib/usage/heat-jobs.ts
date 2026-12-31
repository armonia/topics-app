/**
 * WHICH PROCESSES ON THE MACHINE ARE AN AGENT'S HEAVY WORK, and which of them
 * may safely be slowed. Pure: the process table comes in, a list goes out.
 *
 * «An agent's» means born of a chat or a card: under a session's CLI, under the
 * server, or detached by a chat (`lib/detached-lineage`). A folder name in a
 * command line proves nothing: the person builds in the same projects from their
 * own terminal, and what they start is never touched.
 *
 * A test run is never slowed or paused: its per-case deadlines would turn a
 * slow machine into a red result that means nothing.
 */

import { statSync } from "node:fs";

import type { HeatWeight } from "../../../shared/machine-heat";

export interface HeatRow {
  pid: number;
  ppid: number;
  /** Process group, when the table's reader could tell. */
  pgid?: number;
  command: string;
  cpuPct: number;
}

export interface HeatOwners {
  /** The server's own pid: everything below it was started by Topics. */
  serverPid: number;
  /** Session key → the pids it owns (CLI, detached processes, commands). */
  sessions: ReadonlyMap<string, readonly number[]>;
  /** Folders of the projects and worktrees Topics knows: they only name a process's project. */
  roots: readonly string[];
  /** The sessions that are a person's own shell: nothing below them is an agent's. */
  personal?: ReadonlySet<string>;
  /** What the person left running in a shell that now runs an agent: still theirs, with all below it. */
  personalJobs?: ReadonlySet<number>;
}

export type HeatKind = "compile" | "test" | "other";

export interface HeatProcess {
  pid: number;
  command: string;
  name: string;
  kind: HeatKind;
  cpuPct: number;
  sessionKey: string | null;
  /** The known project folder it works in, when the command line names one. */
  root: string | null;
}

const TEST = /\b(?:vitest|jest|playwright|pytest|xctest)\b|\b(?:bun|npm|pnpm|yarn)\s+(?:run\s+)?(?:test|e2e)\b|\b(?:cargo\s+(?:nextest|test)|swift\s+test|go\s+test|node\s+--test)\b|\bxcodebuild\b.*\btest\b/;
const COMPILERS = new Set([
  "swiftc", "swift-build", "swift-frontend", "swift-driver", "xcodebuild", "rustc", "cargo", "clang", "gcc", "g++",
  "tsc", "tsgo", "eslint", "knip", "esbuild",
]);
/** Static checks among them: a person calls these a check, not a build. */
const CHECKERS = new Set(["tsc", "tsgo", "eslint", "knip"]);
/** A runtime that carries the real tool as its first script argument. */
const RUNTIMES = new Set(["node", "bun", "bunx", "npx"]);

const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

/** The most spaces looked past for the end of a path. */
const SPACES_IN_A_PATH = 8;

function isFile(path: string): boolean {
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false; }
  catch { return false; }
}

/**
 * The path `text` starts with. `ps` quotes nothing, so a folder with a space («Application Support») cuts it: the first
 * longer piece that is a file on disk is the whole of it. None found: the first word.
 */
function leadingPath(text: string): string {
  const first = text.split(/\s/, 1)[0]!;
  if (!first.startsWith("/") || isFile(first)) return first;
  let end = first.length;
  for (let spaces = 0; spaces < SPACES_IN_A_PATH && text[end] === " "; spaces++) {
    const word = text.slice(end + 1).split(" ", 1)[0]!;
    // A new argument: the path ended before it.
    if (word.startsWith("-") || word.startsWith("/")) break;
    end += 1 + word.length;
    if (isFile(text.slice(0, end))) return text.slice(0, end);
  }
  return first;
}

/** The tool a command line runs: `node …/bin/tsc -p x` is `tsc`, `swift build` is `swift-build`. */
export function toolName(command: string): string {
  const line = command.trim();
  const program = leadingPath(line);
  const rest = line.slice(program.length);
  const words = rest.split(/\s+/).filter(Boolean);
  let name = base(program);
  if (RUNTIMES.has(name)) {
    const script = words.find((w) => !w.startsWith("-") && w !== "run" && w !== "x");
    if (script) name = base(leadingPath(rest.slice(rest.indexOf(script)))).replace(/\.(?:c|m)?js$/, "");
  }
  if ((name === "swift" || name === "go" || name === "vite") && words.includes("build")) return `${name}-build`;
  return name;
}

/** Percent of one core. Below it a process is waiting: it is not timed or named, and no brake stops its job. */
export const ON_CPU_PCT = 20;

/** Whether stopping work of this weight would give this computer anything back. */
export const loadsThisComputer = (localCpu: number): boolean => localCpu >= ON_CPU_PCT;

/**
 * A pid, everything below it, and the group it leads: a child left behind by a
 * subshell is reparented to init, and a stop to the group still reaches it.
 */
export function treeOf(rows: readonly HeatRow[], root: number): Set<number> {
  const tree = new Set([root]);
  for (const r of rows) if (r.pgid === root) tree.add(r.pid);
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) if (tree.has(r.ppid) && !tree.has(r.pid)) { tree.add(r.pid); grew = true; }
  }
  return tree;
}

/** The pids of the launches to another machine and of everything they start. */
export function launchedElsewhere(rows: readonly HeatRow[], launcher = ""): Set<number> {
  const elsewhere = new Set<number>();
  for (const r of rows) {
    if (!elsewhere.has(r.pid) && isRemoteLaunch(r.command, launcher)) for (const pid of treeOf(rows, r.pid)) elsewhere.add(pid);
  }
  return elsewhere;
}

/** What a tree loads THIS computer, in percent of one core. */
export function localCpuPct(rows: readonly HeatRow[], tree: ReadonlySet<number>, elsewhere: ReadonlySet<number>): number {
  return rows.reduce((n, r) => (tree.has(r.pid) && !elsewhere.has(r.pid) ? n + r.cpuPct : n), 0);
}

/**
 * The one rule of who a brake may stop, asked by the budget governor as the heat
 * ladder asks it of its jobs: a command that loads this computer. One in
 * `stopped` stays listed, or nobody would continue it: stopped, it weighs nothing.
 */
export function weighingCommands<T extends { id: string; pid: number }>(commands: readonly T[], rows: readonly HeatRow[], launcher: string, stopped: readonly string[]): T[] {
  const elsewhere = launchedElsewhere(rows, launcher);
  return commands.filter((run) => stopped.includes(run.id) || loadsThisComputer(localCpuPct(rows, treeOf(rows, run.pid), elsewhere)));
}

/** The command that routes work to another machine; `offload-guard.json` may name one more. */
const LAUNCHER = "offload";
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const SCRIPT_END = /\.(?:sh|py|ts|[cm]?js)$/;

/**
 * Whether a process is a launch to another machine, so it and what it starts do
 * their work elsewhere. A shell given its text (`-c`) is not: that text may run
 * anything beside the launch, which is then a process of its own.
 */
export function isRemoteLaunch(command: string, launcher = ""): boolean {
  const words = command.trim().split(/\s+/);
  let name = base(words[0] ?? "");
  const shell = SHELLS.has(name);
  if (shell || RUNTIMES.has(name) || /^python[\d.]*$/i.test(name)) {
    const at = words.findIndex((w, i) => i > 0 && !w.startsWith("-") && w !== "run" && w !== "x");
    if (at < 0 || (shell && words.slice(1, at).some((w) => /^-[a-z]*c/.test(w)))) return false;
    name = base(words[at]!);
  }
  name = name.replace(SCRIPT_END, "");
  return name === LAUNCHER || (launcher !== "" && name === base(launcher).replace(SCRIPT_END, ""));
}

export function classifyCommand(command: string): HeatKind {
  if (TEST.test(command)) return "test";
  const name = toolName(command);
  return COMPILERS.has(name) || name.endsWith("-build") ? "compile" : "other";
}

/** Below this share of a core an app is not what heats the computer. */
export const STANDS_OUT_CPU_PCT = 50;

/** What comes with the operating system. */
const SYSTEM_FOLDER = /^\/(?:System\/(?!Applications\/)|usr\/libexec\/|usr\/sbin\/|sbin\/|usr\/lib\/systemd\/)/;

/** CPU of processes born and gone between two readings, percent of one core: short commands are in no row. */
export interface GoneCpu { server: number; agents: number }

export interface Heaviest extends HeatWeight { cpuPct: number }

/** Whose a process that is no agent's is. */
function ownerOf(command: string): HeatWeight {
  if (SYSTEM_FOLDER.test(command)) return { kind: "system", name: "" };
  // The tools inside Xcode are not the Xcode a person has open.
  const app = command.includes("/Contents/Developer/") ? undefined : /\/([^/]+)\.app\//.exec(command)?.[1];
  if (app === "Topics") return { kind: "topics", name: "" };
  // «Google Chrome» is Chrome to everybody.
  return { kind: "program", name: app?.replace(/^(?:Google|Microsoft|Adobe) /, "") ?? toolName(command) };
}

/**
 * What weighs most over the whole table, every process of a group counted together: a browser is thirty processes and
 * none of them stands out alone. Topics and its agents are weighed like everybody else.
 */
export function heaviest(rows: readonly HeatRow[], agents: readonly HeatProcess[], serverPid: number, gone: GoneCpu): Heaviest | null {
  const ours = new Map(agents.map((p) => [p.pid, p]));
  const groups = new Map<string, Heaviest>();
  const add = ({ kind, name }: HeatWeight, cpuPct: number) => {
    const group = groups.get(`${kind}|${name}`);
    if (group) group.cpuPct += cpuPct; else groups.set(`${kind}|${name}`, { kind, name, cpuPct });
  };
  add({ kind: "topics", name: "" }, gone.server);
  add({ kind: "agents", name: "" }, gone.agents);
  for (const row of rows) {
    const p = ours.get(row.pid);
    // Below the server and of no chat: the server's own.
    if (p) add({ kind: causeKindOf(p) ?? (p.sessionKey ? "agents" : "topics"), name: "" }, row.cpuPct);
    else add(row.pid === serverPid ? { kind: "topics", name: "" } : ownerOf(row.command), row.cpuPct);
  }
  return [...groups.values()].reduce<Heaviest | null>((best, group) => (best && best.cpuPct >= group.cpuPct ? best : group), null);
}

/** What a person would call this process, or null when there is no word for it. */
export function causeKindOf(p: { name: string; kind: HeatKind }): "compile" | "check" | "test" | null {
  if (p.kind === "test") return "test";
  if (p.kind !== "compile") return null;
  return CHECKERS.has(p.name) ? "check" : "compile";
}

/**
 * The agent-owned processes of a table. A process below a test run is a test
 * run too (the compiler `cargo test` spawned is inside its deadline).
 */
export function agentProcesses(rows: readonly HeatRow[], owners: HeatOwners): HeatProcess[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const sessionOfPid = new Map<number, string>();
  for (const [sessionKey, pids] of owners.sessions) for (const pid of pids) sessionOfPid.set(pid, sessionKey);

  const out: HeatProcess[] = [];
  for (const row of rows) {
    if (row.pid === owners.serverPid) continue;
    let sessionKey: string | null = null;
    let underServer = false;
    let underTest = false;
    let root: string | null = null;
    let theirs = false;
    let at: HeatRow | undefined = row;
    for (let depth = 0; at && depth < 32; depth++) {
      if (owners.personalJobs?.has(at.pid)) { theirs = true; break; }
      sessionKey ??= sessionOfPid.get(at.pid) ?? null;
      const command = at.command;
      root ??= owners.roots.find((r) => command.includes(`${r}/`)) ?? null;
      if (at.pid === owners.serverPid) { underServer = true; break; }
      if (classifyCommand(command) === "test") underTest = true;
      // Reparented to init, it is still its group leader's work.
      at = at.ppid > 1 ? byPid.get(at.ppid) : at.pgid !== undefined && at.pgid !== at.pid ? byPid.get(at.pgid) : undefined;
    }
    if (theirs) continue;
    if (sessionKey ? owners.personal?.has(sessionKey) : !underServer) continue;
    out.push({
      pid: row.pid,
      command: row.command,
      name: toolName(row.command),
      kind: underTest ? "test" : classifyCommand(row.command),
      cpuPct: row.cpuPct,
      sessionKey,
      root,
    });
  }
  return out;
}

export interface TerminalList {
  terminals: readonly { id: string; parentSessionKey: string | null; pid?: number | null }[];
  /** The terminals running an agent CLI. */
  agents: readonly string[];
  /** The pid of each of those CLIs. */
  agentPids?: readonly number[];
  /** The process table, to see what is running in a person's shell. */
  rows?: readonly { pid: number; ppid: number; command: string }[];
  /** Session key → what it left detached. */
  detached?: ReadonlyMap<string, readonly number[]>;
}

export interface PersonalShells {
  /** Looks at the terminals open now and answers with every shell seen so far. */
  (): ReadonlySet<string>;
  /** What was seen running in them and is still alive. */
  jobs(): ReadonlySet<number>;
}

/** Every pid below the given ones. */
function below(rows: readonly { pid: number; ppid: number }[], roots: Iterable<number>): Set<number> {
  const seen = new Set(roots);
  const out = new Set<number>();
  for (let grew = true; grew;) {
    grew = false;
    for (const r of rows) if (seen.has(r.ppid) && !seen.has(r.pid)) { seen.add(r.pid); out.add(r.pid); grew = true; }
  }
  return out;
}

/**
 * The sessions that are a person's own shell: opened by no agent, running no
 * agent CLI. Remembered after they close, because what was left in one with
 * `nohup` stays on its account and is still the person's. What runs in one is
 * remembered process by process too: an agent's CLI started there later takes
 * the session, not the jobs the person had already started. A server restart
 * forgets them and the lineage with them, so nothing is attributed to them either.
 */
export function createPersonalShells(list: () => TerminalList): PersonalShells {
  const seen = new Set<string>();
  /** Pid → command, which tells a recycled pid. */
  const jobs = new Map<number, string>();
  const alive = new Set<number>();
  const look = (): ReadonlySet<string> => {
    const { terminals, agents, agentPids = [], rows = [], detached } = list();
    const running = new Set(agents);
    for (const t of terminals) if (!t.parentSessionKey && !running.has(t.id)) seen.add(t.id);
    // Listed before its CLI was known: an agent's after all.
    for (const id of running) seen.delete(id);
    if (rows.length > 0) {
      const byPid = new Map(rows.map((r) => [r.pid, r.command]));
      for (const [pid, command] of jobs) if (byPid.get(pid) !== command) jobs.delete(pid);
      const shells = terminals.flatMap((t) => (t.pid && seen.has(t.id) ? [t.pid] : []));
      const left = [...seen].flatMap((id) => detached?.get(id) ?? []);
      for (const pid of [...below(rows, shells), ...left]) {
        const command = byPid.get(pid);
        if (command !== undefined) jobs.set(pid, command);
      }
      // A CLI seen before it was known as one is nobody's job.
      for (const pid of [...agentPids, ...below(rows, agentPids)]) jobs.delete(pid);
      alive.clear();
      for (const pid of jobs.keys()) alive.add(pid);
    }
    return seen;
  };
  return Object.assign(look, { jobs: (): ReadonlySet<number> => alive });
}
