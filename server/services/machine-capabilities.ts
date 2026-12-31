/**
 * MACHINE-20: what a machine can do, and what a piece of work needs.
 *
 * A machine declares its operating system, the tools on its PATH (from a
 * closed list, plus any it declares in TOPICS_DECLARED_TOOLS) and the NAMES
 * of the secrets in its store, never their values.
 * A card or a scheduled job declares what it needs as a list of tokens:
 *
 *   os:macos | os:linux | os:windows
 *   tool:<name>       a command that has to be on the PATH
 *   secret:<name>     a secret that has to be in the machine's store
 *
 * A declared list (even empty) is the whole answer: the dispatcher sends the
 * work only to a machine that has every token, and the text of the card is not
 * read for paths any more. Only an UNDECLARED card (`requires` null) falls
 * back to the text rule (`namesMacOnlyPaths`).
 */
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createSecretStore, loadAllowlistFromStateDir } from "../../scripts/lib/auth/secret-store";
import { resolveStateDir } from "../../scripts/lib/state/data-dir";

export type MachineOs = "macos" | "linux" | "windows";

/** What one machine says it has. */
export interface MachineCapabilities {
  os: MachineOs | null;
  tools: string[];
  secrets: string[];
}

const TOKEN = /^(os:(macos|linux|windows)|tool:[a-z0-9][a-z0-9._+-]{0,63}|secret:[A-Za-z0-9][A-Za-z0-9._/-]{0,127})$/;

/** Whether one token is in the grammar above. */
export function isCapabilityToken(token: string): boolean {
  return TOKEN.test(token);
}

/**
 * Validates a `requires` value from an API body or the DB. `null`/`undefined`
 * stay "undeclared"; an array of valid tokens is kept (deduplicated, sorted);
 * anything else is an error the caller turns into a 400.
 */
export function parseRequires(raw: unknown): { ok: true; value: string[] | null } | { ok: false; error: string } {
  if (raw === null || raw === undefined) return { ok: true, value: null };
  if (!Array.isArray(raw)) return { ok: false, error: "requires must be an array of tokens like os:macos, tool:git, secret:NAME" };
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !isCapabilityToken(item.trim())) {
      return { ok: false, error: `invalid requirement ${JSON.stringify(item)}: use os:macos|os:linux|os:windows, tool:<name> or secret:<name>` };
    }
    out.add(item.trim());
  }
  return { ok: true, value: [...out].sort() };
}

/** A node's answer: anything that is not a list of capability tokens reads as undeclared. */
export function requiresFromWire(raw: unknown): string[] | null {
  const parsed = parseRequires(raw);
  return parsed.ok ? parsed.value : null;
}

/** Reads the stored column back: a value that does not parse is "undeclared", never a guess. */
export function requiresFromColumn(raw: string | null | undefined): string[] | null {
  if (raw == null || raw === "") return null;
  try {
    const parsed = parseRequires(JSON.parse(raw));
    return parsed.ok ? parsed.value : null;
  } catch {
    return null;
  }
}

/** The OS name of a Node/Bun `process.platform`, or of the `platform` column of `machines`. */
export function osOfPlatform(platform: string | null | undefined): MachineOs | null {
  if (platform === "darwin" || platform === "macos") return "macos";
  if (platform === "linux") return "linux";
  if (platform === "win32" || platform === "windows") return "windows";
  return null;
}

/**
 * The tokens `requires` lacks on a machine. Unknown capabilities (a node that
 * never reported) have nothing but the OS its row records: conservative, a
 * tool or a secret nobody reported is missing.
 */
export function missingCapabilities(caps: MachineCapabilities | null | undefined, requires: readonly string[]): string[] {
  const have = new Set<string>();
  if (caps?.os) have.add(`os:${caps.os}`);
  for (const t of caps?.tools ?? []) have.add(`tool:${t}`);
  for (const s of caps?.secrets ?? []) have.add(`secret:${s}`);
  return requires.filter((r) => !have.has(r));
}

