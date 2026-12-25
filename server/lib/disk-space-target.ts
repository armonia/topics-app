/**
 * THE ONE RULE OF WHAT MAY BE CLEARED. An entry goes only when all of this
 * holds; when one part cannot be shown to hold, the entry is only shown.
 *
 * A. One path. The folder measured, the one checked and the one the command
 *    empties are the same resolved folder, and it is HANDED to the command: a
 *    tool left to find its cache by itself may find another one.
 * B. Nothing outside it. Only commands whose source removes files under that
 *    folder alone.
 * C. It looks like that cache. A closed list of names, not a list of forbidden
 *    ones: a project, or anything a person put there, does not fit it.
 * D. Nobody uses it, read on the whole folder (`disk-space-use.ts`). This can be
 *    known only for a cache its own tool alone reads. Where programs RUN from
 *    the cache (npx, bun, uv, pnpm) it cannot: node closes a file once it has
 *    loaded it and may rename its process, so a program can live there with
 *    nothing to show it. Those caches have no rule here, and are only shown.
 */
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";

/** A name allowed at the top of the cache; `inside`, when given, is what every name one level down must look like. */
interface ShapeName { name: RegExp; inside?: RegExp }

export interface ClearRule {
  /** The folder the tool names is the cache, or contains it under this name. */
  folder?: string;
  shape: readonly ShapeName[];
  /** The tool's documented command, told which folder with `base`. */
  command: (base: string) => { argv: string[]; env?: Record<string, string> };
}

/** Why a folder was not cleared, found before running anything. */
export type LeftAlone =
  | "in-use"
  /** Who uses it could not be read: treated as in use. */
  | "use-unknown"
  /** Used within the quiet hours of its entry. */
  | "used-recently"
  | "shown-only";

/** The tool's own lock, kept from the last look until the command has ended. `files` are held by us, not by a user of the cache. */
export interface Hold { files: string[]; release: () => void }

/** The resolved folder, and the command that empties it and nothing else. */
export interface ClearTarget {
  dir: string;
  argv: string[];
  env: Record<string, string>;
  /** For a tool that locks its folder: holding the lock replaces looking for the tool among the processes. */
  hold?: (quietMs: number, now: number) => Promise<Hold | LeftAlone>;
}

const HEX_PAIR = /^[0-9a-f]{2}$/;

/** npm deletes its older log files at every command: with this it finds none too many. */
export const NPM_KEEP_LOGS = "--logs-max=1000000";

export const CLEAR_RULES = {
  // `cache clean` removes `<cache>/_cacache`, and nothing next to it.
  npm: {
    folder: "_cacache",
    shape: [{ name: /^content-v\d+$/, inside: /^(sha1|sha256|sha384|sha512|md5)$/ }, { name: /^index-v\d+$/, inside: HEX_PAIR }, { name: /^tmp$/ }, { name: /^_lastverified$/ }],
    command: (base) => ({ argv: ["npm", "cache", "clean", "--force", `--cache=${base}`, NPM_KEEP_LOGS] }),
  },
  // `cache purge` removes the files under `http`, `http-v2` and `wheels`, and a `selfcheck.json` of old
  // versions: a name anyone may use, so a folder with one is not recognized.
  pip: {
    shape: [{ name: /^http(-v2)?$/, inside: /^[0-9a-f]$/ }, { name: /^wheels$/, inside: HEX_PAIR }, { name: /^selfcheck$/ }],
    command: (base) => ({ argv: ["pip3", "cache", "purge", `--cache-dir=${base}`] }),
  },
  // `clean -cache` removes the two-digit folders, and a `log.txt` that is refused here for the same reason. `fuzz` holds inputs that do not come back: it leaves them.
  "go-build": {
    shape: [{ name: HEX_PAIR, inside: /^[0-9a-f]{64}-[ad]$/ }, { name: /^(README|trim\.txt|testexpire\.txt|fuzz)$/ }],
    command: (base) => ({ argv: ["go", "clean", "-cache"], env: { GOCACHE: base, GOTOOLCHAIN: "local" } }),
  },
} as const satisfies Record<string, ClearRule>;

/**
 * True when only this account writes here. Another account's programs cannot be
 * read, so a cache shared with it can never be shown to be free. A group of its
 * own (same number as the user, the habit of many Linux systems) shares nothing.
 */
export function onlyOurs(st: { uid: number; gid: number; mode: number }): boolean {
  if (st.uid !== process.getuid?.() || (st.mode & 0o002) !== 0) return false;
  return (st.mode & 0o020) === 0 || st.gid === st.uid;
}

/** Part C. Links are refused, not followed: what they point to is outside. */
async function hasShape(dir: string, rule: ClearRule): Promise<boolean> {
  if (!onlyOurs(await lstat(dir))) return false;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    const known = rule.shape.find((s) => s.name.test(e.name));
    if (!known || e.isSymbolicLink() || !onlyOurs(await lstat(join(dir, e.name)))) return false;
    if (!known.inside) continue;
    if (!e.isDirectory()) return false;
    for (const child of await readdir(join(dir, e.name), { withFileTypes: true })) {
      if (child.isSymbolicLink() || !known.inside.test(child.name)) return false;
    }
  }
  return true;
}

/** What may be cleared for the cache at `named`, the folder the tool said; null when it is not certain to be that cache alone. */
export async function clearTarget(named: string, rule: ClearRule): Promise<ClearTarget | null> {
  try {
    const base = await realpath(named);
    const dir = rule.folder ? join(base, rule.folder) : base;
    // The cache itself being a link: the command would remove the link, or follow it elsewhere.
    if (await realpath(dir) !== dir || !(await hasShape(dir, rule))) return null;
    const { argv, env = {} } = rule.command(base);
    return { dir, argv, env };
  } catch { return null; }
}
