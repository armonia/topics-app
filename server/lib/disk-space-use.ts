/**
 * WHO IS USING A CACHE RIGHT NOW. Asked just before clearing, and "I do not
 * know" always reads as "in use": a cache kept one more day costs nothing, one
 * pulled from under a running program breaks it.
 */
import { spawnBounded } from "./bounded-spawn";

export interface MachineUse {
  /** Every running command line. */
  commands: string[];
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
  const [commands, held] = await Promise.all([
    lines(["ps", "-Ao", "command="], 20_000),
    lines(["lsof", "-nP", "-Fn"], 60_000),
  ]);
  if (!commands || !held) return null;
  const heldPaths = held.filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
  // This server alone holds dozens of files: a list with none is a reading that failed.
  return heldPaths.length === 0 ? null : { commands, heldPaths };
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
const FILLING: Record<string, RegExp> = {
  npm: /(^|[/\s])(npm|npx|npm-cli\.js|npx-cli\.js)\s+(.*\s)?(install|i|ci|add|update|exec)(\s|$)|(^|[/\s])npx(-cli\.js)?\s/,
  pnpm: /(^|[/\s])(pnpm|pnpm\.c?js|pnpx)\s+(.*\s)?(install|i|add|update|up|dlx|fetch)(\s|$)/,
  bun: /(^|[/\s])(bun\s+(.*\s)?(install|i|add|update|x|ci)|bunx)(\s|$)/,
  uv: /(^|[/\s])(uv\s+(.*\s)?(sync|pip|add|run|tool|venv|build)|uvx)(\s|$)/,
  pip: /(^|[/\s])pip3?(\.\d+)?\s+(.*\s)?(install|download|wheel)(\s|$)/,
  "go-build": /(^|[/\s])go\s+(build|run|test|install|vet)(\s|$)/,
};

/** True when the tool of this entry is filling its cache right now. */
export function isFilling(id: string, use: MachineUse): boolean {
  const pattern = FILLING[id];
  return pattern !== undefined && use.commands.some((c) => pattern.test(c));
}
