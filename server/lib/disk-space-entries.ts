/**
 * THE REGISTRY OF WHAT TAKES DISK SPACE AND COMES BACK BY ITSELF.
 *
 * One entry per developer-tool cache or Topics folder: where it lives, what
 * happens when it goes, whether it regenerates, and which command clears it.
 *
 * A tool cache is located by ASKING THE TOOL, or by its documented variable: a
 * cache moved with `npm config set cache` or `UV_CACHE_DIR` is still found, and
 * a tool that is not installed has no entry. The command is the tool's own, so
 * what "clear" means is what its documentation says. A tool with no command
 * that removes only regenerable files is shown and never cleared, with the
 * reason.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { spawnBounded } from "./bounded-spawn";

/** What clearing costs: a slower next install, a slower next build, nothing, or a trip to the Trash. */
type SpaceEffect = "redownload" | "rebuild" | "none" | "trash";

/** Why an entry is only shown. The client words each one. */
type ShownOnlyReason =
  /** The tool clears its own cache with time, and its manual command is still experimental. */
  | "tool-cleans-itself"
  /** The tool's command also removes things that do not come back (old versions, stored data). */
  | "command-removes-more"
  /** Installed projects link into this cache: clearing it would break them. */
  | "projects-link-here"
  /** Programs need these files at run time and do not fetch them again by themselves. */
  | "needed-at-run-time"
  /** Another rule already owns this folder. */
  | "own-rule";

interface ToolAnswer { ok: boolean; stdout: string }
export type RunTool = (argv: string[], opts?: { cwd?: string; timeoutMs?: number }) => Promise<ToolAnswer>;

/** What one clearing left behind on purpose, and whether the tool said it worked. */
export interface ClearOutcome { ok: boolean; keptInUse: number }

export interface SpaceEntry {
  id: string;
  /** The tool's own name; Topics' folders are worded by the client from the id. */
  label: string;
  kind: "tool-cache" | "topics";
  effect: SpaceEffect;
  regenerates: boolean;
  /** The tool's documented command; null when the entry is only shown. */
  command: readonly string[] | null;
  shownOnly?: ShownOnlyReason;
  /** The route of the rule that owns the folder, for `own-rule`. */
  managedBy?: string;
  /** The folders it occupies now; empty when the tool is missing or the cache does not exist. */
  locate: () => Promise<string[]>;
  /** A reason found on this machine that turns a clearable entry into a shown one. */
  blockedHere?: (paths: readonly string[]) => ShownOnlyReason | null;
  /**
   * For a cache made of independent pieces: the pieces a process holds stay, the
   * others go. Without it one piece in use keeps the whole cache.
   */
  clearPieces?: (paths: readonly string[], held: (dir: string) => boolean) => Promise<ClearOutcome>;
}

/** Clearing hundreds of thousands of files on a busy disk takes minutes. */
export const CLEAR_TIMEOUT_MS = 15 * 60 * 1000;

export function homeDir(): string {
  return process.env.HOME || process.env.USERPROFILE || "/";
}

/** Runs a tool with a deadline. A missing binary or a timeout is "no answer", never an exception. */
export const runTool: RunTool = async (argv, opts = {}) => {
  const binary = Bun.which(argv[0]!, { PATH: process.env.PATH ?? "" });
  if (!binary) return { ok: false, stdout: "" };
  try {
    const child = spawnBounded([binary, ...argv.slice(1)], {
      // A question about the machine must not pick up a project's configuration.
      cwd: opts.cwd ?? homeDir(),
      // A corepack shim must answer from what is installed, not download a tool only to measure it.
      env: { ...process.env, COREPACK_ENABLE_NETWORK: "0" },
      timeoutMs: opts.timeoutMs ?? 20_000,
    });
    const stdout = await new Response(child.stdout).text();
    return { ok: (await child.exited) === 0, stdout: stdout.trim() };
  } catch {
    return { ok: false, stdout: "" };
  }
};

/**
 * A folder a tool names is believed only when it can be a cache: an existing
 * directory that neither is nor contains the home folder. A tool configured
 * with `cache=/` or `cache=~` must not have the whole home counted as cache.
 */
export function usableCacheDir(path: string, home: string = homeDir()): string | null {
  if (!isAbsolute(path)) return null;
  const dir = resolve(path);
  const fromDir = relative(dir, resolve(home));
  if (fromDir === "" || !(fromDir === ".." || fromDir.startsWith("../") || fromDir.startsWith("..\\"))) return null;
  try { return statSync(dir).isDirectory() ? dir : null; } catch { return null; }
}

const only = (dir: string | null): string[] => (dir ? [dir] : []);

/** An npx entry touched in the last hour may still be installing, with no process holding it yet. */
function writtenLately(dir: string): boolean {
  return [dir, join(dir, "node_modules")].some((path) => {
    try { return Date.now() - statSync(path).mtimeMs < 60 * 60 * 1000; } catch { return false; }
  });
}

