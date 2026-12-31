/**
 * WHO IS USING A CACHE RIGHT NOW. Asked just before clearing, and "I do not
 * know" always reads as "in use": a cache kept one more day costs nothing, one
 * pulled from under a running program breaks it.
 *
 * A reading that failed, was cut short or misses one of our own processes is
 * "I do not know", never a shorter list.
 */
import { basename } from "node:path";
import { runBounded } from "../../scripts/lib/git/bounded-spawn";

interface RunningCommand {
  command: string;
  /** Started less than an hour ago. */
  lately: boolean;
}

export interface MachineUse {
  commands: RunningCommand[];
  /** Every path a process holds: open files, working folders, loaded programs. */
  heldPaths: string[];
}

interface ProcessRow extends RunningCommand { pid: string; ours: boolean }

/** The whole answer of a command that ended well by itself, or null. */
async function answer(argv: string[], timeoutMs: number): Promise<string | null> {
  const r = await runBounded(argv, { timeoutMs, env: { ...process.env } });
  return r.exitCode === 0 && r.stdout.endsWith("\n") ? r.stdout : null;
}

async function processes(): Promise<ProcessRow[] | null> {
  // `-ww`: a `COLUMNS` in the environment would cut the command lines.
  const out = await answer(["ps", "-ww", "-Ao", "pid=,uid=,stat=,etime=,command="], 20_000);
  if (out === null) return null;
  const uid = String(process.getuid?.());
  return out.split("\n").flatMap((l) => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(l);
    // A process that ended and waits for its parent holds nothing, and lsof does not list it.
    if (!row || row[3]!.startsWith("Z")) return [];
    // `ps` writes the age as mm:ss, and adds the hours only from the first one on.
    return [{ pid: row[1]!, ours: row[2] === uid, lately: /^\d+:\d+$/.test(row[4]!), command: row[5]!.trim() }];
  });
}

/** lsof writes the bytes it cannot print as `\xc3\xa8`: with no locale, as under launchd, every accent. */
function readable(path: string): string {
  return path.replace(/(?:\\x[0-9a-f]{2})+/gi, (run) => Buffer.from(run.replaceAll("\\x", ""), "hex").toString());
}

/** One reading of the whole machine, or null when any part of it is missing. */
export async function readMachineUse(): Promise<MachineUse | null> {
  if (process.platform === "win32") return null;
  const before = await processes();
  const held = before && await answer(["lsof", "-nP", "-Fpn"], 60_000);
  const after = held && await processes();
  if (!before || !held || !after) return null;
  const lines = held.split("\n");
  const seen = new Set(lines.filter((l) => l.startsWith("p")).map((l) => l.slice(1)));
  // Ours and alive both before and after: lsof must have looked at it.
  const alive = new Set(after.map((p) => p.pid));
  if (before.some((p) => p.ours && alive.has(p.pid) && !seen.has(p.pid))) return null;
  return {
    commands: [...before, ...after].map(({ command, lately }) => ({ command, lately })),
    heldPaths: lines.filter((l) => l.startsWith("n/")).map((l) => readable(l.slice(1))),
  };
}

/** True when a process holds something under `dir` (a resolved path), or names it in its command line. */
export function isHeld(dir: string, use: MachineUse): boolean {
  return use.heldPaths.some((p) => p === dir || p.startsWith(`${dir}/`)) || use.commands.some((c) => c.command.includes(dir));
}

/**
 * How each tool looks among the processes. An install halfway reads files it has
 * not opened yet, so the tool alive is enough, whatever it was asked to do.
 * `launches` are the words that start a program and then only wait for it: they
 * count in their first hour, or a dev server would keep the cache for ever.
 */
const TOOLS: Record<string, { name: RegExp; launches?: RegExp }> = {
  npm: { name: /^(npm|npx|npm-cli\.js|npx-cli\.js)$/, launches: /^(exec|x|run|run-script|start|test)$/ },
  pip: { name: /^(pip[\d.]*|pipx|__pip-runner__\.py)$/ },
  "go-build": { name: /^go$/, launches: /^(run|tool)$/ },
};

/** What may stand before the tool on a command line: an interpreter, a wrapper, their options. Anything else is a program that only mentions it. */
const BEFORE_THE_TOOL = /^(-.*|\d+|\w+=.*|(node|bun|python[\d.]*|sh|bash|zsh|sudo|nice|env)$)/i;

/** True when the tool of this entry may be reading or filling its cache right now. An entry with no such rule is always busy. */
export function isToolBusy(id: string, use: MachineUse): boolean {
  const tool = TOOLS[id];
  if (!tool) return true;
  return use.commands.some(({ command, lately }) => {
    // `npm ci`, `node …/npm-cli.js ci`, `python3 -I -m pip install`.
    const words = command.split(/\s+/);
    const at = words.findIndex((w) => !BEFORE_THE_TOOL.test(basename(w)));
    if (at < 0 || !tool.name.test(basename(words[at]!))) return false;
    const asked = words.slice(at + 1).find((w) => !w.startsWith("-")) ?? "";
    const launcher = /^npx/.test(basename(words[at]!)) || tool.launches?.test(asked) === true;
    return lately || !launcher;
  });
}