/** How a list of missing tokens reads to a person: «macOS», «lo strumento git», «il segreto X». */
export function describeMissing(missing: readonly string[]): string {
  return missing.map((m) => {
    if (m === "os:macos") return "macOS";
    if (m === "os:linux") return "Linux";
    if (m === "os:windows") return "Windows";
    if (m.startsWith("tool:")) return `lo strumento ${m.slice(5)}`; // allow-italian: text a person reads
    return `il segreto ${m.slice(7)}`; // allow-italian: text a person reads
  }).join(", ");
}

/**
 * The wait reason of a card no machine can take: «serve macOS: aspetta il Mac». // allow-italian: quoted user-facing message
 * `holder` names the machine that has it when one is known but busy or offline.
 */
export function capabilityWaitReason(missing: readonly string[], holder: string | null): string {
  const onlyMac = missing.length === 1 && missing[0] === "os:macos";
  const who = onlyMac ? "il Mac" : holder ?? "una macchina che lo abbia"; // allow-italian: text a person reads
  return `serve ${describeMissing(missing)}: aspetta ${who}`; // allow-italian: text a person reads
}

/** The tools a machine reports: a closed list, so a report never carries the whole PATH. */
export const KNOWN_TOOLS = [
  "git", "gh", "bun", "node", "npm", "cargo", "rustc", "python3", "docker", "chromium", "google-chrome",
  "playwright", "launchctl", "security", "osascript", "xcodebuild", "systemctl", "age", "litestream", "ffmpeg",
] as const;

/** Reported when Playwright's own browsers are downloaded: they are not on the PATH. */
export const PLAYWRIGHT_BROWSERS_TOOL = "playwright-browsers";

/** Whether Playwright's cache holds both a Chromium and a WebKit (`PLAYWRIGHT_BROWSERS_PATH` moves it). */
export function hasPlaywrightBrowsers(opts: { platform?: NodeJS.Platform; home?: string; env?: Record<string, string | undefined> } = {}): boolean {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const moved = env.PLAYWRIGHT_BROWSERS_PATH;
  const dir = moved && moved !== "0" ? moved
    : platform === "darwin" ? join(home, "Library/Caches/ms-playwright")
      : platform === "win32" ? join(env.LOCALAPPDATA ?? join(home, "AppData/Local"), "ms-playwright")
        : join(env.XDG_CACHE_HOME || join(home, ".cache"), "ms-playwright");
  try {
    const found = readdirSync(dir);
    return found.some((f) => /^chromium(_headless_shell)?-\d+$/.test(f)) && found.some((f) => /^webkit-\d+$/.test(f));
  } catch {
    return false;
  }
}

/** A tool name as the `tool:<name>` token allows it. */
const TOOL_NAME = /^[a-z0-9][a-z0-9._+-]{0,63}$/;

/**
 * The tools a machine declares in `TOPICS_DECLARED_TOOLS` (comma separated): any valid tool
 * name, the closed list or not. An explicit declaration is the owner's word, so it counts even
 * when the PATH lookup misses the command (a service manager such as launchd starts the server
 * with a short PATH). A tool outside the closed list, such as `ssh` (every Windows and Linux
 * box has it, few hold the keys a card needs), is never reported from the PATH alone, only
 * when declared. `implicit` names declared by default rather than by the owner (the Mac's
 * `ssh`): those count only when found on the PATH. Invalid names are ignored.
 */
export function declaredTools(raw: string | undefined, which: (name: string) => string | null, implicit: readonly string[] = []): string[] {
  const out = new Set((raw ?? "").split(",").map((t) => t.trim()).filter((t) => TOOL_NAME.test(t)));
  const onPath = (t: string) => { try { return !!which(t); } catch { return false; } };
  for (const t of implicit) if (TOOL_NAME.test(t) && onPath(t)) out.add(t);
  return [...out].sort();
}

