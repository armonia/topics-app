/**
 * WHO IS USING A CACHE RIGHT NOW. Asked just before clearing, and "I do not
 * know" always reads as "in use": a cache kept one more day costs nothing, one
 * pulled from under a running program breaks it.
 */
import { spawnBounded } from "./bounded-spawn";

export interface MachineUse {
  /** Every running command line. */
  commands: string[];
  /** The command lines started less than an hour ago. */
  startedLately: string[];
  /** Every path a process holds: open files, working folders, loaded programs. */
  heldPaths: string[];
}

async function lines(argv: string[], timeoutMs: number): Promise<string[] | null> {
  try {
    const child = spawnBounded(argv, { timeoutMs });
    const out = await new Response(child.stdout).text();
    await child.exited;
    // lsof exits 1 over a single process it may not read: the list is still good. A cut one is not.
    return child.timedOut || out.trim() === "" ? null : out.split("\n");
  } catch {
    return null;
  }
}

/** One reading of the whole machine, or null when either half is missing. */
export async function readMachineUse(): Promise<MachineUse | null> {
  if (process.platform === "win32") return null;
  const [processes, held] = await Promise.all([
    lines(["ps", "-Ao", "etime=,command="], 20_000),
    lines(["lsof", "-nP", "-Fn"], 60_000),
  ]);
  if (!processes || !held) return null;
  const rows = processes.flatMap((l) => {
    const row = /^\s*(\S+)\s+(.*)$/.exec(l);
    return row ? [{ age: row[1]!, command: row[2]!.trim() }] : [];
  });
  const heldPaths = held.filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
  // This server alone holds dozens of files: a list with none is a reading that failed.
  return heldPaths.length === 0 ? null : {
    commands: rows.map((r) => r.command),
    // `ps` writes the age as mm:ss, and adds the hours only from the first one on.
    startedLately: rows.filter((r) => /^\d+:\d+$/.test(r.age)).map((r) => r.command),
    heldPaths,
  };
}

const inside = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

/** True when a process holds something under `dir`, or names it in its command line. */
export function isHeld(dir: string, use: MachineUse): boolean {
  // macOS lists `/tmp` and `/var` files under `/private`.
  const names = [dir, `/private${dir}`, dir.replace(/^\/private(?=\/)/, "")];
  return use.heldPaths.some((p) => names.some((d) => inside(p, d)))
    || use.commands.some((c) => names.some((d) => c.includes(`${d}/`) || c.endsWith(d) || c.includes(`${d} `)));
}

/** The words with which each tool fills its cache: an install halfway reads files it has not opened yet. */
const INSTALLING: Record<string, RegExp> = {
  npm: /(^|[/\s])(npm|npm-cli\.js)\s+(.*\s)?(install|i|ci|add|update)(\s|$)/,
  pnpm: /(^|[/\s])(pnpm|pnpm\.c?js)\s+(.*\s)?(install|i|add|update|up|fetch)(\s|$)/,
  bun: /(^|[/\s])bun\s+(.*\s)?(install|i|add|update|ci)(\s|$)/,
  uv: /(^|[/\s])uv\s+(.*\s)?(sync|pip|add|venv|build)(\s|$)/,
  pip: /(^|[/\s])pip3?(\.\d+)?\s+(.*\s)?(install|download|wheel)(\s|$)/,
  "go-build": /(^|[/\s])go\s+(build|run|test|install|vet)(\s|$)/,
};

/**
 * The words that install a program and then stay alive as long as it runs. They
 * count only in their first hour: a dev server started days ago with `npx`
 * would otherwise keep the cache "in use" for ever.
 */
const LAUNCHING: Record<string, RegExp> = {
  npm: /(^|[/\s])((npm|npm-cli\.js)\s+(.*\s)?(exec|x)|npx|npx-cli\.js)(\s|$)/,
  pnpm: /(^|[/\s])((pnpm|pnpm\.c?js)\s+(.*\s)?dlx|pnpx)(\s|$)/,
  bun: /(^|[/\s])(bun\s+(.*\s)?x|bunx)(\s|$)/,
  uv: /(^|[/\s])(uv\s+(.*\s)?(run|tool)|uvx)(\s|$)/,
};

/** True when the tool of this entry may be filling its cache right now. */
export function isFilling(id: string, use: MachineUse): boolean {
  return use.commands.some((c) => INSTALLING[id]?.test(c) === true)
    || use.startedLately.some((c) => LAUNCHING[id]?.test(c) === true);
}
