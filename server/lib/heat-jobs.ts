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

export interface HeatRow { pid: number; ppid: number; command: string; cpuPct: number }

export interface HeatOwners {
  /** The server's own pid: everything below it was started by Topics. */
  serverPid: number;
  /** Session key → the pids it owns (CLI, detached processes, commands). */
  sessions: ReadonlyMap<string, readonly number[]>;
  /** Folders of the projects and worktrees Topics knows: they only name a process's project. */
  roots: readonly string[];
  /** The sessions that are a person's own shell: nothing below them is an agent's. */
  personal?: ReadonlySet<string>;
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

/** The tool a command line runs: `node …/bin/tsc -p x` is `tsc`, `swift build` is `swift-build`. */
export function toolName(command: string): string {
  const words = command.trim().split(/\s+/);
  let name = base(words[0] ?? "");
  if (RUNTIMES.has(name)) {
    const script = words.slice(1).find((w) => !w.startsWith("-") && w !== "run" && w !== "x");
    if (script) name = base(script).replace(/\.(?:c|m)?js$/, "");
  }
  if ((name === "swift" || name === "go" || name === "vite") && words.includes("build")) return `${name}-build`;
  return name;
}

export function classifyCommand(command: string): HeatKind {
  if (TEST.test(command)) return "test";
  const name = toolName(command);
  return COMPILERS.has(name) || name.endsWith("-build") ? "compile" : "other";
}

/** Below this share of a core an app is not what heats the computer. */
const APP_MIN_CPU_PCT = 50;

/**
 * The app that weighs most, by the name a person knows it by, with every process of it counted together: a browser is
 * thirty processes and none of them stands out alone. Null when none does.
 */
export function heaviestApp(rows: readonly HeatRow[]): string | null {
  const byApp = new Map<string, number>();
  for (const { command, cpuPct } of rows) {
    const app = /\/([^/]+)\.app\//.exec(command)?.[1];
    if (app) byApp.set(app, (byApp.get(app) ?? 0) + cpuPct);
  }
  const [name, cpu] = [...byApp].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  // «Google Chrome» is Chrome to everybody.
  return cpu >= APP_MIN_CPU_PCT ? name.replace(/^(?:Google|Microsoft|Adobe) /, "") : null;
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
    let at: HeatRow | undefined = row;
    for (let depth = 0; at && depth < 32; depth++) {
      sessionKey ??= sessionOfPid.get(at.pid) ?? null;
      const command = at.command;
      root ??= owners.roots.find((r) => command.includes(`${r}/`)) ?? null;
      if (at.pid === owners.serverPid) { underServer = true; break; }
      if (classifyCommand(command) === "test") underTest = true;
      at = at.ppid > 1 ? byPid.get(at.ppid) : undefined;
    }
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
  terminals: readonly { id: string; parentSessionKey: string | null }[];
  /** The terminals running an agent CLI. */
  agents: readonly string[];
}

/**
 * The sessions that are a person's own shell: opened by no agent, running no
 * agent CLI. Remembered after they close, because what was left in one with
 * `nohup` stays on its account and is still the person's. A server restart
 * forgets them and the lineage with them, so nothing is attributed to them either.
 */
export function createPersonalShells(list: () => TerminalList): () => ReadonlySet<string> {
  const seen = new Set<string>();
  return () => {
    const { terminals, agents } = list();
    const running = new Set(agents);
    for (const t of terminals) if (!t.parentSessionKey && !running.has(t.id)) seen.add(t.id);
    // Listed before its CLI was known: an agent's after all.
    for (const id of running) seen.delete(id);
    return seen;
  };
}
