/**
 * Orphaned offload rounds (card 97876446). A round is a folder `<repo>_<hash>` under the machine's
 * offload root, left behind when the job that used it died or was never collected. It is an orphan
 * when no live process names its path in its command line AND nothing in it changed for the
 * declared idle time. Both values come from the machine's row (`offload_root`,
 * `offload_orphan_after_min`); with no root the cleanup is off.
 */
import { readdir, stat, rm } from "node:fs/promises";
import { join } from "node:path";
import { SPAWN_TIMEOUT, runBounded } from "../../scripts/lib/git/bounded-spawn";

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
  // Without a trustworthy process list every round looks unused: skip the whole pass instead of
  // deleting folders a live job may be working in. A running machine always has processes, so an
  // empty list is a failed read too.
  let lines: string[];
  try {
    lines = await deps.commandLines();
  } catch {
    return out;
  }
  if (lines.length === 0) return out;
  const orphans = pickOrphans(await deps.listRounds(cfg.root), lines, deps.now(), cfg.afterMin);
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

/** Throws unless the command exited 0 in time: a deadline leaves partial output that must not be trusted. */
const runText = (run: typeof runBounded) => async (argv: string[]) => {
  const r = await run(argv, { timeoutMs: SPAWN_TIMEOUT.query });
  if (r.spawnFailed || r.timedOut || r.exitCode !== 0) throw new Error(`process list unavailable: ${argv[0]}`);
  return r.stdout;
};

export function realOffloadDeps(run: typeof runBounded = runBounded): OffloadSweepDeps {
  const runList = runText(run);
  const windows = process.platform === "win32";
  return {
    now: () => Date.now(),
    remove: (path) => rm(path, { recursive: true, force: true, maxRetries: 2 }),
    commandLines: async () => {
      const text = windows
        ? await runList(["powershell.exe", "-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }"])
        : await runList(["ps", "-axww", "-o", "args="]);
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
