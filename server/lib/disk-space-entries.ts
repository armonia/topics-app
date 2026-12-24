/**
 * THE REGISTRY OF WHAT TAKES DISK SPACE AND COMES BACK BY ITSELF.
 *
 * One entry per developer-tool cache or Topics folder: where it lives, what
 * happens when it goes, whether it regenerates, and which command clears it.
 *
 * A tool cache is located by ASKING THE TOOL: a cache moved with `npm config set
 * cache` or `GOCACHE` is still found, and a tool that is not installed has no
 * entry. A tool that is installed and does not answer is neither: it is asked
 * again later. What may be cleared, and how, is `disk-space-target.ts`; every
 * other entry is only shown, with the reason.
 */
import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { runBounded } from "./bounded-spawn";
import { CLEAR_RULES, clearTarget, NPM_KEEP_LOGS, type ClearRule, type ClearTarget } from "./disk-space-target";

/** What clearing costs: a slower next install, a slower next build, nothing, or a trip to the Trash. */
type SpaceEffect = "redownload" | "rebuild" | "none" | "trash";

/** Why an entry is only shown. The client words each one. */
type ShownOnlyReason =
  /** The tool clears its own cache with time, and its manual command is still experimental. */
  | "tool-cleans-itself"
  /** The tool's command also removes things outside this cache, or that do not come back. */
  | "command-removes-more"
  /** Programs run from this cache, and one that does cannot always be seen. */
  | "programs-run-from-here"
  /** Programs need these files at run time and do not fetch them again by themselves. */
  | "needed-at-run-time"
  /** The folder the tool names holds something else, is a link, or is shared with another account. */
  | "not-recognized"
  /** Another rule already owns this folder. */
  | "own-rule";

/** `missing`: not installed. `failed`: installed, with no good answer in time. */
interface ToolAnswer { outcome: "ok" | "missing" | "failed"; stdout: string }
interface RunOptions { timeoutMs?: number; env?: Record<string, string>; lowPriority?: boolean }
export type RunTool = (argv: string[], opts?: RunOptions) => Promise<ToolAnswer>;

/**
 * Where an entry is now. `absent`: the tool is not installed. `empty`: it is, and has no cache, as right after a
 * clearing. `silent`: it is, and did not say. No `paths` at all: there is a folder, and it is not one to measure.
 */
export type Located = { paths: string[]; target: ClearTarget | null } | "absent" | "empty" | "silent";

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
  /** Asked again every time: `target` is there only while the folder passes the rule. */
  locate: () => Promise<Located>;
}

/** Clearing hundreds of thousands of files on a busy disk takes minutes. */
export const CLEAR_TIMEOUT_MS = 15 * 60 * 1000;

export function homeDir(): string {
  return process.env.HOME || process.env.USERPROFILE || "/";
}

/** Runs a tool with a deadline. A missing binary or a timeout is an answer, never an exception. */
export const runTool: RunTool = async (argv, opts = {}) => {
  const binary = Bun.which(argv[0]!, { PATH: process.env.PATH ?? "" });
  if (!binary) return { outcome: "missing", stdout: "" };
  const command = [binary, ...argv.slice(1)];
  const r = await runBounded(opts.lowPriority && process.platform !== "win32" ? ["nice", "-n", "19", ...command] : command, {
    // A question about the machine must not pick up a project's configuration.
    cwd: homeDir(),
    // A corepack shim must answer from what is installed, not download a tool only to measure it.
    env: { ...process.env, COREPACK_ENABLE_NETWORK: "0", ...opts.env },
    timeoutMs: opts.timeoutMs ?? 20_000,
  });
  return { outcome: r.exitCode === 0 ? "ok" : "failed", stdout: r.stdout.trim() };
};

/**
 * The folder to measure, resolved: `du` on a link would weigh the link. Null
 * when it does not exist, or when it is or contains the home folder: a tool
 * configured with `cache=/` must not have the whole home counted as cache.
 */
export function usableCacheDir(path: string, home: string = homeDir()): string | null {
  if (!isAbsolute(path)) return null;
  try {
    const dir = realpathSync(path);
    const fromDir = relative(dir, existsSync(home) ? realpathSync(home) : resolve(home));
    if (fromDir === "" || !(fromDir === ".." || fromDir.startsWith("../") || fromDir.startsWith("..\\"))) return null;
    return statSync(dir).isDirectory() ? dir : null;
  } catch { return null; }
}

/** An entry that is only shown: those of its folders that can be measured, and nothing to clear. */
const shown = (...paths: string[]): Located => {
  const there = paths.map((path) => usableCacheDir(path)).filter((path) => path !== null);
  return there.length > 0 || paths.some((path) => existsSync(path)) ? { paths: there, target: null } : "empty";
};

export interface TopicsFolders {
  mediaDir: string;
  /** The throwaway folders the temp rule judges. */
  tempFolders: () => string[];
}

