/**
 * WHERE EACH USE OF A DISK LIVES. Only the places a system or a widely used tool
 * gives to everyone: nothing here names one person's folders. A person adds or
 * removes places in `disk-map.config.json`, in the data folder:
 *
 *   { "defaults": true, "protected": false, "add": [{ "use": "games", "path": "D:/Games" }], "remove": ["~/Movies"] }
 *
 * `~` is the home folder and `%NAME%` an environment variable: a path whose
 * variable is not set is left out. Folders nested in one another are fine, each
 * byte is charged to the deepest one.
 */
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { protectedWalkClosures } from "./protected-app-data";

export interface CatalogRoot { use: string; path: string }

type System = "darwin" | "linux" | "win32";

const UNIX_HOME: ReadonlyArray<[string, string]> = [
  ["agents", "~/.claude"], ["agents", "~/.codex"], ["agents", "~/.gemini"], ["agents", "~/.topics"],
  ["ai", "~/.ollama"], ["ai", "~/.lmstudio"], ["ai", "~/.cache/huggingface"],
  ["cache", "~/.cache"], ["cache", "~/.npm"], ["cache", "~/.bun/install/cache"], ["cache", "~/.cargo"], ["cache", "~/.rustup"],
  ["cache", "~/go/pkg"], ["cache", "~/.gradle"], ["cache", "~/.m2"],
  ["files", "~/Documents"], ["files", "~/Downloads"], ["files", "~/Desktop"], ["files", "~/Music"],
  ["cloud", "~/Pictures"], ["cloud", "~/Dropbox"],
];

const DEFAULTS: Record<System, ReadonlyArray<[string, string]>> = {
  darwin: [
    ...UNIX_HOME,
    ["files", "~/Movies"], ["files", "~/.Trash"],
    ["apps", "/Applications"], ["apps", "~/Applications"], ["apps", "~/Library"], ["apps", "/opt/homebrew"],
    ["games", "~/Library/Application Support/Steam"],
    ["ai", "~/Library/Application Support/LM Studio"],
    ["cache", "~/Library/Caches"], ["cache", "~/Library/Developer"], ["cache", "~/Library/pnpm"],
    ["cloud", "~/Library/Mobile Documents"], ["cloud", "~/Library/CloudStorage"],
    ["messages", "~/Library/Messages"], ["messages", "~/Library/Mail"], ["messages", "~/Library/Group Containers"],
    ["system", "/System"], ["system", "/Library"], ["system", "/private"], ["system", "/usr"],
  ],
  linux: [
    ...UNIX_HOME,
    ["files", "~/Videos"], ["files", "~/.local/share/Trash"],
    ["apps", "~/.local/share"], ["apps", "~/.config"], ["apps", "/opt"], ["apps", "/var/lib/flatpak"], ["apps", "/snap"],
    ["games", "~/.steam"], ["games", "~/.local/share/Steam"],
    ["messages", "~/.thunderbird"],
    ["system", "/usr"], ["system", "/var"], ["system", "/boot"],
  ],
  win32: [
    ["agents", "~/.claude"], ["agents", "~/.codex"], ["agents", "~/.gemini"], ["agents", "~/.topics"],
    ["ai", "~/.ollama"], ["ai", "~/.lmstudio"], ["ai", "~/.cache/huggingface"],
    ["cache", "%TEMP%"], ["cache", "~/.cache"], ["cache", "~/.cargo"], ["cache", "~/.rustup"], ["cache", "%LOCALAPPDATA%/npm-cache"],
    ["apps", "%ProgramFiles%"], ["apps", "%ProgramFiles(x86)%"], ["apps", "%ProgramData%"], ["apps", "%LOCALAPPDATA%"], ["apps", "%APPDATA%"],
    ["games", "%ProgramFiles(x86)%/Steam"], ["games", "%ProgramFiles%/Epic Games"], ["games", "%SystemDrive%/XboxGames"],
    ["files", "~/Documents"], ["files", "~/Downloads"], ["files", "~/Desktop"], ["files", "~/Music"], ["files", "~/Videos"],
    ["files", "%SystemDrive%/$Recycle.Bin"],
    ["cloud", "~/Pictures"], ["cloud", "~/OneDrive"], ["cloud", "~/Dropbox"],
    ["messages", "%APPDATA%/Telegram Desktop"], ["messages", "%LOCALAPPDATA%/Packages"],
    ["system", "%SystemRoot%"],
  ],
};

