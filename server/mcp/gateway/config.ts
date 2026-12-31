/**
 * Settings of the MCP gateway: which child MCP servers it mounts, and where
 * the on-demand skills and distilled workflows live. One small file in the app
 * data dir, empty by default: nothing is mounted until the person lists it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveAppDataDir } from "../../../scripts/lib/state/data-dir";

export interface GatewayChild {
  name: string;
  transport?: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** false = parked: configured but mounted only on the first call that needs it. */
  autoMount?: boolean;
  /** Node `process.platform` names; on any other platform the child stays in the file, unmounted. */
  platforms?: string[];
  reason?: string;
  /** Minutes without calls before a parked-style child goes back to rest; 0 = never. */
  idleParkMinutes?: number;
}

export interface GatewaySettings {
  children: GatewayChild[];
  /** Folder of skills kept out of the system listing and read on demand. Empty = tools answer "not configured". */
  skillsDir: string;
  /** Folder of distilled workflows (one folder each: manifest.json + run). */
  distilledDir: string;
  /** Global idle threshold in minutes for children mounted on demand. */
  idleParkMinutes: number;
}

export const DEFAULT_IDLE_PARK_MINUTES = 15;

const EMPTY = (): GatewaySettings => ({ children: [], skillsDir: "", distilledDir: "", idleParkMinutes: DEFAULT_IDLE_PARK_MINUTES });

export function gatewaySettingsPath(): string {
  return join(resolveAppDataDir(), "mcp-gateway.json");
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

export function readGatewaySettings(): GatewaySettings {
  try {
    const path = gatewaySettingsPath();
    if (!existsSync(path)) return EMPTY();
    const raw = JSON.parse(readFileSync(path, "utf-8")) as Partial<GatewaySettings> | null;
    const idle = Number(raw?.idleParkMinutes);
    return {
      children: Array.isArray(raw?.children)
        ? raw.children.filter((c): c is GatewayChild => !!c && typeof c === "object" && typeof (c as GatewayChild).name === "string" && (c as GatewayChild).name !== "")
        : [],
      skillsDir: str(raw?.skillsDir),
      distilledDir: str(raw?.distilledDir),
      idleParkMinutes: raw?.idleParkMinutes === undefined || !Number.isFinite(idle) || idle < 0 ? DEFAULT_IDLE_PARK_MINUTES : idle,
    };
  } catch {
    return EMPTY();
  }
}

export function writeGatewaySettings(next: GatewaySettings): void {
  const path = gatewaySettingsPath();
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2) + "\n");
}

/** `${VAR}` references against `env`; `${HOME}` falls back to the OS home. Unset vars expand to "". */
export function expandEnv<T>(v: T, env: NodeJS.ProcessEnv = process.env): T {
  if (typeof v === "string") {
    return v.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name: string) => env[name] ?? (name === "HOME" ? homedir() : "")) as T;
  }
  if (Array.isArray(v)) return v.map((x) => expandEnv(x, env)) as T;
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, expandEnv(val, env)])) as T;
  }
  return v;
}

/** Children that apply on `platform` and the ones left out (kept in the file, never mounted). */
export function splitByPlatform(children: GatewayChild[], platform: string = process.platform): { active: GatewayChild[]; excluded: GatewayChild[] } {
  const active: GatewayChild[] = [];
  const excluded: GatewayChild[] = [];
  for (const c of children) {
    if (Array.isArray(c.platforms) && c.platforms.length > 0 && !c.platforms.includes(platform)) excluded.push(c);
    else active.push(c);
  }
  return { active, excluded };
}

/** Threshold of one child in ms: its own when set (0 = never), else the global one. 0 means no parking. */
export function idleThresholdMs(child: GatewayChild, globalMinutes: number): number {
  const minutes = child.idleParkMinutes ?? globalMinutes;
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60_000 : 0;
}
