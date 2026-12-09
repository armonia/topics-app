/**
 * Orphaned offload rounds (card 97876446). A round is a folder `<repo>_<hash>` under the machine's
 * offload root, left behind when the job that used it died or was never collected. It is an orphan
 * when no live process names its path in its command line AND nothing in it changed for the
 * declared idle time. Both values come from the machine's row (`offload_root`,
 * `offload_orphan_after_min`); with no root the cleanup is off.
 */
import { readdir, stat, rm } from "node:fs/promises";
import { join } from "node:path";
import { SPAWN_TIMEOUT, spawnBounded } from "./bounded-spawn";

/** A job folder is `<repo>_<hash>`; helper folders (`pw-srv`, caches) never match, so they are never touched. */
const ROUND_NAME = /^.+_[0-9a-f]{6,}$/i;

export interface OffloadRound { name: string; path: string; mtimeMs: number }

export interface OffloadSweepDeps {
  listRounds: (root: string) => Promise<OffloadRound[]>;
  /** Command lines of every live process. */
  commandLines: () => Promise<string[]>;
  remove: (path: string) => Promise<void>;
  now: () => number;
}

const norm = (s: string) => s.replace(/\\/g, "/").toLowerCase();

/** Pure: which rounds are orphans. */
export function pickOrphans(rounds: OffloadRound[], lines: string[], now: number, afterMin: number): OffloadRound[] {
  const haystack = lines.map(norm);
  return rounds.filter((r) => {
    if (!ROUND_NAME.test(r.name)) return false;
    if (now - r.mtimeMs < afterMin * 60_000) return false;
    const needle = norm(r.path);
    return !haystack.some((l) => l.includes(needle));
  });
}

export async function sweepOffloadOrphans(
  cfg: { root: string | null; afterMin: number | null },
  deps: OffloadSweepDeps,
): Promise<{ removed: string[]; failed: string[] }> {
  const out = { removed: [] as string[], failed: [] as string[] };
  if (!cfg.root || !cfg.afterMin) return out;
  const orphans = pickOrphans(await deps.listRounds(cfg.root), await deps.commandLines(), deps.now(), cfg.afterMin);
  for (const o of orphans) {
    try {
      await deps.remove(o.path);
      out.removed.push(o.name);
    } catch {
      out.failed.push(o.name);
    }
  }
  return out;
}

/** Newest change among the folder and its direct children: a job writing in it keeps it young. */
async function newestChange(dir: string): Promise<number> {
  let newest = (await stat(dir)).mtimeMs;
  for (const e of await readdir(dir).catch(() => [] as string[])) {
    const m = await stat(join(dir, e)).then((s) => s.mtimeMs, () => 0);
    if (m > newest) newest = m;
  }
  return newest;
}

async function runText(argv: string[]): Promise<string> {
  const proc = spawnBounded(argv, { stdout: "pipe", stderr: "ignore", timeoutMs: SPAWN_TIMEOUT.query });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  return text;
}

export function realOffloadDeps(): OffloadSweepDeps {
  const windows = process.platform === "win32";
  return {
    now: () => Date.now(),
    remove: (path) => rm(path, { recursive: true, force: true, maxRetries: 2 }),
    commandLines: async () => {
      const text = windows
        ? await runText(["powershell.exe", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"])
        : await runText(["ps", "-axww", "-o", "args="]);
      return text.split(/\r?\n/).filter(Boolean);
    },
    listRounds: async (root) => {
      const names = await readdir(root).catch(() => [] as string[]);
      const rounds: OffloadRound[] = [];
      for (const name of names) {
        const path = join(root, name);
        const st = await stat(path).catch(() => null);
        if (st?.isDirectory()) rounds.push({ name, path, mtimeMs: await newestChange(path) });
      }
      return rounds;
    },
  };
}