export interface TopicsFolders {
  mediaDir: string;
  /** The throwaway folders the temp rule judges. */
  tempFolders: () => string[];
}

export function spaceEntries(folders: TopicsFolders, run: RunTool = runTool): SpaceEntry[] {
  /** The path a tool prints, on its last line: some print a notice above it. */
  const ask = (argv: string[], ...parts: string[]) => async (): Promise<string[]> => {
    const answer = await run(argv);
    const base = answer.ok ? answer.stdout.split("\n").at(-1)?.trim() : "";
    return base && isAbsolute(base) ? only(usableCacheDir(join(base, ...parts))) : [];
  };
  const inHome = (...parts: string[]) => only(usableCacheDir(join(homeDir(), ...parts)));
  const cache = { kind: "tool-cache", regenerates: true } as const;
  return [
    { ...cache, id: "npm", label: "npm", effect: "redownload", command: ["npm", "cache", "clean", "--force"],
      locate: ask(["npm", "config", "get", "cache"], "_cacache") },
    { ...cache, id: "npx", label: "npx", effect: "redownload", command: ["npm", "cache", "npx", "rm"],
      locate: ask(["npm", "config", "get", "cache"], "_npx"),
      clearPieces: async (paths, held) => {
        const keys = paths.flatMap((dir) => readdirSync(dir, { withFileTypes: true })
          .filter((e) => e.isDirectory() && /^[0-9a-f]{8,}$/.test(e.name))
          .map((e) => ({ key: e.name, held: held(join(dir, e.name)) || writtenLately(join(dir, e.name)) })));
        const free = keys.filter((k) => !k.held).map((k) => k.key);
        // `npm cache npx rm` with no key removes EVERY entry, the ones in use included.
        const ok = free.length === 0 || (await run(["npm", "cache", "npx", "rm", ...free], { timeoutMs: CLEAR_TIMEOUT_MS })).ok;
        return { ok, keptInUse: keys.length - free.length };
      } },
    { ...cache, id: "pnpm", label: "pnpm", effect: "redownload", command: ["pnpm", "store", "prune"],
      locate: ask(["pnpm", "store", "path"]) },
    { ...cache, id: "bun", label: "bun", effect: "redownload", command: ["bun", "pm", "cache", "rm"],
      // `bun pm cache` refuses to answer outside a project: its documented variables and default are read instead.
      locate: async () => only(usableCacheDir(process.env.BUN_INSTALL_CACHE_DIR
        || join(process.env.BUN_INSTALL || join(homeDir(), ".bun"), "install", "cache"))),
      // With bun's global virtual store every project links into `<cache>/links`.
      blockedHere: (paths) => (paths.some((p) => existsSync(join(p, "links"))) ? "projects-link-here" : null) },
    { ...cache, id: "uv", label: "uv", effect: "redownload", command: ["uv", "cache", "prune"],
      locate: ask(["uv", "cache", "dir"]) },
    { ...cache, id: "pip", label: "pip", effect: "redownload", command: ["pip3", "cache", "purge"],
      locate: ask(["pip3", "cache", "dir"]) },
    { ...cache, id: "go-build", label: "Go", effect: "rebuild", command: ["go", "clean", "-cache"],
      locate: ask(["go", "env", "GOCACHE"]) },
    { ...cache, id: "cargo", label: "Cargo", effect: "redownload", command: null, shownOnly: "tool-cleans-itself",
      locate: async () => ["registry", "git"].flatMap((name) => only(usableCacheDir(join(process.env.CARGO_HOME || join(homeDir(), ".cargo"), name)))) },
    { ...cache, id: "homebrew", label: "Homebrew", effect: "redownload", command: null, shownOnly: "command-removes-more",
      locate: ask(["brew", "--cache"]) },
    { ...cache, id: "deno", label: "Deno", regenerates: false, effect: "redownload", command: null, shownOnly: "command-removes-more",
      locate: async () => {
        try {
          const info = JSON.parse((await run(["deno", "info", "--json"])).stdout) as { denoDir?: unknown };
          return only(usableCacheDir(String(info.denoDir ?? "")));
        } catch { return []; }
      } },
    { ...cache, id: "playwright", label: "Playwright", regenerates: false, effect: "redownload", command: null, shownOnly: "needed-at-run-time",
      locate: async () => {
        const custom = process.env.PLAYWRIGHT_BROWSERS_PATH;
        if (custom && custom !== "0") return only(usableCacheDir(custom));
        return process.platform === "darwin" ? inHome("Library", "Caches", "ms-playwright") : inHome(".cache", "ms-playwright");
      } },
    { id: "attachments", label: "attachments", kind: "topics", regenerates: false, effect: "trash", command: null,
      shownOnly: "own-rule", managedBy: "/api/media-cleanup",
      locate: async () => (existsSync(folders.mediaDir) ? [folders.mediaDir] : []) },
    { id: "topics-temp", label: "topics-temp", kind: "topics", regenerates: true, effect: "none", command: null, shownOnly: "own-rule",
      locate: async () => folders.tempFolders() },
  ];
}