export function spaceEntries(folders: TopicsFolders, run: RunTool = runTool): SpaceEntry[] {
  /** The path a tool prints, on its last line: some print a notice above it. */
  async function named(argv: string[]): Promise<{ path: string } | "absent" | "empty" | "silent"> {
    const answer = await run(argv);
    if (answer.outcome === "missing") return "absent";
    const path = answer.stdout.split("\n").at(-1)?.trim() ?? "";
    if (answer.outcome === "failed" || path === "") return "silent";
    // `GOCACHE=off`: the tool answered, and it has no cache.
    return isAbsolute(path) ? { path } : "empty";
  }
  const ask = (argv: string[], ...parts: string[]) => async (): Promise<Located> => {
    const answer = await named(argv);
    return typeof answer === "string" ? answer : shown(join(answer.path, ...parts));
  };
  const askToClear = (argv: string[], rule: ClearRule) => async (): Promise<Located> => {
    const answer = await named(argv);
    if (typeof answer === "string") return answer;
    const target = await clearTarget(answer.path, rule);
    return target ? { paths: [target.dir], target } : shown(join(answer.path, rule.folder ?? ""));
  };
  /** For a cache found without asking its tool: with no folder, only the tool says whether it is installed. */
  const ofTool = async (tool: string, found: Located): Promise<Located> =>
    found === "empty" && (await run([tool, "--version"])).outcome === "missing" ? "absent" : found;
  const npmCache = ["npm", "config", "get", "cache", NPM_KEEP_LOGS];
  const cache = { kind: "tool-cache", regenerates: true } as const;
  const onlyShown = { ...cache, effect: "redownload", command: null } as const;
  return [
    { ...cache, id: "npm", label: "npm", effect: "redownload", command: ["npm", "cache", "clean", "--force"], locate: askToClear(npmCache, CLEAR_RULES.npm) },
    { ...cache, id: "pip", label: "pip", effect: "redownload", command: ["pip3", "cache", "purge"], locate: askToClear(["pip3", "cache", "dir"], CLEAR_RULES.pip) },
    { ...cache, id: "go-build", label: "Go", effect: "rebuild", command: ["go", "clean", "-cache"], locate: askToClear(["go", "env", "GOCACHE"], CLEAR_RULES["go-build"]) },
    // A program started with npx runs from here, and may rename its process.
    { ...onlyShown, id: "npx", label: "npx", shownOnly: "programs-run-from-here", locate: ask(npmCache, "_npx") },
    // With no `node_modules`, `bun file.ts` runs its packages from here. Its command also removes every `bunx-*` in the temp folder.
    { ...onlyShown, id: "bun", label: "bun", shownOnly: "programs-run-from-here",
      // `bun pm cache` refuses to answer outside a project: its documented variables and default are read instead.
      locate: () => ofTool("bun", shown(process.env.BUN_INSTALL_CACHE_DIR
        || join(process.env.BUN_INSTALL || join(process.env.XDG_CACHE_HOME || homeDir(), ".bun"), "install", "cache"))) },
    // `uvx` programs and linked `.venv` run from here. Its command also removes whatever it does not know at the top of the folder.
    { ...onlyShown, id: "uv", label: "uv", shownOnly: "programs-run-from-here", locate: ask(["uv", "cache", "dir"]) },
    // `pnpm dlx` programs link into the store, and `store prune` also empties the dlx cache, elsewhere.
    { ...onlyShown, id: "pnpm", label: "pnpm", shownOnly: "programs-run-from-here", locate: ask(["pnpm", "store", "path"]) },
    { ...onlyShown, id: "cargo", label: "Cargo", shownOnly: "tool-cleans-itself",
      locate: () => ofTool("cargo", shown(...["registry", "git"].map((name) => join(process.env.CARGO_HOME || join(homeDir(), ".cargo"), name)))) },
    { ...onlyShown, id: "homebrew", label: "Homebrew", shownOnly: "command-removes-more", locate: ask(["brew", "--cache"]) },
    { ...onlyShown, id: "deno", label: "Deno", regenerates: false, shownOnly: "command-removes-more",
      locate: async () => {
        const answer = await run(["deno", "info", "--json"]);
        if (answer.outcome === "missing") return "absent";
        try { return shown(String((JSON.parse(answer.stdout) as { denoDir?: unknown }).denoDir ?? "")); }
        catch { return "silent"; }
      } },
    { ...onlyShown, id: "playwright", label: "Playwright", regenerates: false, shownOnly: "needed-at-run-time",
      locate: async () => {
        const custom = process.env.PLAYWRIGHT_BROWSERS_PATH;
        const dir = custom && custom !== "0" ? custom : join(homeDir(), ...(process.platform === "darwin" ? ["Library", "Caches"] : [".cache"]), "ms-playwright");
        // Projects bring their own Playwright: with no folder and no global command it is not here.
        return ofTool("playwright", shown(dir));
      } },
    { id: "attachments", label: "attachments", kind: "topics", regenerates: false, effect: "trash", command: null,
      shownOnly: "own-rule", managedBy: "/api/media-cleanup",
      locate: async () => shown(folders.mediaDir) },
    { id: "topics-temp", label: "topics-temp", kind: "topics", regenerates: true, effect: "none", command: null, shownOnly: "own-rule",
      locate: async () => shown(...folders.tempFolders()) },
  ];
}