/**
 * Never entered, and not said as unreadable either: on macOS `/System/Volumes/Data`
 * is every other folder of the disk seen a second time, from inside `/System`,
 * around the folders that are closed.
 */
export function catalogSkipped(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "darwin" ? ["/System/Volumes"] : [];
}

interface CatalogConfig { defaults?: boolean; add?: unknown; remove?: unknown; protected?: unknown }

export interface CatalogEnv {
  platform: NodeJS.Platform;
  home: string;
  env: Record<string, string | undefined>;
}

/** `~` and `%NAME%` resolved; null when it names something this machine does not have. */
function expand(path: string, at: CatalogEnv): string | null {
  let missing = false;
  const named = path.replace(/%([^%]+)%/g, (_, name: string) => {
    const value = at.env[name];
    if (!value) missing = true;
    return value ?? "";
  });
  if (missing) return null;
  // A drive letter alone ("C:") means its current folder: it needs the separator.
  const rooted = /^[A-Za-z]:$/.test(named) ? `${named}/` : named;
  const full = rooted === "~" || rooted.startsWith("~/") || rooted.startsWith("~\\") ? join(at.home, rooted.slice(1)) : rooted;
  return isAbsolute(full) ? resolve(full) : null;
}

function readConfig(dataDir: string): CatalogConfig {
  try { return JSON.parse(readFileSync(join(dataDir, "disk-map.config.json"), "utf8")) as CatalogConfig; }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[disk-map] configuration not read:", e instanceof Error ? e.message : e);
    return {};
  }
}

/**
 * What no round enters. On macOS, other apps' data and the media libraries are closed: reading them asks the
 * person for a permission, at every restart (`protected-app-data.ts`). `"protected": true` in the configuration
 * opens them, for who gave the app Full Disk Access.
 */
export function catalogClosed(dataDir: string, at: Pick<CatalogEnv, "platform" | "home"> = { platform: process.platform, home: process.env.HOME || "/" }): string[] {
  return protectedWalkClosures(at.platform === "darwin" && readConfig(dataDir).protected !== true, at.home);
}

/** True when `inner` is `outer` or lives under it. */
export function isWithin(outer: string, inner: string): boolean {
  const from = relative(outer, inner);
  return from === "" || (from !== ".." && !from.startsWith("../") && !from.startsWith("..\\") && !isAbsolute(from));
}

/**
 * The folders of this machine, resolved and each once. `known` are the ones only
 * the running app can name (the projects, their worktrees, its own data): they
 * win over a catalog entry for the same folder. A folder that does not exist is
 * left out, and so is one that contains the home folder, which would swallow
 * every other use.
 */
export function catalogRoots(dataDir: string, known: readonly CatalogRoot[], at: CatalogEnv = { platform: process.platform, home: process.env.HOME || process.env.USERPROFILE || "/", env: process.env }): CatalogRoot[] {
  const config = readConfig(dataDir);
  const system: System = at.platform === "darwin" || at.platform === "win32" ? at.platform : "linux";
  const list = (value: unknown) => (Array.isArray(value) ? value : []);
  const added = list(config.add).filter((r): r is CatalogRoot => typeof (r as CatalogRoot)?.use === "string" && typeof (r as CatalogRoot)?.path === "string");
  const removed = new Set(list(config.remove).map((p) => (typeof p === "string" ? expand(p, at) : null)));
  const wanted: CatalogRoot[] = [
    ...added,
    ...(config.defaults === false ? [] : [...known, ...DEFAULTS[system].map(([use, path]) => ({ use, path }))]),
  ];
  const seen = new Set<string>();
  const out: CatalogRoot[] = [];
  let home = at.home;
  try { home = realpathSync(at.home); } catch { /* no home: nothing contains it */ }
  for (const root of wanted) {
    const full = expand(root.path, at);
    if (!full || removed.has(full)) continue;
    let real: string;
    try {
      real = realpathSync(full);
      if (!statSync(real).isDirectory()) continue;
    } catch (e) {
      // Present and closed to us stays in the list, to be shown as not readable.
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EPERM" && code !== "EACCES") continue;
      real = full;
    }
    if (seen.has(real) || isWithin(real, home)) continue;
    seen.add(real);
    out.push({ use: root.use, path: real });
  }
  return out;
}