/** Secret NAMES present in this machine's store. Never a value: on macOS the attribute lookup has no `-w`. */
export async function presentSecretNames(opts: {
  stateDir: string;
  platform?: NodeJS.Platform;
  run?: (argv: string[]) => Promise<number>;
  unpackNames?: () => Promise<string[]>;
}): Promise<string[]> {
  const platform = opts.platform ?? process.platform;
  let allowed: readonly string[] = [];
  try { allowed = loadAllowlistFromStateDir(opts.stateDir).names; } catch { return []; }
  if (platform === "darwin") {
    // Asynchronous, one name at a time: a locked keychain never blocks the server's loop.
    const run = opts.run ?? (async (argv: string[]) => (await Bun.spawn(argv, { stdout: "ignore", stderr: "ignore", timeout: 5_000 }).exited));
    const present: string[] = [];
    for (const name of allowed) {
      try { if (await run(["security", "find-generic-password", "-s", "topics-secrets", "-a", name]) === 0) present.push(name); } catch { /* absent */ }
    }
    return present;
  }
  if (!opts.unpackNames) return [];
  try {
    const names = new Set(await opts.unpackNames());
    return allowed.filter((n) => names.has(n));
  } catch {
    return [];
  }
}

/**
 * This machine's own capabilities. The tool probe is a PATH lookup per name
 * (no process started); the secret names are passed in, read once in the
 * background by the caller, because the store may take seconds to open.
 */
export function localCapabilities(opts: {
  platform?: NodeJS.Platform;
  which?: (name: string) => string | null;
  secretNames?: readonly string[];
  declared?: string;
  playwrightBrowsers?: () => boolean;
} = {}): MachineCapabilities {
  const which = opts.which ?? ((name: string) => Bun.which(name));
  const platform = opts.platform ?? process.platform;
  // An injected PATH lookup describes another machine: this one's disk is not read for it.
  const browsers = opts.playwrightBrowsers ?? (opts.which ? () => false : () => hasPlaywrightBrowsers({ platform }));
  return {
    os: osOfPlatform(platform),
    tools: [...new Set([
      ...KNOWN_TOOLS.filter((t) => { try { return !!which(t); } catch { return false; } }),
      // The Mac declares `ssh` by default: it is the owner's machine and holds the owner's keys.
      ...declaredTools("declared" in opts ? opts.declared : process.env.TOPICS_DECLARED_TOOLS, which, platform === "darwin" ? ["ssh"] : []),
      ...(browsers() ? [PLAYWRIGHT_BROWSERS_TOOL] : []),
    ])],
    secrets: [...(opts.secretNames ?? [])].sort(),
  };
}

/** Reads a capability report from the wire: anything malformed is dropped, not trusted. */
export function capabilitiesFromWire(raw: unknown): MachineCapabilities | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { os?: unknown; tools?: unknown; secrets?: unknown };
  const list = (v: unknown, prefix: string) => Array.isArray(v)
    ? v.filter((x): x is string => typeof x === "string" && isCapabilityToken(`${prefix}:${x}`))
    : [];
  return {
    os: typeof r.os === "string" ? osOfPlatform(r.os) : null,
    tools: list(r.tools, "tool"),
    secrets: list(r.secrets, "secret"),
  };
}

/**
 * This machine's capabilities, cached: the tool probe once, the secret names
 * refreshed in the background every ten minutes. Never blocks a caller.
 */
export function createLocalCapabilities(opts: { stateDir: string; unpackNames?: () => Promise<string[]>; intervalMs?: number }) {
  let secretNames: string[] = [];
  let caps = localCapabilities({ secretNames });
  let lastRead = 0;
  let reading = false;
  const refresh = () => {
    if (reading || Date.now() - lastRead < (opts.intervalMs ?? 10 * 60_000)) return;
    reading = true;
    lastRead = Date.now();
    presentSecretNames({ stateDir: opts.stateDir, unpackNames: opts.unpackNames })
      .then((names) => { secretNames = names; caps = localCapabilities({ secretNames }); })
      .catch(() => { /* keep the last answer */ })
      .finally(() => { reading = false; });
  };
  return {
    get(): MachineCapabilities { refresh(); return caps; },
  };
}

let thisMachine: ReturnType<typeof createLocalCapabilities> | null = null;

/** THIS machine's capabilities, the one cache the dispatcher and the node route share. */
export function thisMachineCapabilities(): MachineCapabilities {
  thisMachine ??= createLocalCapabilities({
    stateDir: resolveStateDir(process.cwd()),
    unpackNames: async () => Object.keys(await createSecretStore().unpack()),
  });
  return thisMachine.get();
}
